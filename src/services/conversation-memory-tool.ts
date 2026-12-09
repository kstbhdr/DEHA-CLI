import type { ToolDefinition } from './ai-service';
import { getConversationJournal, getWorkspaceContextRaw, getActiveTask, updateActiveTask, saveConversationJournal, cancelActiveTask } from './session-memory';
import { JournalStatus, addNote, upsertTask, renderJournalContext } from './conversation-journal';

export const CONVERSATION_MEMORY_TOOL: ToolDefinition = {
  name: 'conversation_memory',
  description: 'Manage this conversation only: dated tasks, decisions, constraints and cancellation reasons. Updates task.md and secondbrain.md automatically. View before recovering after compaction. Mark actual work done with evidence. Cancel exact tasks with the user reason/quote; never silently reopen closed work. Reopening requires an explicit user request. Build checkpoint approval remains exclusive to Planner.',
  input_schema: { type: 'object', properties: {
    action: { type: 'string', enum: ['view', 'add_task', 'update_task', 'add_note', 'supersede_note'] },
    id: { type: 'string', description: 'Stable task/note ID returned by view' }, text: { type: 'string' },
    status: { type: 'string', enum: ['todo', 'doing', 'done', 'blocked', 'cancelled'] },
    reason: { type: 'string', description: 'Exact user reason/quote for cancellation or a changed instruction' },
    evidence: { type: 'string', description: 'Actual file/test/result evidence for completion' },
    kind: { type: 'string', enum: ['finding', 'decision', 'constraint', 'dead_end'] },
  }, required: ['action'] },
};
export function executeConversationMemory(input: Record<string, unknown>): string {
  const journal = getConversationJournal();
  const text = String(input.text ?? '').trim().slice(0, 4000);
  if (input.action === 'add_task') {
    if (!text) return 'HATA: Task text is required.';
    const key = 'manual:' + (getActiveTask()?.id || journal.conversationId) + ':' + text.toLowerCase();
    if (journal.tasks.some(t => t.key === key && ['done', 'cancelled', 'superseded'].includes(t.status))) return 'HATA: This task is closed. Do not recreate it from old context.';
    upsertTask(journal, { key, title: text, status: 'todo', source: 'manual', parentId: getActiveTask()?.id });
  } else if (input.action === 'update_task') {
    const task = journal.tasks.find(t => t.id === input.id);
    if (!task) return 'HATA: Unknown task ID in this conversation.';
    if (task.source === 'pipeline') return 'HATA: Use task_plan for build progress; Planner alone approves checkpoints.';
    const status = String(input.status) as JournalStatus;
    if (!['todo', 'doing', 'done', 'blocked', 'cancelled'].includes(status)) return 'HATA: Invalid status.';
    if (['cancelled', 'done', 'superseded'].includes(task.status) && !['cancelled', 'done'].includes(status)) return 'HATA: Closed work cannot be silently reopened. Start a new task from an explicit new user request.';
    const reason = String(input.reason ?? '').trim().slice(0, 4000), evidence = String(input.evidence ?? '').trim().slice(0, 2000);
    if (status === 'cancelled' && !reason) return 'HATA: Preserve the user cancellation reason/quote.';
    if (status === 'done' && evidence.length < 10) return 'HATA: Completion needs concrete file/test/result evidence.';
    if (task.source === 'mission') {
      if (task.key !== 'mission:' + getActiveTask()?.id) return 'HATA: This mission is historical; do not modify another current task.';
      if (status === 'cancelled') cancelActiveTask(reason);
      else if (getActiveTask()?.id && task.key === 'mission:' + getActiveTask()!.id) updateActiveTask({ taskState: status === 'done' ? 'COMPLETE' : status === 'blocked' ? 'BLOCKED' : 'ACTIVE', lastMeaningfulToolResult: evidence || undefined });
      else return 'HATA: This mission is historical; do not modify another current task.';
    }
    if (task.source === 'brain') {
      const step = (getWorkspaceContextRaw() as any)?.brain?.steps?.find((s: any) => s.text === task.title);
      if (step) Object.assign(step, { status, reason, evidence });
    }
    upsertTask(journal, { ...task, status, reason: reason || task.reason, evidence: evidence || task.evidence });
  } else if (input.action === 'add_note') {
    if (!text || !['finding', 'decision', 'constraint', 'dead_end'].includes(String(input.kind))) return 'HATA: Give text and a supported kind.';
    addNote(journal, String(input.kind), text, getActiveTask()?.id);
  } else if (input.action === 'supersede_note') {
    const note = journal.notes.find(n => n.id === input.id);
    if (!note || !text) return 'HATA: Give a note ID and the replacement instruction / reason.';
    note.supersededAt = new Date().toISOString();
    if (note.source === 'brain') {
      const brain = (getWorkspaceContextRaw() as any)?.brain;
      const field = note.kind === 'finding' ? 'findings' : note.kind === 'decision' ? 'decisions' : note.kind === 'dead_end' ? 'deadEnds' : undefined;
      if (brain && field) brain[field] = brain[field].map((value: string) => value === note.text ? text : value);
    }
    addNote(journal, note.kind, text, note.taskId);
  } else if (input.action !== 'view') return 'HATA: Unknown conversation_memory action.';
  saveConversationJournal();
  return JSON.stringify({ context: renderJournalContext(journal), tasks: journal.tasks.slice(-30).map(t => ({ id: t.id, title: t.title, status: t.status, source: t.source, updatedAt: t.updatedAt })), notes: journal.notes.filter(n => !n.supersededAt).slice(-12) });
}

/** Only direct task-control phrases cancel automatically; specific restrictions stay as notes. */
export function isTaskCancellation(text: string): boolean {
  if (text.includes('```') || /\b(?:iptal etme|durdurma|vazgeçme|don't stop|do not stop|yapma demedim)\b/i.test(text)) return false;
  const clean = text.trim().replace(/^(?:kanka|lütfen|lutfen|please)[\s,]+/i, '');
  return /^(?:iptal(?: et)?|vazge[cç])(?:$|[,!.;]|\s+(?:çünkü|cunku|gerek|sebep))/i.test(clean) ||
    /^(?:cancel|stop|abort)(?:$|[,!.;]|\s+(?:because|this task|the task|current task))/i.test(clean) ||
    /^(?:(?:bu|mevcut)\s+(?:işi|isi|görevi|gorevi|işlemi|islemi)|bunu|görevi|gorevi)\s+(?:yapma|iptal et|durdur|bırak|birak)(?:$|[\s,.!;])/i.test(clean) ||
    /^(?:do not|don't)\s+(?:do|continue)\s+(?:this|the)\s+(?:task|work)(?:$|[\s,.!;])/i.test(clean);
}
