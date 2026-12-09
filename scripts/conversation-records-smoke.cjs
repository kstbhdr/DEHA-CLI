// Real interactive CLI: A -> /new B -> denied /code -> cancel in-flight -> resume A.
// All model requests go to this local fixture; no API spend.
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const http = require('node:http'), assert = require('node:assert/strict'), { spawn } = require('node:child_process');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'deha-conversation-records-'));
const home = path.join(dir, 'home'); fs.mkdirSync(home);
const cli = path.resolve(__dirname, '../dist/index.js');
const counts = { planner: 0, coder: 0, chat: 0 };
const latest = () => JSON.parse(fs.readFileSync(path.join(dir, '.deha/session-buffer.json'), 'utf8'));
const ownDir = id => path.join(dir, '.deha/sessions', id);
const strip = text => text.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '');
const reason = 'bu işi yapma çünkü gece GPU bütçesini koruyorum';
let serverError, onLongRequest = () => {}, idA, idB;
const server = http.createServer(async (req, res) => {
  try {
    let raw = ''; for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw), role = req.url.split('/')[1]; counts[role]++;
    if (role === 'chat') { onLongRequest(); return; } // Hold until the user's cancellation aborts this request.
    const content = role === 'planner'
      ? '## Plan\n- [ ] Create private-a.cjs and verify it\n[STATUS: COMPLETE]'
      : '```js\n// FILE: private-a.cjs\nmodule.exports = "PRIVATE_A";\n```\nSTEP_DONE: 1 | Created private-a.cjs with the requested PRIVATE_A implementation.';
    assert(['planner', 'coder'].includes(role));
    if (role === 'coder') assert(JSON.stringify(body.messages).includes('Create private-a.cjs'));
    const message = { role: 'assistant', content };
    if (body.stream) {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.end('data: ' + JSON.stringify({ choices: [{ delta: { content } }] }) + '\n\ndata: [DONE]\n\n'); return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ message, finish_reason: 'stop' }], usage: { prompt_tokens: 50, completion_tokens: 20 } }));
  } catch (err) { serverError = err; res.writeHead(500); res.end(JSON.stringify({ error: { message: String(err) } })); }
});
function launch(args, env, onText) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cli, ...args], { cwd: dir, env, windowsHide: true });
    let output = '', failed = false;
    const timer = setTimeout(() => { failed = true; child.kill(); reject(new Error('CLI timeout: ' + strip(output).slice(-2500))); }, 35000);
    const receive = chunk => {
      output += chunk;
      if (!failed) try { onText(strip(output), child); } catch (error) { failed = true; clearTimeout(timer); child.kill(); reject(error); }
    };
    child.stdout.on('data', receive); child.stderr.on('data', receive);
    child.on('error', error => { clearTimeout(timer); reject(error); });
    child.on('close', code => { clearTimeout(timer); resolve({ code, output: strip(output) }); });
  });
}
(async () => {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = 'http://127.0.0.1:' + server.address().port;
  const env = { ...process.env, USERPROFILE: home, HOME: home, DEHA_PROVIDER: 'custom', CUSTOM_MODEL: 'chat-fixture', CUSTOM_API_KEY: 'local', CUSTOM_API_URL: base + '/chat/v1',
    PLANNER_PROVIDER: 'custom', PLANNER_MODEL: 'planner-fixture', PLANNER_API_KEY: 'local', PLANNER_API_URL: base + '/planner/v1',
    CODER_PROVIDER: 'custom', CODER_MODEL: 'coder-fixture', CODER_API_KEY: 'local', CODER_API_URL: base + '/coder/v1',
    PIPELINE_CHECKPOINTS: '0', PIPELINE_CODER_MODE: 'blocks', PIPELINE_JUDGE_ENABLED: '0', PIPELINE_MAX_ITERATIONS: '1',
    DEHA_MAX_CONTEXT_TOKENS: '64000', DEHA_AUTO_START_SERVICES: '0', DEHA_MCP_AUTOCONNECT: '0', DEHA_CHECK_UPDATES: '0', NO_COLOR: '1', FORCE_COLOR: '0' };
  let step = 0;
  const first = await launch([], env, (text, child) => {
    if (step === 0 && text.includes('DEHA ❯ ')) { step = 1; child.stdin.write('/plan Create private-a.cjs and verify it\n'); }
    if (step === 1 && text.includes('Pipeline: planned')) { idA = latest().conversationId; step = 2; child.stdin.write('/new\n'); }
    if (step === 2 && text.includes('Yeni sohbet başlatıldı. ID:')) {
      idB = latest().conversationId; assert.notEqual(idB, idA); step = 3; child.stdin.write('/code\n');
    }
    if (step === 3 && text.includes('no saved build plan')) {
      assert.equal(counts.coder, 0); step = 4;
      onLongRequest = () => { child.stdin.write(reason + '\n'); };
      child.stdin.write('Run long task now\n');
    }
    if (step === 4 && text.includes('Görev durduruldu;')) {
      step = 5; const state = latest(); assert.equal(state.activeTask.taskState, 'CANCELLED');
      assert.equal(state.activeTask.cancellationReason, reason); child.stdin.write('/task\n');
    }
    if (step === 5 && text.includes('Conversation tasks') && text.includes('Reason / user instruction: ' + reason)) { step = 6; child.stdin.write('/exit\n'); }
  });
  if (serverError) throw serverError;
  assert.equal(first.code, 0, first.output.slice(-2200)); assert.equal(step, 6);
  const taskB = fs.readFileSync(path.join(ownDir(idB), 'task.md'), 'utf8');
  assert(!taskB.includes('private-a.cjs')); assert(taskB.includes('[-] Run long task now')); assert(taskB.includes(reason));
  assert(fs.readFileSync(path.join(ownDir(idB), 'conversation.md'), 'utf8').includes(reason));
  assert(fs.readFileSync(path.join(ownDir(idB), 'secondbrain.md'), 'utf8').includes(reason));
  let resumedStep = 0;
  const resumed = await launch(['resume', idA], env, (text, child) => {
    if (resumedStep === 0 && text.includes('DEHA ❯ ')) { resumedStep = 1; child.stdin.write('/code --coder-mode=blocks --no-judge\n'); }
    if (resumedStep === 1 && text.includes('Pipeline: applied')) { resumedStep = 2; child.stdin.write('/exit\n'); }
  });
  if (serverError) throw serverError;
  assert.equal(resumed.code, 0, resumed.output.slice(-2200)); assert.equal(resumedStep, 2);
  assert(fs.existsSync(path.join(dir, 'private-a.cjs')));
  assert(fs.readFileSync(path.join(ownDir(idA), 'task.md'), 'utf8').includes('[x] Create private-a.cjs'));
  assert(!fs.readFileSync(path.join(ownDir(idA), 'secondbrain.md'), 'utf8').includes(reason));
  assert.equal(counts.coder, 1); assert.equal(counts.planner, 1); assert.equal(counts.chat, 1);
  console.log(JSON.stringify({ passed: ['fresh conversation cannot code another conversation plan', 'cancel message aborts a real in-flight request', 'reason saved on exact task line', 'dated local transcript and secondbrain', 'separate process resumes A plan without B memory', 'completed tasks closed in task.md'], requests: counts, artifacts: dir }, null, 2));
})().catch(error => { console.error(error); process.exitCode = 1; }).finally(() => { server.closeAllConnections(); server.close(); });
