/**
 * Reference solution. See the fixture's doc comment for the specification.
 */
const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function createQueue({ concurrency = 1, retries = 0, backoff = (retry) => 100 * 2 ** (retry - 1), sleep = defaultSleep } = {}) {
  if (!Number.isInteger(concurrency) || concurrency < 1) throw new RangeError('concurrency must be an integer >= 1');
  if (!Number.isInteger(retries) || retries < 0) throw new RangeError('retries must be an integer >= 0');
  let waiting = [];
  let running = 0;
  let paused = false;
  let idleWaiters = [];

  function checkIdle() {
    if (waiting.length || running) return;
    const resolvers = idleWaiters;
    idleWaiters = [];
    for (const resolve of resolvers) resolve();
  }

  function pump() {
    while (!paused && running < concurrency && waiting.length) {
      let best = 0;
      for (let index = 1; index < waiting.length; index += 1) if (waiting[index].priority > waiting[best].priority) best = index;
      const [task] = waiting.splice(best, 1);
      start(task);
    }
    checkIdle();
  }

  function start(task) {
    running += 1;
    task.state = 'running';
    (async () => {
      for (let attempt = 1; ; attempt += 1) {
        let value;
        let failed = false;
        let error;
        try { value = await task.fn({ attempt, signal: task.signal }); } catch (caught) { failed = true; error = caught; }
        if (task.settled) break;
        if (!failed) { task.settle(true, value); break; }
        if (attempt > task.retries) { task.settle(false, error); break; }
        try { await sleep(backoff(attempt)); } catch {}
        if (task.settled) break;
      }
    })().finally(() => {
      task.state = 'done';
      task.signal?.removeEventListener('abort', task.onAbort);
      running -= 1;
      pump();
    });
  }

  return {
    add(fn, { priority = 0, retries: taskRetries = retries, signal } = {}) {
      if (typeof fn !== 'function') throw new TypeError('fn must be a function');
      if (signal?.aborted) return Promise.reject(signal.reason);
      return new Promise((resolve, reject) => {
        const task = { fn, priority, retries: taskRetries, signal, state: 'waiting', settled: false };
        task.settle = (ok, value) => {
          if (task.settled) return;
          task.settled = true;
          (ok ? resolve : reject)(value);
        };
        task.onAbort = () => {
          if (task.state === 'waiting') {
            waiting = waiting.filter((other) => other !== task);
            task.state = 'done';
            task.settle(false, signal.reason);
            checkIdle();
          } else if (task.state === 'running') {
            task.settle(false, signal.reason);
          }
        };
        signal?.addEventListener('abort', task.onAbort, { once: true });
        waiting.push(task);
        pump();
      });
    },
    get size() { return waiting.length; },
    get running() { return running; },
    pause() { paused = true; },
    resume() { paused = false; pump(); },
    clear() {
      const removed = waiting;
      waiting = [];
      for (const task of removed) {
        task.state = 'done';
        task.signal?.removeEventListener('abort', task.onAbort);
        task.settle(false, new QueueClearedError());
      }
      checkIdle();
    },
    onIdle() {
      if (!waiting.length && !running) return Promise.resolve();
      return new Promise((resolve) => idleWaiters.push(resolve));
    },
  };
}

/** Rejection reason for tasks removed by queue.clear(). */
export class QueueClearedError extends Error {
  constructor(message = 'queue cleared') {
    super(message);
    this.name = 'QueueClearedError';
  }
}
