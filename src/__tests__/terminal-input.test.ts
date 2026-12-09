import { describe, expect, it, vi } from 'vitest';
import { registerTerminalInputOwner, withTerminalInput } from '../services/terminal-input';
const deferred = () => {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
};
describe('Modal terminal input ownership', () => {
  it('restores chat after normal completion and errors', async () => {
    const suspend = vi.fn(), restore = vi.fn(), unregister = registerTerminalInputOwner({ suspend, restore });
    try {
      expect(await withTerminalInput(async () => 'accepted')).toBe('accepted');
      await expect(withTerminalInput(async () => { throw new Error('prompt cancelled'); })).rejects.toThrow('prompt cancelled');
      expect(suspend).toHaveBeenCalledTimes(2); expect(restore).toHaveBeenCalledTimes(2);
    } finally { unregister(); }
  });
  it('serializes dialogs rather than letting multiple readers consume the same keystrokes', async () => {
    const first = deferred(), events: string[] = [];
    const unregister = registerTerminalInputOwner({ suspend: () => events.push('suspend'), restore: () => events.push('restore') });
    try {
      const a = withTerminalInput(async () => { events.push('first'); await first.promise; });
      expect(events).toEqual(['suspend', 'first']); // No microtask-sized gap for modal answers to leak.
      const b = withTerminalInput(async () => { events.push('second'); });
      await Promise.resolve(); expect(events).toEqual(['suspend', 'first']);
      first.resolve(); await Promise.all([a, b]);
      expect(events).toEqual(['suspend', 'first', 'restore', 'suspend', 'second', 'restore']);
    } finally { unregister(); }
  });
  it('does not reopen stdin when the owning interactive session has closed', async () => {
    const paused = deferred(), restore = vi.fn();
    const unregister = registerTerminalInputOwner({ suspend: vi.fn(), restore });
    const dialog = withTerminalInput(async () => paused.promise);
    await Promise.resolve(); unregister(); paused.resolve(); await dialog;
    expect(restore).not.toHaveBeenCalled();
    expect(await withTerminalInput(async () => 'noninteractive')).toBe('noninteractive');
  });
});
