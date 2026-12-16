import { Command } from 'commander';
import chalk from 'chalk';
import { getConfig, Provider, DehaConfig } from './config';
import { interactive } from './commands/interactive';
import { randomUUID } from 'crypto';
import { runAgent } from './commands/agent';
import { getUsageSnapshot, getUsageSince } from './services/usage-tracker';
import { chat } from './commands/chat';
import { setup } from './commands/setup';
import { runPipeline } from './pipeline/orchestrator';
import { runUpdate, checkForUpdates } from './commands/update';
import { handleMcpCommand } from './mcp/commands';
import { handleHistoryCommand } from './conversations/commands';
import { runCommand } from './tools/terminal';
import { runPythonCode } from './tools/python';
import { runSmokeTests, buildQuickChecks, printSmokeReport } from './tools/smoke';
import { takeScreenshot } from './tools/browser';
import { screenshotAndAnalyze } from './tools/vision';
import { doctor } from './commands/doctor';
import { initCommand } from './commands/init';
import { runSystemTest } from './commands/test-runner';
import { loadConversationMessages, getConversationMeta } from './conversations/manager';
import { conversationOwnedElsewhere, flushOnExit, startFreshSession } from './services/session-memory';
import { initializeInteractiveSession } from './services/interactive-session';
import * as path from 'path';
import { DEHA_VERSION_LABEL } from './version';
import { logger } from './services/logger';
import { createShoppingCommand } from './commands/shopping-command';
import { handleJobsCommand } from './commands/jobs';

export class DehaCLI {
  private program: Command;

  constructor() {
    this.program = new Command();
    this.init();
  }

  private init(): void {
    this.program
      .name('deha')
      .description(chalk.bold('DEHA') + ' — Akıllı AI Kodlama Asistanı')
      .version(DEHA_VERSION_LABEL, '-v, --version', 'Sürümü göster')
      .option('-p, --provider <provider>', 'Provider: claude|openai|deepseek|ollama|openrouter|xai|custom')
      .option('-k, --api-key <key>', 'API anahtarını doğrudan gir')
      .option('-u, --url <url>', 'Custom API endpoint URL (custom provider için)')
      .option('--continue', 'Bu dizindeki son sohbete kaldığı yerden devam et');

    // ── deha chat "soru" ──────────────────────────────────────────────────
    this.program
      .command('chat <prompt>')
      .description('Tek seferlik streaming soru')
      .action(async (prompt: string) => {
        const config = this.buildConfig();
        try {
          await chat(prompt, config);
        } catch (err: unknown) {
          logger.error('Hata', err);
          process.exit(1);
        }
      });

    this.program
      .command('benchmark <question>')
      .description('Run one isolated benchmark question with a small tool budget')
      .action(async (question: string) => {
        process.env.DEHA_SESSION_SCOPE = 'benchmark-' + randomUUID();
        startFreshSession();
        const usageStart = getUsageSnapshot();
        try {
          const result = await runAgent(question, { ...this.buildConfig(), maxToolRounds: 10 }, [],
            undefined,
            'Answer the benchmark question using local evidence. Search narrowly with grep, then read only relevant lines. Use Python for bounded analysis. Give the answer as soon as you have enough evidence.',
            undefined, {
              stage: {
                allowedTools: ['read_file', 'grep', 'search_in_files', 'run_python'],
                maxToolResultChars: 12_000,
              },
            });
          console.log(JSON.stringify({ answer: result.response, usage: getUsageSince(usageStart) }));
        } finally {
          await flushOnExit();
        }
      });

    // ── deha build "görev" ────────────────────────────────────────────────
    this.program
      .command('build <task>')
      .description('Planner/Coder/Judge build akışını çalıştır')
      .option('--planner-provider <p>', 'Planner provider')
      .option('--no-planner', 'Skip Planner')
      .option('--no-judge', 'Skip Judge')
      .option('--coder-mode <mode>', 'Coder: agent or blocks')
      .option('--checkpoints', 'Planner checkpoints supervise tool Coder')
      .option('--no-checkpoints', 'Use the standard pipeline')
      .option('--plan-only', 'Save a plan without running Coder or Judge')
      .option('--use-saved-plan', 'Use the active project saved plan')
      .option('--planner-model <m>', 'Planner model')
      .option('--planner-key <k>', 'Planner API key')
      .option('--planner-url <u>', 'Planner custom API URL')
      .option('--coder-provider <p>',   'Coder provider')
      .option('--coder-model <m>',      'Coder model')
      .option('--coder-key <k>',        'Coder API key')
      .option('--coder-url <u>',        'Coder custom API URL')
      .option('--judge-provider <p>', 'Judge provider')
      .option('--judge-model <m>', 'Judge model')
      .option('--judge-key <k>', 'Judge API key')
      .option('--judge-url <u>', 'Judge custom API URL')
      .action(async (task: string, opts) => {
        const config = this.buildConfig();

        for (const name of ['planner', 'judge'] as const) {
          if (opts[name + 'Provider']) config.pipeline[name].provider = opts[name + 'Provider'] as Provider;
          if (opts[name + 'Model']) config.pipeline[name].model = opts[name + 'Model'];
          if (opts[name + 'Key']) config.pipeline[name].apiKey = opts[name + 'Key'];
          if (opts[name + 'Url']) config.pipeline[name].apiUrl = opts[name + 'Url'];
        }
        if (opts.coderProvider)   config.pipeline.coder.provider   = opts.coderProvider as Provider;
        if (opts.coderModel)      config.pipeline.coder.model      = opts.coderModel;
        if (opts.coderKey)        config.pipeline.coder.apiKey     = opts.coderKey;
        if (opts.coderUrl)        config.pipeline.coder.apiUrl     = opts.coderUrl;

        try {
          if (opts.coderMode && !['agent', 'blocks'].includes(opts.coderMode)) throw new Error('Coder mode must be agent or blocks.');
          await initializeInteractiveSession(process.cwd(), [], undefined, { resume: !!opts.useSavedPlan });
          const result = await runPipeline(task, config, [], undefined, { planner: opts.planner === false ? false : undefined, judge: opts.judge === false ? false : undefined, coderMode: opts.coderMode, planOnly: opts.planOnly, useSavedPlan: opts.useSavedPlan, checkpoints: opts.checkpoints });
          if (!result.success) process.exitCode = 1;
        } catch (err: unknown) {
          logger.error('Pipeline hatası', err);
          process.exitCode = 1;
        } finally {
          await flushOnExit();
        }
      });

    // ── deha judge <file> <task...> ──────────────────────────────────────────
    this.program
      .command('judge <file> <task...>')
      .description('Sadece Judge rolünü çalıştırarak bir dosyayı değerlendir')
      .action(async (file: string, taskParts: string[]) => {
        const config = this.buildConfig();
        const task = taskParts.join(' ');
        const fs = await import('fs');
        if (!fs.existsSync(file)) {
          logger.error(`Dosya bulunamadı: ${file}`);
          process.exit(1);
        }
        const code = fs.readFileSync(file, 'utf-8');
        try {
          logger.write(chalk.bold(`\n⚖️  JUDGE çalışıyor... [Dosya: ${file}]`));
          const { runJudge } = await import('./pipeline/judge');
          const verdict = await runJudge(task, 'Manuel Değerlendirme (No Plan)', code, config, (chunk) => {
            logger.raw(chalk.yellow(chunk));
          });
          logger.write('\n' + chalk.bold('─'.repeat(40)));
          if (verdict.pass) {
            logger.write(chalk.bgGreen.black(` ✓ PASS `) + chalk.green(` • Skor: ${verdict.score}`));
          } else {
            logger.write(chalk.bgRed.white(` ✗ FAIL `) + chalk.red(` • Skor: ${verdict.score}`));
          }
        } catch (err: unknown) {
          logger.error('Judge hatası', err);
          process.exit(1);
        }
      });

    // ── deha setup ────────────────────────────────────────────────────────
    this.program
      .command('setup')
      .description('Bağlantıları test et ve kurulumu doğrula')
      .action(async () => {
        const config = this.buildConfig();
        await setup(config);
      });

    // ── deha update ───────────────────────────────────────────────────────
    this.program
      .command('update')
      .description('Güncelleme kontrol et ve kur')
      .action(async () => { await runUpdate(); });

    // ── deha mcp <alt-komut> ──────────────────────────────────────────────
    this.program
      .command('mcp [args...]')
      .description('MCP sunucu yönetimi (list, install, add, remove, catalog)')
      .action(async (args: string[]) => {
        await handleMcpCommand(args.join(' '));
      });

    // ── deha history [args] ───────────────────────────────────────────────
    this.program
      .command('history [args...]')
      .description('Eski sohbetleri listele veya görüntüle')
      .action(async (args: string[]) => {
        await handleHistoryCommand(args.join(' '));
      });

    // ── deha run <komut> ─────────────────────────────────────────────────
    this.program.command('jobs [args...]')
      .description('Arka plan işlerini API çağrısı yapmadan listele, bekle veya iptal et')
      .action(async (args: string[]) => {
        try { await handleJobsCommand(args.join(' ')); }
        catch (error) { logger.error(String(error)); process.exitCode = 1; }
      });

    this.program
      .command('run <command...>')
      .description('Terminal komutu çalıştır (streaming output)')
      .option('-d, --dir <path>', 'Çalışma dizini')
      .option('-t, --timeout <sec>', 'Timeout saniye', '60')
      .action(async (cmdParts: string[], opts) => {
        const cmd = cmdParts.join(' ');
        try {
          const r = await runCommand(cmd, {
            cwd: opts.dir,
            timeout: parseInt(opts.timeout, 10) * 1000,
            stream: true, shell: true,
          });
          process.exit(r.exitCode);
        } catch (err: unknown) {
          logger.error('Hata', err);
          process.exit(1);
        }
      });

    // ── deha python <dosya veya -c kod> ─────────────────────────────────
    this.program
      .command('python [file]')
      .description('Python dosyası veya satır içi kodu çalıştır')
      .option('-c, --code <code>', 'Çalıştırılacak Python kodu')
      .option('-p, --packages <pkgs>', 'Kurulacak pip paketleri (virgülle)')
      .option('--venv', 'Sanal ortam kullan')
      .action(async (file: string | undefined, opts) => {
        const { runPythonCode: rpc, detectPython, createVenv } = await import('./tools/python');
        const python = await detectPython();
        if (!python) { logger.error('Python bulunamadı'); process.exit(1); }
        const code = opts.code ?? (file ? require('fs').readFileSync(file, 'utf-8') : '');
        if (!code) { logger.error('Kod veya dosya gerekli'); process.exit(1); }
        const packages = opts.packages ? opts.packages.split(',').map((s: string) => s.trim()) : [];
        const venvPath = opts.venv ? await createVenv(process.cwd()) : undefined;
        const r = await rpc(code, { installPackages: packages, venvPath });
        if (r.stdout) process.stdout.write(r.stdout);
        if (r.stderr) process.stderr.write(r.stderr);
        process.exit(r.exitCode);
      });

    // ── deha smoketest <url> ─────────────────────────────────────────────
    this.program
      .command('smoketest <url>')
      .description('HTTP smoke testleri çalıştır')
      .option('-r, --routes <routes>', 'Test edilecek rotalar (virgülle)', '/')
      .option('-s, --status <code>', 'Beklenen status kodu')
      .option('-m, --max-ms <ms>', 'Maksimum yanıt süresi')
      .action(async (url: string, opts) => {
        const routes = opts.routes.split(',').map((r: string) => r.trim());
        const checks = buildQuickChecks(url, routes);
        if (opts.status) checks.forEach((c) => { c.expectedStatus = parseInt(opts.status, 10); });
        if (opts.maxMs)  checks.forEach((c) => { c.maxMs = parseInt(opts.maxMs, 10); });
        const report = await runSmokeTests(checks);
        printSmokeReport(report);
        process.exit(report.failed > 0 ? 1 : 0);
      });

    // ── deha screenshot <url> ────────────────────────────────────────────
    this.program
      .command('screenshot <url>')
      .description('Web sayfasının ekran görüntüsünü al')
      .option('-o, --output <path>', 'Kayıt yolu')
      .option('--full-page', 'Tüm sayfayı yakala')
      .option('-w, --wait <ms>', 'Sayfa yükleme bekleme (ms)', '1500')
      .action(async (url: string, opts) => {
        try {
          logger.raw(chalk.dim('Screenshot alınıyor... '));
          const p = await takeScreenshot(url, {
            fullPage: opts.fullPage,
            outputPath: opts.output,
            waitMs: parseInt(opts.wait, 10),
          });
          logger.write(chalk.green('✓'));
          logger.write(chalk.dim(`Kaydedildi: ${p}`));
        } catch (err: unknown) {
          logger.error('Screenshot hatası', err);
          logger.write(chalk.dim('Playwright için: npx playwright install chromium'));
          process.exit(1);
        }
      });

    // ── deha vision <url veya dosya> ─────────────────────────────────────
    this.program
      .command('vision <target>')
      .description('URL veya görüntü dosyasını vision model ile analiz et')
      .option('-q, --prompt <text>', 'Vision modele özel soru')
      .option('--full-page', 'Tam sayfa screenshot')
      .action(async (target: string, opts) => {
        const config = this.buildConfig();
        try {
          if (target.startsWith('http')) {
            logger.raw(chalk.dim('Screenshot + analiz yapılıyor...\n\n'));
            const { screenshotPath, analysis } = await screenshotAndAnalyze(target, config, {
              prompt: opts.prompt, fullPage: opts.fullPage,
            });
            logger.write(chalk.dim(`Screenshot: ${screenshotPath}\n`));
            logger.write(analysis);
          } else {
            const { analyzeExistingImage } = await import('./tools/vision');
            const analysis = await analyzeExistingImage(target, config, opts.prompt);
            logger.write(analysis);
          }
        } catch (err: unknown) {
          logger.error('Vision hatası', err);
          process.exit(1);
        }
      });

    // ── deha stats ────────────────────────────────────────────────────────
    this.program
      .command('stats')
      .description('Token usage and cost statistics (daily/weekly/monthly)')
      .action(() => {
        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const { printStats } = require('./services/usage-tracker');
        printStats();
      });

    // ── deha init ─────────────────────────────────────────────────────────
    this.program
      .command('init')
      .description('Proje başlatma: .env, API keys, MCP, Playwright kurulumu')
      .action(async () => {
        await initCommand();
      });

    // ── deha resume <id> ──────────────────────────────────────────────────
    this.program
      .command('resume <id>')
      .description('Önceki bir sohbeti ID ile devam ettir')
      .action(async (id: string) => {
        const config = this.buildConfig();
        const messages = loadConversationMessages(id);
        if (!messages) {
          logger.error(`Sohbet bulunamadı: ${id}`);
          process.exit(1);
        }
        const owner = conversationOwnedElsewhere(id, process.cwd());
        if (owner) {
          logger.error(`Bu sohbet şu an başka bir terminalde (${owner}) açık — aynı sohbete iki ajan yazarsa karışır. O terminalde devam et.`);
          process.exit(1);
        }
        const meta = getConversationMeta(id);
        if (meta?.workDir && path.resolve(meta.workDir) !== path.resolve(process.cwd())) {
          logger.write(
            chalk.dim(`\n  Sohbet kendi proje dizininde sürdürülüyor: ${meta.workDir}\n`),
          );
        }
        await interactive(config, messages, id);
      });

    // ── deha test ─────────────────────────────────────────────────────────
    this.program
      .command('test')
      .description('API bağlantı ve pipeline entegrasyon testleri')
      .action(async () => {
        const config = this.buildConfig();
        try {
          await runSystemTest(config);
        } catch (err: unknown) {
          logger.error('Test hatası', err);
          process.exit(1);
        }
      });

    // ── deha doctor ──────────────────────────────────────────────────────
    this.program
      .command('doctor')
      .description('Sistem tanılaması: bağımlılık, config ve ortam kontrolleri')
      .action(async () => {
        await doctor();
      });

    // ── deha shopping ─────────────────────────────────────────────────────
    this.program.addCommand(createShoppingCommand());

    // ── deha (default: interaktif mod) ────────────────────────────────────
    this.program.action(async () => {
      const config = this.buildConfig();
      await interactive(config, [], undefined, { resume: !!this.program.opts().continue });
    });
  }

  private buildConfig(): DehaConfig {
    const opts = this.program.opts();
    const overrides: Partial<DehaConfig> = {};
    if (opts.provider) overrides.provider = opts.provider as Provider;
    if (opts.url)      overrides.customApiUrl = opts.url;
    if (opts.apiKey) {
      const p = (opts.provider as Provider) || (process.env.DEHA_PROVIDER as Provider) || 'claude';
      if (p === 'claude')      overrides.anthropicApiKey  = opts.apiKey;
      if (p === 'openai')      overrides.openaiApiKey     = opts.apiKey;
      if (p === 'deepseek')    overrides.deepseekApiKey   = opts.apiKey;
      if (p === 'openrouter')  overrides.openrouterApiKey = opts.apiKey;
      if (p === 'xai')         overrides.xaiApiKey        = opts.apiKey;
      if (p === 'custom')      overrides.customApiKey     = opts.apiKey;
    }
    return getConfig(overrides);
  }

  async run(): Promise<void> {
    // Sadece opsiyon flag'leri varsa (--help, --version) → commander'a bırak
    // Hiç argüman yoksa → interactive mod
    // Bilinmeyen komut varsa → hata + exit (commander'ın process.exit'ine güvenme)
    const nonOptionArgs = process.argv.slice(2).filter(a => !a.startsWith('-'));

    if (nonOptionArgs.length === 0) {
      // Sadece flag'ler (--help, --version) veya hiçbir şey
      if (process.argv.length === 2) {
        const config = this.buildConfig();
        await interactive(config);
        return;
      }
      // --help veya --version → commander halletsin
      await this.program.parseAsync(process.argv);
      return;
    }

    // Bilinmeyen komut kontrolü
    const knownCommands = this.program.commands.map(c => c.name());
    const firstArg = nonOptionArgs[0];
    if (!knownCommands.includes(firstArg)) {
      logger.write(chalk.red(`\n✗ Bilinmeyen komut: "${firstArg}"\n`));
      logger.write(chalk.dim(`Mevcut komutlar: ${knownCommands.join(', ')}\n\n`));
      process.exit(1);
      return;
    }

    await this.program.parseAsync(process.argv);
  }
}
