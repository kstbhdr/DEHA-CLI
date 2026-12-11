import { beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { randomUUID } from 'crypto';
import { resetSession, setActiveTask, getActiveTask, getSessionId } from '../services/session-memory';
import { waitBackgroundJob, maxWaitSeconds } from '../tools/background-jobs';
import { writeJobState, type BackgroundJob } from '../tools/job-state';
import { pollingSleepSeconds } from '../tools/index';

vi.mock('ioredis', () => ({ default: class {
  on() {} async connect() {} async get() { return null; } async set() {} async del() {} async quit() {}
} }));
let project: string;
beforeEach(async () => {
  vi.unstubAllEnvs();
  project = fs.mkdtempSync(path.join(os.tmpdir(), 'deha-long-wait-'));
  await resetSession(project); setActiveTask('Monitor training');
});
function seed(): { job: BackgroundJob; dir: string } {
  const id = `job-${randomUUID()}`;
  const dir = path.join(project, '.deha', 'jobs', id); fs.mkdirSync(dir, { recursive: true });
  const job: BackgroundJob = { id, command: 'monitor', cwd: project, taskId: getActiveTask()?.id,
    sessionId: getSessionId(), status: 'running', workerPid: process.pid, waitForCompletion: true,
    createdAt: new Date().toISOString(), timeoutSeconds: 3600 };
  writeJobState(dir, job); return { job, dir };
}

describe('Uzun job beklemesi (token tasarrufu)', () => {
  it('keeps the agent wait local past a quiet interval until the job exits', async () => {
    const { job, dir } = seed();
    const complete = setTimeout(() => {
      writeJobState(dir, { ...job, status: 'completed', exitCode: 0 });
    }, 1300);
    try {
      const result = JSON.parse(await waitBackgroundJob(
        { job_id: job.id, wait_seconds: 1 }, AbortSignal.timeout(4000), true,
      ));
      expect(result.status).toBe('completed');
      expect(result.waited_seconds).toBeGreaterThan(1);
    } finally {
      clearTimeout(complete);
    }
  });
  it('varsayılan üst sınır 60 sn değil 1800 sn; env ile ayarlanır', () => {
    expect(maxWaitSeconds()).toBe(1800);
    vi.stubEnv('DEHA_WAIT_JOB_MAX_SECONDS', '7200'); expect(maxWaitSeconds()).toBe(7200);
    vi.stubEnv('DEHA_WAIT_JOB_MAX_SECONDS', '5'); expect(maxWaitSeconds()).toBe(1800);
  });
  it('until_pattern eşleşince uzun beklemeyi erken bitirir ve satırı döndürür', async () => {
    const { job, dir } = seed();
    fs.writeFileSync(path.join(dir, 'stdout.log'), 'step 1 loss 0.9\n');
    setTimeout(() => fs.appendFileSync(path.join(dir, 'stdout.log'), 'step 2 loss 0.8\nEPOCH 1 done score=0.42\n'), 300);
    const started = Date.now();
    const result = JSON.parse(await waitBackgroundJob({ job_id: job.id, wait_seconds: 600, until_pattern: 'epoch [0-9]+ done' }));
    expect(Date.now() - started).toBeLessThan(6000);
    expect(result.matched_line).toContain('EPOCH 1 done');
    expect(result.status).toBe('running');
    expect(result.stdout).toContain('step 1');
    // Eşleşen satır okundu; aynı satır bir sonraki beklemede tekrar tetiklemez.
    const again = JSON.parse(await waitBackgroundJob({ job_id: job.id, wait_seconds: 3, until_pattern: 'epoch [0-9]+ done' }));
    expect(again.matched_line).toBeUndefined();
  }, 15000);
  it('geçersiz regex açık hata verir', async () => {
    const { job } = seed();
    await expect(waitBackgroundJob({ job_id: job.id, wait_seconds: 0, until_pattern: '(' })).rejects.toThrow('until_pattern');
  });
  it('kabukta uzun sleep ile yoklamayı tanır', () => {
    expect(pollingSleepSeconds('sleep 60; tail -n 20 train.log')).toBe(60);
    expect(pollingSleepSeconds('Start-Sleep -Seconds 90; Get-Content log -Tail 5')).toBe(90);
    expect(pollingSleepSeconds('timeout /t 45 && type log.txt')).toBe(45);
    expect(pollingSleepSeconds('sleep 2 && curl localhost')).toBe(2);
    expect(pollingSleepSeconds('python train.py')).toBe(0);
  });
});
