// Hidden acceptance tests for the queue task. Every case follows the doc comment in src/queue.js.
import assert from 'node:assert/strict';
import test from 'node:test';
import { load } from './load.mjs';

const { createQueue, QueueClearedError } = await load('src/queue.js');
const T = { timeout: 3000 };

function deferred() {
  let resolve; let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}
const tick = () => new Promise((resolve) => setImmediate(resolve));
async function ticks(count = 5) { for (let index = 0; index < count; index += 1) await tick(); }

/** sleep() replacement whose delays the test controls. */
function manualSleep() {
  const calls = [];
  const sleep = (ms) => { const gate = deferred(); calls.push({ ms, gate }); return gate.promise; };
  return { sleep, calls };
}
const instantSleep = () => { const calls = []; return { calls, sleep: (ms) => { calls.push(ms); return Promise.resolve(); } }; };

/** Task that records its start and finishes only when the test says so. */
function controlled(log, name) {
  const gate = deferred();
  const fn = (context) => { log.push(name); fn.context = context; return gate.promise; };
  fn.gate = gate;
  return fn;
}

test('validates options and fn', T, () => {
  for (const concurrency of [0, -1, 1.5, '2', Number.NaN]) assert.throws(() => createQueue({ concurrency }), RangeError, String(concurrency));
  for (const retries of [-1, 0.5, '1']) assert.throws(() => createQueue({ retries }), RangeError, String(retries));
  assert.doesNotThrow(() => createQueue());
  assert.doesNotThrow(() => createQueue({ concurrency: 3, retries: 0 }));
  const queue = createQueue();
  for (const bad of [undefined, 123, 'fn', {}]) assert.throws(() => queue.add(bad), TypeError);
});

test('add starts synchronously when a slot is free and resolves with the result', T, async () => {
  const queue = createQueue({ concurrency: 2 });
  const log = [];
  const a = controlled(log, 'a');
  const b = controlled(log, 'b');
  const c = controlled(log, 'c');
  const pa = queue.add(a);
  assert.deepEqual(log, ['a']);
  const pb = queue.add(b);
  const pc = queue.add(c);
  assert.deepEqual(log, ['a', 'b']);
  assert.equal(queue.running, 2);
  assert.equal(queue.size, 1);
  b.gate.resolve('B');
  assert.equal(await pb, 'B');
  await ticks();
  assert.deepEqual(log, ['a', 'b', 'c']);
  assert.equal(queue.running, 2);
  assert.equal(queue.size, 0);
  a.gate.resolve('A');
  c.gate.resolve('C');
  assert.deepEqual(await Promise.all([pa, pc]), ['A', 'C']);
  await ticks();
  assert.equal(queue.running, 0);
});

test('plain return values and sync throws', T, async () => {
  const queue = createQueue();
  assert.equal(await queue.add(() => 42), 42);
  const boom = new Error('boom');
  await assert.rejects(queue.add(() => { throw boom; }), (error) => error === boom);
  assert.equal(await queue.add(async () => 'later'), 'later');
});

test('fn receives attempt and signal', T, async () => {
  const queue = createQueue();
  const controller = new AbortController();
  let seen;
  await queue.add((context) => { seen = context; }, { signal: controller.signal });
  assert.equal(seen.attempt, 1);
  assert.equal(seen.signal, controller.signal);
  await queue.add((context) => { seen = context; });
  assert.equal(seen.signal, undefined);
});

test('highest priority first, FIFO among equals', T, async () => {
  const queue = createQueue({ concurrency: 1 });
  const order = [];
  queue.pause();
  const tasks = [['a', 0], ['b', 5], ['c', 5], ['d', 1], ['e', -1], ['f', 5]].map(([name, priority]) => queue.add(() => { order.push(name); }, { priority }));
  assert.deepEqual(order, []);
  assert.equal(queue.size, 6);
  queue.resume();
  assert.equal(order[0], 'b');
  await Promise.all(tasks);
  assert.deepEqual(order, ['b', 'c', 'f', 'd', 'a', 'e']);
});

test('a task added while others wait competes by priority', T, async () => {
  const queue = createQueue({ concurrency: 1 });
  const log = [];
  const first = controlled(log, 'first');
  const p1 = queue.add(first);
  const p2 = queue.add(() => { log.push('low'); }, { priority: 1 });
  const p3 = queue.add(() => { log.push('high'); }, { priority: 2 });
  first.gate.resolve();
  await Promise.all([p1, p2, p3]);
  assert.deepEqual(log, ['first', 'high', 'low']);
});

test('retries with default backoff, then resolves', T, async () => {
  const { sleep, calls } = instantSleep();
  const queue = createQueue({ retries: 3, sleep });
  const attempts = [];
  const value = await queue.add(({ attempt }) => {
    attempts.push(attempt);
    if (attempt < 3) throw new Error(`fail ${attempt}`);
    return 'ok';
  });
  assert.equal(value, 'ok');
  assert.deepEqual(attempts, [1, 2, 3]);
  assert.deepEqual(calls, [100, 200]);
});

test('rejects with the last error after the last retry', T, async () => {
  const { sleep, calls } = instantSleep();
  const queue = createQueue({ retries: 2, sleep, backoff: (retry) => retry * 7 });
  let count = 0;
  await assert.rejects(queue.add(async ({ attempt }) => { count += 1; throw new Error(`fail ${attempt}`); }), { message: 'fail 3' });
  assert.equal(count, 3);
  assert.deepEqual(calls, [7, 14]);
});

test('per-task retries override the queue default', T, async () => {
  const { sleep } = instantSleep();
  const queue = createQueue({ retries: 5, sleep });
  let count = 0;
  await assert.rejects(queue.add(() => { count += 1; throw new Error('x'); }, { retries: 0 }));
  assert.equal(count, 1);
  const noRetry = createQueue({ sleep });
  let calls = 0;
  await assert.rejects(noRetry.add(() => { calls += 1; throw new Error('y'); }));
  assert.equal(calls, 1);
  calls = 0;
  await assert.rejects(noRetry.add(() => { calls += 1; throw new Error('z'); }, { retries: 2 }));
  assert.equal(calls, 3);
});

test('a task keeps its slot during backoff', T, async () => {
  const { sleep, calls } = manualSleep();
  const queue = createQueue({ concurrency: 1, retries: 1, sleep });
  const log = [];
  let attempts = 0;
  const flaky = queue.add(() => { attempts += 1; if (attempts === 1) throw new Error('first'); return 'second'; });
  const next = queue.add(() => { log.push('next'); });
  await ticks();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].ms, 100);
  assert.deepEqual(log, []);
  assert.equal(queue.running, 1);
  assert.equal(queue.size, 1);
  calls[0].gate.resolve();
  assert.equal(await flaky, 'second');
  await next;
  assert.deepEqual(log, ['next']);
});

test('the queue waits only through sleep()', T, async () => {
  const { sleep, calls } = manualSleep();
  const queue = createQueue({ retries: 1, sleep, backoff: () => 60_000 });
  let attempts = 0;
  const result = queue.add(() => { attempts += 1; if (attempts === 1) throw new Error('x'); return 'done'; });
  await ticks();
  assert.equal(calls.length, 1);
  calls[0].gate.resolve();
  assert.equal(await result, 'done');
});

test('aborting a waiting task removes it', T, async () => {
  const queue = createQueue({ concurrency: 1 });
  const log = [];
  const blocker = controlled(log, 'blocker');
  const pBlocker = queue.add(blocker);
  const controller = new AbortController();
  const reason = { why: 'user' };
  let called = false;
  const waitingTask = queue.add(() => { called = true; }, { signal: controller.signal });
  assert.equal(queue.size, 1);
  controller.abort(reason);
  await assert.rejects(waitingTask, (error) => error === reason);
  assert.equal(queue.size, 0);
  blocker.gate.resolve();
  await pBlocker;
  await ticks();
  assert.equal(called, false);
  assert.equal(queue.running, 0);
});

test('an already-aborted signal rejects without queueing', T, async () => {
  const queue = createQueue();
  const controller = new AbortController();
  const reason = new Error('gone');
  controller.abort(reason);
  let called = false;
  let promise;
  assert.doesNotThrow(() => { promise = queue.add(() => { called = true; }, { signal: controller.signal }); });
  assert.equal(queue.size, 0);
  assert.equal(queue.running, 0);
  await assert.rejects(promise, (error) => error === reason);
  assert.equal(called, false);
});

test('aborting a running task rejects at once but keeps the slot until the attempt ends', T, async () => {
  const queue = createQueue({ concurrency: 1, retries: 3, sleep: () => Promise.resolve() });
  const log = [];
  const controller = new AbortController();
  const running = controlled(log, 'running');
  const pRunning = queue.add(running, { signal: controller.signal });
  const pNext = queue.add(() => { log.push('next'); });
  const reason = new Error('stop');
  controller.abort(reason);
  await assert.rejects(pRunning, (error) => error === reason);
  await ticks();
  assert.equal(queue.running, 1);
  assert.deepEqual(log, ['running']);
  running.gate.reject(new Error('attempt failed after abort'));
  await pNext;
  assert.deepEqual(log, ['running', 'next']);
  await ticks();
  assert.equal(queue.running, 0);
});

test('aborting during backoff stops further attempts', T, async () => {
  const { sleep, calls } = manualSleep();
  const queue = createQueue({ retries: 5, sleep });
  const controller = new AbortController();
  let attempts = 0;
  const promise = queue.add(() => { attempts += 1; throw new Error('nope'); }, { signal: controller.signal });
  await ticks();
  assert.equal(calls.length, 1);
  controller.abort('cancelled');
  await assert.rejects(promise, (error) => error === 'cancelled');
  assert.equal(queue.running, 1);
  calls[0].gate.resolve();
  await ticks();
  assert.equal(attempts, 1);
  assert.equal(calls.length, 1);
  assert.equal(queue.running, 0);
});

test('a running task that is aborted ignores a later success', T, async () => {
  const queue = createQueue();
  const log = [];
  const controller = new AbortController();
  const task = controlled(log, 'task');
  const promise = queue.add(task, { signal: controller.signal });
  controller.abort('late');
  task.gate.resolve('value');
  await assert.rejects(promise, (error) => error === 'late');
});

test('aborting after a task finished does nothing', T, async () => {
  const queue = createQueue();
  const controller = new AbortController();
  assert.equal(await queue.add(() => 'v', { signal: controller.signal }), 'v');
  controller.abort();
  await ticks();
  assert.equal(queue.running, 0);
  assert.equal(await queue.add(() => 'w'), 'w');
});

test('pause and resume', T, async () => {
  const queue = createQueue({ concurrency: 2 });
  const log = [];
  const a = controlled(log, 'a');
  queue.add(a);
  queue.pause();
  const pb = queue.add(() => { log.push('b'); });
  const pc = queue.add(() => { log.push('c'); });
  a.gate.resolve();
  await ticks();
  assert.deepEqual(log, ['a']);
  assert.equal(queue.size, 2);
  queue.resume();
  assert.deepEqual(log, ['a', 'b', 'c']);
  await Promise.all([pb, pc]);
});

test('clear rejects waiting tasks with QueueClearedError and leaves running ones', T, async () => {
  const queue = createQueue({ concurrency: 1 });
  const log = [];
  const a = controlled(log, 'a');
  const pa = queue.add(a);
  const pb = queue.add(() => { log.push('b'); });
  const pc = queue.add(() => { log.push('c'); });
  queue.clear();
  assert.equal(queue.size, 0);
  assert.equal(queue.running, 1);
  await assert.rejects(pb, QueueClearedError);
  await assert.rejects(pc, (error) => error instanceof QueueClearedError && error.name === 'QueueClearedError');
  a.gate.resolve('A');
  assert.equal(await pa, 'A');
  await ticks();
  assert.deepEqual(log, ['a']);
});

test('onIdle', T, async () => {
  const queue = createQueue({ concurrency: 1 });
  let idle = false;
  await queue.onIdle();
  const log = [];
  const a = controlled(log, 'a');
  const pa = queue.add(a);
  const pb = queue.add(() => 'b');
  let seen = 'unset';
  queue.onIdle().then((value) => { seen = value; idle = true; });
  await ticks();
  assert.equal(idle, false);
  a.gate.resolve();
  await Promise.all([pa, pb]);
  await ticks();
  assert.equal(idle, true);
  assert.equal(seen, undefined);

  const paused = createQueue();
  paused.pause();
  const pending = paused.add(() => 1);
  let pausedIdle = false;
  paused.onIdle().then(() => { pausedIdle = true; });
  await ticks();
  assert.equal(pausedIdle, false);
  paused.resume();
  await pending;
  await ticks();
  assert.equal(pausedIdle, true);
});

test('onIdle resolves after clear and after aborting the last waiting task', T, async () => {
  const queue = createQueue();
  queue.pause();
  const cleared = queue.add(() => 1);
  cleared.catch(() => {});
  let idle = false;
  queue.onIdle().then(() => { idle = true; });
  queue.clear();
  await ticks();
  assert.equal(idle, true);

  const other = createQueue();
  other.pause();
  const controller = new AbortController();
  const aborted = other.add(() => 1, { signal: controller.signal });
  aborted.catch(() => {});
  let otherIdle = false;
  other.onIdle().then(() => { otherIdle = true; });
  controller.abort();
  await ticks();
  assert.equal(otherIdle, true);
});

test('never causes unhandled rejections of its own', T, async () => {
  const unhandled = [];
  const onUnhandled = (reason) => unhandled.push(reason);
  process.on('unhandledRejection', onUnhandled);
  try {
    const queue = createQueue({ concurrency: 2, retries: 1, sleep: () => Promise.resolve() });
    const results = [];
    const record = (promise) => { results.push(promise.then(() => 'ok', () => 'rejected')); };
    record(queue.add(() => { throw new Error('a'); }));
    record(queue.add(async () => { throw new Error('b'); }));
    const controller = new AbortController();
    const gate = deferred();
    const abortQueue = createQueue();
    record(abortQueue.add(() => gate.promise, { signal: controller.signal }));
    controller.abort();
    gate.reject(new Error('after abort'));
    const clearedQueue = createQueue();
    clearedQueue.pause();
    record(clearedQueue.add(() => 1));
    clearedQueue.clear();
    assert.deepEqual(await Promise.all(results), ['rejected', 'rejected', 'rejected', 'rejected']);
    await ticks(10);
    assert.deepEqual(unhandled, []);
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }
});
