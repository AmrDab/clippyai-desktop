/**
 * Which task owns the agent loop (Reports v2 review fix, #58). A task that
 * was forcibly released after a hang (onTaskHung) may still have an await that
 * resolves later; by then a NEW task may be running, and cancelRequested was
 * reset for that new task. So cancellation is per task: every task holds its
 * own token, a release cancels it for good, and a finishing task only tears
 * down shared state if it still owns the slot.
 */

export interface TaskToken { released: boolean }

/** Thrown at a checkpoint when the task was released: unwinds the loop without speaking or acting. */
export class TaskSuperseded extends Error {
  constructor() { super('task superseded'); this.name = 'TaskSuperseded'; }
}

export function assertLive(token: TaskToken): void {
  if (token.released) throw new TaskSuperseded();
}

export class TaskSlot {
  runningTaskId: string | null = null;
  private token: TaskToken | null = null;
  private stopWatch: (() => void) | null = null;

  /** A new task takes the slot; whatever held it before is cancelled for good. */
  begin(taskId: string, startWatch: () => () => void): TaskToken {
    if (this.token) this.token.released = true;
    this.stopWatch?.();
    this.token = { released: false };
    this.runningTaskId = taskId;
    this.stopWatch = startWatch();
    return this.token;
  }

  isCurrent(taskId: string): boolean { return this.runningTaskId === taskId; }

  /** Forced release of a hung task. False when it no longer owns the slot. */
  release(taskId: string): boolean {
    if (!this.isCurrent(taskId)) return false;
    if (this.token) this.token.released = true;
    this.clear();
    return true;
  }

  /** A task is ending. True (and the slot is cleared) only if it still owns the slot; false = leave shared state alone. */
  finish(taskId: string): boolean {
    if (!this.isCurrent(taskId)) return false;
    this.clear();
    return true;
  }

  private clear(): void {
    this.stopWatch?.();
    this.stopWatch = null;
    this.runningTaskId = null;
    this.token = null;
  }
}
