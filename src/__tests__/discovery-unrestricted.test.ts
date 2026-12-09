import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs'; import * as os from 'os'; import * as path from 'path';
import { getActiveTask, loadSession, resetSession, setActiveTask, updateActiveTask } from '../services/session-memory';
import { requiresImplementation } from '../services/implementation-intent';
import { runAgent } from '../commands/agent';
import * as ai from '../services/ai-service';
import { getConfig } from '../config';
import { logger } from '../services/logger';

vi.mock('ioredis', () => ({ default: class {
  on() {} async connect() {} async get() { return null; } async set() {} async del() {} async quit() {}
} }));
let dir: string;
beforeEach(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'deha-unrestricted-'));
  await resetSession(dir); setActiveTask('Implement a benchmark and verify the diagnostics');
  vi.spyOn(logger, 'write').mockImplementation(() => {}); vi.spyOn(logger, 'raw').mockImplementation(() => {});
  vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });

describe('Inspection quotas removed', () => {
  it('keeps /smart intent detection without imposing any exploration budget', () => {
    expect(requiresImplementation('Implement the benchmark')).toBe(true);
    expect(requiresImplementation('kodu düzelt')).toBe(true);
    expect(requiresImplementation('Analysis only; no code changes')).toBe(false);
    expect(requiresImplementation('Explain the architecture')).toBe(false);
  });
  it.each(['deepseek', 'claude'] as const)('%s continues past both old quotas and ignores exhausted saved counters', async provider => {
    vi.stubEnv('DEHA_IMPLEMENTATION_GUARD', '1'); vi.stubEnv('DEHA_DISCOVERY_CALLS', '1');
    updateActiveTask({ implementation: { version: 1, phase: 'implementation', budget: 1, discoveryCalls: 12, deniedCalls: 6, focusedReads: 0, changedFiles: [] } });
    await loadSession(dir);
    fs.writeFileSync(path.join(dir, 'source.py'), Array.from({ length: 100 }, (_, i) => `value_${i} = ${i}`).join('\n'));
    let round = 0;
    const send = vi.spyOn(ai, provider === 'claude' ? 'sendWithTools' : 'sendWithToolsOpenAICompat').mockImplementation(async messages => {
      const seen = JSON.stringify(messages);
      expect(seen).not.toContain('[DISCOVERY LIMIT]'); expect(seen).not.toContain('IMPLEMENTATION PHASE');
      if (++round > 58) {
        return { text: 'Diagnostics verified [STATUS: COMPLETE]', toolCalls: [], rawAssistantMsg: { role: 'assistant', content: 'Diagnostics verified [STATUS: COMPLETE]' }, malformedToolCalls: 0, finishReason: 'stop', stopReason: 'end_turn' };
      }
      const name = round <= 7 ? 'write_file' : 'read_file';
      const input = round <= 7 ? { path: `part-${round}.cjs`, content: `module.exports = ${round};` }
        : { path: 'source.py', start_line: round - 7, end_line: round - 7 };
      const id = 'tool-' + round;
      return { text: '', toolCalls: [{ id, name, input }], rawAssistantMsg: { role: 'assistant', content: null, tool_calls: [{ id, type: 'function', function: { name, arguments: JSON.stringify(input) } }] }, malformedToolCalls: 0, finishReason: 'tool_calls', stopReason: 'tool_use' };
    });
    const result = await runAgent('Continue verification', getConfig({ provider, maxToolRounds: 80, maxContextTokens: 64000 }), [], undefined, undefined, undefined, { sectioned: true, taskAlreadyResolved: true });
    expect(send).toHaveBeenCalledTimes(59); expect(result.response).toContain('Diagnostics verified');
    expect(getActiveTask()?.taskState).toBe('COMPLETE');
    for (let i = 1; i <= 7; i++) expect(fs.existsSync(path.join(dir, `part-${i}.cjs`))).toBe(true);
    expect(getActiveTask()?.implementation?.deniedCalls).toBe(6); // historical data is not enforced or incremented
  });
});
