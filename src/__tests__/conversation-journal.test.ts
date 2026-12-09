import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import { randomUUID } from 'crypto';
import axios from 'axios';

const fixtures = await vi.hoisted(async () => {
  const fs = await import('fs'), os = await import('os'), path = await import('path');
  return { home: fs.mkdtempSync(path.join(os.tmpdir(), 'deha-journal-tests-')) };
});
vi.mock('os', async original => ({ ...await original<typeof import('os')>(), homedir: () => fixtures.home }));
vi.mock('ioredis', () => ({ default: class { on() {} async connect() {} async get() { return null; } async set() {} async del() {} async quit() {} } }));
vi.mock('axios', () => ({ default: { post: vi.fn(), isAxiosError: (e: any) => !!e?.response } }));

import * as session from '../services/session-memory';
import { createPlan, loadLatestPlan, planPath, planTool, savePlan, importLegacyPlan } from '../pipeline/task-plan';
import { executeBrainTool } from '../services/sectioned-context/brain';
import { executeConversationMemory, isTaskCancellation } from '../services/conversation-memory-tool';
import { createTurnAssembler } from '../services/sectioned-context';
import { resolveTaskForUserMessage, runAgent } from '../commands/agent';
import { getConfig } from '../config';
import { callRole, sendWithToolsOpenAICompat } from '../services/ai-service';
import { logger } from '../services/logger';

let root: string;
beforeEach(async () => {
  vi.clearAllMocks(); root = fs.mkdtempSync(path.join(fixtures.home, 'project-'));
  await session.resetSession(root); session.setConversationId(randomUUID());
  vi.spyOn(logger, 'write').mockImplementation(() => {});
  vi.spyOn(logger, 'raw').mockImplementation(() => {});
});
afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });
const read = (file: string) => fs.readFileSync(path.join(session.getSessionStorageDir(), file), 'utf8');

describe('Conversation-owned plans and dated memory', () => {
  it('keeps two plans private in the same project and rejects stale writes and forged pointers', async () => {
    session.setActiveTask('Private A');
    const a = createPlan(root, 'Private A', '- [ ] Implement A'), snapshot = session.getSessionSnapshot();
    const aDir = session.getSessionStorageDir();
    session.startFreshSession(root); session.setConversationId(randomUUID());
    expect(() => loadLatestPlan(root)).toThrow('no saved build plan');
    const b = createPlan(root, 'Private B', '- [ ] Implement B');
    expect(loadLatestPlan(root).id).toBe(b.id);
    expect(read('task.md')).not.toContain('Private A'); expect(read('secondbrain.md')).not.toContain('Private A');
    expect(() => savePlan(a)).toThrow('another conversation');
    expect(planTool(a, { action: 'update_step', index: 1, status: 'done', evidence: 'Pretend another conversation completed A.' })).toContain('HATA:');
    expect(fs.existsSync(path.join(root, '.deha', 'tasks', 'latest.json'))).toBe(false);
    await session.hydrateSession(snapshot.messages, { snapshot, workDir: root, preserveSummary: true });
    expect(session.getSessionStorageDir()).toBe(aDir); expect(loadLatestPlan(root).id).toBe(a.id);
    expect(read('task.md')).not.toContain('Private B');
    fs.writeFileSync(path.join(aDir, 'tasks', 'latest.json'), JSON.stringify({ id: b.id, conversationId: b.conversationId }));
    expect(() => loadLatestPlan(root)).toThrow('another conversation');
  });
  it('creates local conversation/tasks/secondbrain files, closes steps and retains dated reasons', async () => {
    vi.useFakeTimers(); vi.setSystemTime(new Date('2026-12-08T18:00:00Z'));
    session.setActiveTask('Add the login feature');
    await session.appendMessage({ role: 'user', content: 'Add the login feature' });
    executeBrainTool({ action: 'set_plan', steps: ['Implement login', 'Publish login'] });
    executeBrainTool({ action: 'add_decision', text: 'Keep passwords hashed.' });
    vi.setSystemTime(new Date('2026-12-09T06:00:00Z'));
    executeBrainTool({ action: 'update_step', index: 1, status: 'done', evidence: 'login.ts implemented and authentication tests passed' });
    executeBrainTool({ action: 'update_step', index: 2, status: 'cancelled', reason: 'Kullanıcı: yayınlama, canlı sistem henüz hazır değil.' });
    const tasks = read('task.md');
    expect(tasks).toContain('[x] Implement login'); expect(tasks).toContain('[-] Publish login');
    expect(tasks).toContain('2026-12-08T18:00:00.000Z'); expect(tasks).toContain('2026-12-09T06:00:00.000Z');
    expect(tasks).toContain('canlı sistem henüz hazır değil'); expect(read('secondbrain.md')).toContain('Keep passwords hashed.');
    expect(read('conversation.md')).toContain('Add the login feature');
    // A plan rewrite must not resurrect a user-cancelled step.
    executeBrainTool({ action: 'set_plan', steps: ['Implement login', 'Publish login'] });
    expect(session.getConversationJournal().tasks.find(t => t.title === 'Publish login')?.status).toBe('cancelled');
  });
  it('keeps cancellation reasons through compaction, blocks saved-plan resume and does not resurrect on continue', async () => {
    session.setActiveTask('Deploy to production');
    createPlan(root, 'Deploy to production', '- [ ] Deploy');
    const quote = 'bu işi yapma çünkü üretim veritabanı hazır değil';
    await session.appendMessage({ role: 'user', content: quote }); session.cancelActiveTask(quote);
    for (let i = 0; i < 30; i++) await session.appendMessage({ role: 'assistant', content: 'Later unrelated message ' + i });
    await session.archiveOldMessages(1, 0.1, 2);
    expect(session.getSessionMessages()).toHaveLength(2);
    expect(read('conversation.md')).toContain(quote); expect(read('task.md')).toContain(quote);
    expect(() => loadLatestPlan(root)).toThrow('cancelled');
    expect(resolveTaskForUserMessage('devam et').taskState).toBe('CANCELLED');
    const assembler = createTurnAssembler(getConfig({ provider: 'custom', maxContextTokens: 32000 }), [], 'openai');
    const context = assembler.build({ systemPrompt: 'test', userMessage: 'What is next?', history: session.getSessionMessages(), turn: [] });
    expect(JSON.stringify(context.messages)).toContain(quote); expect(JSON.stringify(context.messages)).toContain('CANCELLED');
    expect((await runAgent('devam et', getConfig())).response).toContain('iptal');
    const state = session.getSessionSnapshot();
    await session.hydrateSession(state.messages, { workDir: root, preserveSummary: true, snapshot: { ...state, journal: undefined } });
    expect(session.getConversationJournal().tasks.some(t => t.status === 'cancelled' && t.reason === quote)).toBe(true);
  });
  it('preserves decisions when condensed and allows only evidence-backed completion', () => {
    session.setActiveTask('Research');
    executeBrainTool({ action: 'add_decision', text: 'Original measured approach.' });
    executeBrainTool({ action: 'rewrite', section: 'decisions', items: ['New measured conclusion.'] });
    const secondbrain = read('secondbrain.md'); expect(secondbrain).toContain('Original measured approach.'); expect(secondbrain).toContain('superseded');
    const added = JSON.parse(executeConversationMemory({ action: 'add_task', text: 'Check integration' }));
    const task = added.tasks.find((t: any) => t.title === 'Check integration');
    expect(executeConversationMemory({ action: 'update_task', id: task.id, status: 'done' })).toContain('HATA:');
    executeConversationMemory({ action: 'update_task', id: task.id, status: 'done', evidence: 'Integration suite passed with 15 cases.' });
    expect(read('task.md')).toContain('[x] Check integration');
    expect(executeConversationMemory({ action: 'update_task', id: task.id, status: 'doing' })).toContain('HATA:');
    executeConversationMemory({ action: 'add_note', kind: 'constraint', text: 'Never use the GPU for preprocessing.' });
    const view = JSON.parse(executeConversationMemory({ action: 'view' }));
    expect(view.context).toContain('Never use the GPU for preprocessing.');
    const decision = session.getConversationJournal().notes.find(n => n.text === 'New measured conclusion.' && !n.supersededAt)!;
    executeConversationMemory({ action: 'supersede_note', id: decision.id, text: 'Updated measured conclusion.' });
    expect(session.getConversationJournal().notes.filter(n => !n.supersededAt).map(n => n.text)).not.toContain('New measured conclusion.');
    executeBrainTool({ action: 'set_criteria', text: 'Old acceptance criterion.' });
    executeBrainTool({ action: 'set_criteria', text: 'Current acceptance criterion.' });
    expect(session.getConversationJournal().notes.find(n => n.text === 'Old acceptance criterion.')?.supersededAt).toBeTruthy();
  });
  it('keeps yesterday\'s unfinished mission in backlog instead of presenting it as today\'s objective', () => {
    const old = session.setActiveTask('Yesterday benchmark');
    executeBrainTool({ action: 'set_plan', steps: ['Old benchmark step'] });
    session.setActiveTask('Current UI fix');
    const journal = session.getConversationJournal(), view = JSON.parse(executeConversationMemory({ action: 'view' }));
    expect(journal.tasks.find(t => t.key === 'mission:' + old.id)?.status).toBe('blocked');
    expect(view.context).toMatch(/BACKLOG[^\n]+Yesterday benchmark/);
    expect(view.context).toMatch(/CURRENT[^\n]+Current UI fix/);
    expect(journal.tasks.filter(t => t.title === 'Old benchmark step')).toHaveLength(1);
    session.cancelActiveTask('bu işi yapma çünkü UI düzeltmesi gereksiz');
    expect(session.getConversationJournal().tasks.find(t => t.title === 'Old benchmark step')?.status).toBe('todo');
    expect(session.getConversationJournal().tasks.find(t => t.title === 'Yesterday benchmark')?.status).toBe('blocked');
  });
  it('never follows an ambiguous legacy plan and imports only an explicit exact ID', () => {
    const plan = createPlan(root, 'Legacy task', '- [ ] Preserve legacy'), id = plan.id;
    const legacy = { ...plan } as any; delete legacy.conversationId;
    const folder = path.join(root, '.deha', 'tasks', id); fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(path.join(folder, 'state.json'), JSON.stringify(legacy));
    const original = fs.readFileSync(path.join(folder, 'state.json'), 'utf8');
    session.startFreshSession(root); session.setConversationId(randomUUID());
    expect(() => loadLatestPlan(root)).toThrow('no saved build plan');
    const imported = importLegacyPlan(root, id);
    expect(imported.id).not.toBe(id); expect(imported.conversationId).toBe(session.getConversationIdentity());
    expect(loadLatestPlan(root).id).toBe(imported.id); expect(fs.readFileSync(path.join(folder, 'state.json'), 'utf8')).toBe(original);
    expect(() => importLegacyPlan(root, '../outside')).toThrow();
    expect(planPath(imported)).toContain(session.getConversationIdentity());
  });
  it.each(['bu işi yapma çünkü pahalı', 'kanka bunu yapma, gerek kalmadı', 'görevi iptal et', 'cancel because budget'])('recognizes direct cancellation: %s', text => expect(isTaskCancellation(text)).toBe(true));
  it.each(['testleri atlama', 'iptal etme', 'iptal nasıl çalışıyor', 'stop using the GPU', 'kodu yapmadan önce oku', 'do not stop', '```\nbu işi yapma\n```'])('does not cancel unrelated restrictions or quoted code: %s', text => expect(isTaskCancellation(text)).toBe(false));
  it('keeps already completed work completed when the user forbids doing it again', () => {
    session.setActiveTask('Completed export'); session.completeActiveTask();
    session.cancelActiveTask('bu işi yapma çünkü export zaten var');
    expect(session.getActiveTask()?.taskState).toBe('COMPLETE');
    expect(read('task.md')).toContain('[x] Completed export');
    expect(read('secondbrain.md')).toContain('export zaten var');
  });
});

describe('xAI routing on tools and regular requests', () => {
  it('uses one persisted ID on chat, tools and retry, isolates new conversations and restores on resume', async () => {
    const response = { data: { choices: [{ message: { role: 'assistant', content: 'OK' }, finish_reason: 'stop' }], usage: {} } };
    vi.mocked(axios.post).mockResolvedValue(response);
    const config = getConfig({ provider: 'xai' });
    const role = { provider: 'xai' as const, model: 'grok-fixture', apiKey: 'dummy', apiUrl: 'http://127.0.0.1:1/v1' };
    config.roleOverride = role;
    const snapshot = session.getSessionSnapshot(), route = session.getConversationRoutingId();
    await callRole(role, config, [{ role: 'user', content: 'chat' }], 'test');
    await sendWithToolsOpenAICompat([{ role: 'user', content: 'tools' }], config, []);
    vi.mocked(axios.post).mockRejectedValueOnce({ response: { status: 400, data: { error: { message: "tool_choice required is not supported" } } } }).mockResolvedValue(response);
    await sendWithToolsOpenAICompat([{ role: 'user', content: 'retry tools' }], config, [], undefined, undefined, 'required');
    expect(axios.post).toHaveBeenCalledTimes(4);
    for (const call of vi.mocked(axios.post).mock.calls) expect((call[2] as any).headers['x-grok-conv-id']).toBe(route);
    session.startFreshSession(root); session.setConversationId(randomUUID()); expect(session.getConversationRoutingId()).not.toBe(route);
    await session.hydrateSession(snapshot.messages, { workDir: root, snapshot, preserveSummary: true }); expect(session.getConversationRoutingId()).toBe(route);
  });
});
