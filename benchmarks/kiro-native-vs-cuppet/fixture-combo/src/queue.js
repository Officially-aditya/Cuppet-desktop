/**
 * A promise-based task queue with a concurrency limit, priorities, retries with backoff, cancellation and
 * pausing. This doc comment is the complete specification.
 *
 * createQueue(options?) returns a queue. Options:
 *   - concurrency: integer ≥ 1, default 1. How many tasks may hold a slot at the same time.
 *   - retries: integer ≥ 0, default 0. How many times a failed task is retried.
 *   - backoff: (retry) => milliseconds, default retry => 100 * 2 ** (retry - 1). `retry` is 1 before the
 *     first retry, 2 before the second, and so on.
 *   - sleep: (ms) => Promise, default a setTimeout-based delay. The queue waits for backoff only by calling
 *     and awaiting sleep(backoff(retry)).
 * createQueue throws a RangeError when concurrency or retries is not an allowed value.
 *
 * queue.add(fn, { priority = 0, retries, signal } = {}) adds a task and returns a promise for its result.
 *   - Throws a TypeError synchronously when fn is not a function.
 *   - `retries` overrides the queue's retries for this task.
 *   - If `signal` (an AbortSignal) is already aborted, add returns a promise rejected with signal.reason,
 *     fn is never called, and nothing is queued.
 *
 * Starting tasks. Whenever the queue is not paused, has waiting tasks and fewer than `concurrency` tasks
 * hold a slot, it starts the waiting task with the highest priority (first added among equal priorities).
 * This happens synchronously inside add() and resume(), so when add() returns, fn has already been called
 * if a slot was free. A task holds its slot from the moment it starts until it finishes (see below), including
 * while it waits for backoff between attempts.
 *
 * Attempts. An attempt calls fn({ attempt, signal }), where attempt is 1 for the first call, 2 for the
 * second, and so on, and signal is the task's signal (undefined if none). fn may return a value or a
 * promise, or throw. An attempt fails if fn throws or its promise rejects. After a failed attempt, if fewer
 * than `retries` retries have been made, the queue awaits sleep(backoff(retry)) and then makes the next
 * attempt. The add() promise resolves with the value of the first successful attempt, or rejects with the
 * error of the last attempt when every attempt failed.
 *
 * Cancellation. When the task's signal aborts:
 *   - if the task is still waiting, it is removed from the queue and its promise rejects with signal.reason;
 *   - if the task is running, its promise rejects with signal.reason right away, without waiting for the
 *     current attempt. No further attempts are made, and the result of the current attempt is ignored. The
 *     task keeps its slot until the attempt or backoff sleep that was in progress at that moment finishes.
 *   - if the task already finished, nothing happens.
 *
 * Finishing. A task finishes, and releases its slot, when an attempt succeeds, when its last attempt fails,
 * or (after an abort) when the attempt or sleep in progress finishes. Then the queue starts waiting tasks
 * as described above.
 *
 * Other members:
 *   - queue.size: number of waiting (not started) tasks.
 *   - queue.running: number of tasks holding a slot.
 *   - queue.pause(): no new tasks start until resume(); running tasks continue.
 *   - queue.resume(): starts waiting tasks immediately, up to the concurrency limit.
 *   - queue.clear(): removes every waiting task; each of their promises rejects with a new
 *     QueueClearedError. Running tasks are not affected.
 *   - queue.onIdle(): returns a promise that resolves (with undefined) once there are no waiting tasks and
 *     no tasks holding a slot. If that is already true it resolves right away. A paused queue with waiting
 *     tasks is not idle.
 *
 * Apart from calling sleep(), the queue never uses timers, setImmediate or other macrotasks: every
 * asynchronous step it takes (starting the next task after a slot frees, resolving onIdle, and so on)
 * happens on promise callbacks or microtasks.
 *
 * The queue never causes an unhandled promise rejection itself: the only promises it rejects are the ones
 * returned by add().
 */
export function createQueue(options = {}) {
  throw new Error('not implemented');
}

/** Rejection reason for tasks removed by queue.clear(). */
export class QueueClearedError extends Error {
  constructor(message = 'queue cleared') {
    super(message);
    this.name = 'QueueClearedError';
  }
}
