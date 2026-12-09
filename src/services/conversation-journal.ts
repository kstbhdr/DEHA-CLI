import * as fs from 'fs';
import * as path from 'path';
import { randomUUID } from 'crypto';

export type JournalStatus = 'todo' | 'doing' | 'done' | 'blocked' | 'cancelled' | 'superseded';
export interface JournalTask {
  id: string; key: string; title: string; status: JournalStatus; source: 'mission' | 'brain' | 'pipeline' | 'manual';
  parentId?: string; createdAt: string; updatedAt: string; closedAt?: string; reason?: string; evidence?: string;
  history: { at: string; status: JournalStatus; reason?: string; evidence?: string }[];
}
export interface JournalNote { id: string; kind: string; text: string; at: string; taskId?: string; supersededAt?: string; source?: 'brain'; }
export interface ConversationJournal { version: 1; conversationId: string; routingId?: string; currentMissionId?: string; createdAt: string; updatedAt: string; tasks: JournalTask[]; notes: JournalNote[]; }
export interface JournalState {
  conversationId?: string; sessionId: string; journal?: ConversationJournal;
  activeTask?: { id?: string; originalUserRequest: string; taskState: string; startedAt?: string; updatedAt?: string; lastMeaningfulToolResult?: string; cancellationReason?: string } | null;
  workspace?: unknown;
}
const closed = (status: JournalStatus) => ['done', 'cancelled', 'superseded'].includes(status);
export function journalFor(state: JournalState): ConversationJournal {
  const id = state.conversationId || state.sessionId;
  if (!state.journal || state.journal.conversationId !== id) {
    const at = new Date().toISOString();
    state.journal = { version: 1, conversationId: id, routingId: randomUUID(), createdAt: at, updatedAt: at, tasks: [], notes: [] };
  }
  return state.journal;
}
export function upsertTask(journal: ConversationJournal, item: Pick<JournalTask, 'key' | 'title' | 'status' | 'source'> & Partial<JournalTask>, at = new Date().toISOString()): JournalTask {
  item = Object.fromEntries(Object.entries(item).filter(([, value]) => value !== undefined)) as typeof item;
  let task = journal.tasks.find(t => t.key === item.key);
  if (!task) {
    task = { ...item, id: item.id || randomUUID(), createdAt: item.createdAt || at, updatedAt: at, history: [] };
    journal.tasks.push(task);
  } else if (task.title === item.title && task.status === item.status && task.parentId === item.parentId && (item.reason === undefined || task.reason === item.reason) && (item.evidence === undefined || task.evidence === item.evidence)) return task;
  Object.assign(task, item, { updatedAt: at });
  task.closedAt = closed(task.status) ? task.closedAt || at : undefined;
  task.history.push({ at, status: task.status, reason: task.reason, evidence: task.evidence });
  journal.updatedAt = at;
  return task;
}
export function addNote(journal: ConversationJournal, kind: string, text: string, taskId?: string): JournalNote {
  const prior = journal.notes.find(n => n.kind === kind && n.text === text && n.taskId === taskId && !n.supersededAt);
  if (prior) return prior;
  const note = { id: randomUUID(), kind, text: text.trim(), taskId, at: new Date().toISOString() };
  journal.notes.push(note); journal.updatedAt = note.at; return note;
}
export function syncJournal(state: JournalState): ConversationJournal {
  const journal = journalFor(state), mission = state.activeTask;
  journal.currentMissionId = mission?.id;
  if (mission) {
    const status: JournalStatus = mission.taskState === 'COMPLETE' ? 'done' : mission.taskState === 'CANCELLED' ? 'cancelled' : ['BLOCKED', 'INTERRUPTED'].includes(mission.taskState) ? 'blocked' : 'doing';
    upsertTask(journal, { key: 'mission:' + (mission.id || mission.originalUserRequest), title: mission.originalUserRequest, source: 'mission', status,
      createdAt: mission.startedAt, reason: mission.cancellationReason,
      ...(status === 'done' && mission.lastMeaningfulToolResult ? { evidence: mission.lastMeaningfulToolResult.slice(0, 1200) } : {}) }, mission.updatedAt || new Date().toISOString());
  }
  const brain = (state.workspace as any)?.brain;
  if (brain) {
    const parent = brain.planTaskId || journal.tasks.find(t => t.source === 'brain' && t.title === brain.steps?.[0]?.text)?.parentId || mission?.id || 'conversation';
    const keys = new Set<string>();
    for (const step of brain.steps ?? []) {
      const key = `brain:${parent}:${String(step.text).toLowerCase().replace(/\s+/g, ' ').trim()}`; keys.add(key);
      const prior = journal.tasks.find(t => t.key === key);
      // A new plan cannot silently resurrect a cancelled task.
      if (prior?.status === 'cancelled' && step.status !== 'cancelled') { step.status = 'cancelled'; continue; }
      upsertTask(journal, { key, title: step.text, status: step.status, source: 'brain', parentId: parent, reason: step.reason, evidence: step.evidence });
    }
    for (const task of journal.tasks.filter(t => t.source === 'brain' && t.parentId === parent && !keys.has(t.key) && !closed(t.status))) upsertTask(journal, { ...task, status: 'superseded', reason: 'Replaced by a newer plan; this is not completion.' });
    for (const [field, kind] of [['findings', 'finding'], ['decisions', 'decision'], ['deadEnds', 'dead_end']] as const) {
      for (const text of brain[field] ?? []) addNote(journal, kind, text, parent).source = 'brain';
      for (const note of journal.notes.filter(n => n.source === 'brain' && n.kind === kind && n.taskId === parent && !n.supersededAt && !(brain[field] ?? []).includes(n.text))) note.supersededAt = new Date().toISOString();
    }
    if (brain.criteria) addNote(journal, 'acceptance', brain.criteria, parent).source = 'brain';
    for (const note of journal.notes.filter(n => n.source === 'brain' && n.kind === 'acceptance' && n.taskId === parent && !n.supersededAt && n.text !== brain.criteria)) note.supersededAt = new Date().toISOString();
  }
  return journal;
}
const line = (value: string, max = 700) => value.replace(/\s+/g, ' ').slice(0, max);
function taskLine(task: JournalTask): string {
  const mark = task.status === 'done' ? 'x' : task.status === 'cancelled' ? '-' : task.status === 'doing' ? '~' : ' ';
  return `- [${mark}] ${line(task.title)}\n  ID: ${task.id} | ${task.status} | created ${task.createdAt} | updated ${task.updatedAt}` +
    (task.reason ? '\n  Reason / user instruction: ' + line(task.reason, 2000) : '') + (task.evidence ? '\n  Evidence: ' + line(task.evidence, 2000) : '');
}
export function renderJournalContext(journal: ConversationJournal, maxChars = 5000): string {
  const current = journal.tasks.filter(t => !closed(t.status));
  const cancelled = journal.tasks.filter(t => t.status === 'cancelled');
  const notes = journal.notes.filter(n => !n.supersededAt && ['user_instruction', 'constraint', 'decision', 'dead_end'].includes(n.kind));
  const isCurrent = (task: JournalTask) => task.key === 'mission:' + journal.currentMissionId || !!journal.currentMissionId && (task.parentId === journal.currentMissionId || journal.tasks.some(parent => parent.key === task.parentId && parent.parentId === journal.currentMissionId));
  const ordered = [...current.filter(isCurrent), ...current.filter(t => !isCurrent(t))];
  const parts = [
    `Conversation: ${journal.conversationId}. Today: ${new Date().toISOString().slice(0, 10)} UTC. Updated: ${journal.updatedAt}. Current mission ID: ${journal.currentMissionId || '(none)'}. Completed/cancelled/superseded items are HISTORY, never new work. Backlog is not the current objective. Only an explicit new user instruction can reopen cancelled work.`,
    'USER RESTRICTIONS / CANCELLED WORK (never resume from an old summary):',
    ...cancelled.slice(-10).reverse().map(t => `[${t.updatedAt}] CANCELLED ${line(t.title, 180)}. Reason: ${line(t.reason || '(no reason supplied)', 400)}`),
    ...notes.filter(n => ['user_instruction', 'constraint'].includes(n.kind)).slice(-8).reverse().map(n => `[${n.at}] ${n.kind}: ${line(n.text, 400)}`),
    'OPEN TASKS (IDs are stable):', ...ordered.slice(0, 12).map(t => `[${t.updatedAt}] ${isCurrent(t) ? 'CURRENT' : 'BACKLOG'} ${t.id} ${t.status}: ${line(t.title, 250)}`),
    'RECENT DECISIONS / FAILED APPROACHES:', ...notes.filter(n => ['decision', 'dead_end'].includes(n.kind)).slice(-6).map(n => `[${n.at}] ${n.kind}: ${line(n.text, 240)}`),
    'RECENTLY CLOSED:', ...journal.tasks.filter(t => t.status === 'done').slice(-4).map(t => `[${t.closedAt}] DONE: ${line(t.title, 180)}`),
  ];
  let output = '';
  for (const part of parts) { if (output.length + part.length + 1 > maxChars) break; output += part + '\n'; }
  return output;
}
function atomic(file: string, content: string): void {
  if (fs.existsSync(file) && fs.readFileSync(file, 'utf8') === content) return;
  fs.writeFileSync(file + '.tmp', content, 'utf8'); fs.renameSync(file + '.tmp', file);
}
export function writeJournalFiles(dir: string, journal: ConversationJournal): void {
  fs.mkdirSync(dir, { recursive: true });
  atomic(path.join(dir, 'records.json'), JSON.stringify(journal, null, 2));
  const header = `Conversation: ${journal.conversationId}\nCreated: ${journal.createdAt}\nUpdated: ${journal.updatedAt}\nAll timestamps are UTC. Generated from records.json; use the conversation_memory / brain / task_plan tools to update.\n`;
  atomic(path.join(dir, 'task.md'), '# Conversation tasks\n\n' + header + '\n## Open\n' + journal.tasks.filter(t => !closed(t.status)).map(taskLine).join('\n\n') + '\n\n## Closed / cancelled / superseded history\n' + journal.tasks.filter(t => closed(t.status)).map(t => taskLine(t) + '\n' + t.history.map(h => `  - ${h.at}: ${h.status}${h.reason ? ' — ' + line(h.reason) : ''}${h.evidence ? ' — ' + line(h.evidence) : ''}`).join('\n')).join('\n\n') + '\n');
  atomic(path.join(dir, 'secondbrain.md'), '# Conversation Second Brain\n\n' + header + '\n## Current working memory\n' + renderJournalContext(journal, 12000) + '\n## Dated notes (older entries are history)\n' + journal.notes.map(n => `- [${n.at}] ${n.kind} | ${n.id}${n.taskId ? ' | task ' + n.taskId : ''}${n.supersededAt ? ' | superseded ' + n.supersededAt : ''}\n  ${n.text.replace(/\n/g, '\n  ')}`).join('\n') + '\n');
  const transcript = path.join(dir, 'conversation.md');
  if (!fs.existsSync(transcript)) atomic(transcript, '# Conversation\n\n' + header + '\nMessages are appended with their capture timestamp; machine checkpoints preserve tool calls and archived context.\n');
}
export function appendTranscript(dir: string, role: string, content: string | null, toolId?: string): void {
  fs.appendFileSync(path.join(dir, 'conversation.md'), `\n## ${new Date().toISOString()} — ${role}${toolId ? ' (' + toolId + ')' : ''}\n\n${content || '(tool call / empty content)'}\n`, 'utf8');
}
