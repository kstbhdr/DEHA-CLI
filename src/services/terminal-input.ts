/** Inquirer and the chat readline must never own process.stdin at the same time. */
interface TerminalInputOwner { suspend(): void; restore(): void; }
let owner: TerminalInputOwner | undefined;
let pending: Promise<void> | undefined;

export function registerTerminalInputOwner(next: TerminalInputOwner): () => void {
  owner = next;
  return () => { if (owner === next) owner = undefined; };
}

/** Serialize modal readers and restore the chat even on timeout or prompt errors. */
export async function withTerminalInput<T>(read: () => Promise<T>): Promise<T> {
  const previous = pending;
  let release!: () => void;
  const turn = new Promise<void>(resolve => { release = resolve; });
  pending = turn;
  // The first modal must pause synchronously: more lines in the same input chunk
  // may otherwise be queued as chat before its answers belong to Inquirer.
  if (previous) await previous;
  const current = owner;
  try {
    current?.suspend();
    return await read();
  } finally {
    try { if (owner === current) current?.restore(); }
    finally { release(); if (pending === turn) pending = undefined; }
  }
}
