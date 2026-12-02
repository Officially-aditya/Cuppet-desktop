import assert from 'node:assert/strict';
import test from 'node:test';
import { normalizeKiroPlanUsage } from '../src/runtime/plan-usage-normalizers.mjs';
import { readProviderPlanUsage } from '../src/runtime/provider-plan-usage.mjs';
import { ProviderSessionStore } from '../src/runtime/providers/session-store.mjs';

const method = '_kiro/account/getUsage';
const credits = { resourceType: 'CREDIT', displayName: 'Credits', used: 12.5, limit: 50, percentage: 25, hasLimit: true };
const usage = {
  planName: 'KIRO FREE',
  billingCycleReset: '2030-02-01',
  usageBreakdowns: [credits],
  bonusCredits: [{ name: 'Welcome credits', used: 1, total: 5, daysUntilExpiry: 1 }],
  addOnCredits: [{ name: 'Purchased credits', used: 2, total: 10 }],
};

function fixture({ extensions = [method], cliArgs, legacyAvailable = true, lateCommands = false, accountError, legacyReply, cleanupError } = {}) {
  const launches = [];
  const calls = [];
  const closed = [];
  const cleaned = [];
  const sessionStore = new ProviderSessionStore();
  const options = {
    configuration: { cliCommand: 'kiro-fixture', cliArgs, cliEnv: { FIXTURE_TOKEN: 'synthetic-private-key' } },
    sessionStore,
    createKiroClient(launch) {
      const connection = launches.length;
      const legacy = extensions === null || launch.args.includes('--agent-engine=v2');
      launches.push(launch);
      let notify;
      const sessionId = 'usage-session';
      const advertiseCommands = (id, names) => notify({ method: '_kiro.dev/commands/available', params: {
        sessionId: id, commands: names.map(name => ({ name })),
      } });
      return {
        async ready() {},
        setNotificationHandler(handler) { notify = handler; },
        async request(name, params, timeout) {
          calls.push({ connection, name, params, timeout });
          if (name === 'initialize') return legacy
            ? { protocolVersion: 1 }
            : { protocolVersion: 1, agentCapabilities: { _meta: { kiro: { extensionMethods: extensions } } } };
          if (legacy && name === 'session/new') {
            advertiseCommands('another-session', ['/usage']);
            const advertise = () => advertiseCommands(sessionId, legacyAvailable ? ['/usage'] : ['/help']);
            if (lateCommands) setImmediate(advertise);
            else advertise();
            return { sessionId };
          }
          if (legacy && name === '_kiro.dev/commands/execute') return legacyReply ?? { success: true, data: usage };
          if (!legacy && name === method) {
            if (accountError) throw accountError;
            return usage;
          }
          throw new Error('Unexpected request ' + name);
        },
        async close() { closed.push(connection); },
      };
    },
    async cleanupKiroSessions({ records }) {
      assert.ok(closed.includes(launches.length - 1), 'Close the client before cleanup');
      assert.equal(records.length, 1);
      cleaned.push(records[0].sessionId);
      if (cleanupError) throw cleanupError;
    },
  };
  return { calls, closed, cleaned, launches, sessionStore, read: () => readProviderPlanUsage('kiro', options) };
}

test('Kiro plan usage launches V3 and reads its account extension without starting a session', async () => {
  const f = fixture();
  const report = await f.read();
  assert.equal(report.status, 'available');
  assert.equal(report.planType, 'KIRO FREE');
  assert.deepEqual(f.launches.map(launch => launch.args), [['acp', '--agent-engine=v3']]);
  assert.deepEqual(f.calls.map(call => call.name), ['initialize', method]);
  assert.deepEqual(f.calls[1].params, {});
  assert.ok(f.calls.every(call => call.timeout > 0 && call.timeout <= 15_000));
  assert.deepEqual(f.closed, [0]);
  assert.deepEqual(f.cleaned, []);
  assert.equal(f.launches[0].env.FIXTURE_TOKEN, 'synthetic-private-key');
});

test('Kiro falls back to the advertised V2 /usage command when V3 lacks account usage', async () => {
  for (const lateCommands of [false, true]) {
    const cliArgs = lateCommands ? ['acp', '--agent-engine', 'v3', '--auth-method=cli'] : undefined;
    const f = fixture({ extensions: ['_kiro/session/delete'], cliArgs, lateCommands });
    const report = await f.read();
    assert.equal(report.status, 'available');
    assert.deepEqual(f.launches.map(launch => launch.args), [
      cliArgs ?? ['acp', '--agent-engine=v3'],
      ['acp', '--agent-engine=v2'],
    ]);
    assert.deepEqual(f.calls.map(call => call.name), ['initialize', 'initialize', 'session/new', '_kiro.dev/commands/execute']);
    assert.deepEqual(f.calls[2].params.mcpServers, []);
    assert.deepEqual(f.calls[3].params, { sessionId: 'usage-session', command: { command: 'usage', args: {} } });
    assert.deepEqual(f.closed, [0, 1]);
    assert.deepEqual(f.cleaned, ['usage-session']);
    assert.deepEqual(f.sessionStore.snapshot(), []);
  }
});

test('Kiro supports an already selected V2 harness and ignores /usage advertised for another session', async () => {
  const f = fixture({ cliArgs: ['acp', '--agent-engine=v2'], legacyAvailable: false });
  const report = await f.read();
  assert.equal(report.status, 'unavailable');
  assert.deepEqual(f.calls.map(call => call.name), ['initialize', 'session/new']);
  assert.deepEqual(f.closed, [0]);
  assert.deepEqual(f.cleaned, ['usage-session']);
});

test('Kiro handles stale method advertisement, signed-out accounts, and failed cleanup', async () => {
  const missingMethod = fixture({ accountError: Object.assign(new Error('Method not found'), { rpcCode: -32601 }) });
  assert.equal((await missingMethod.read()).status, 'available');
  assert.deepEqual(missingMethod.closed, [0, 1]);

  const signedOut = fixture({ accountError: Object.assign(new Error('Not logged in'), { rpcCode: -32000 }) });
  assert.equal((await signedOut.read()).status, 'signed-out');
  assert.deepEqual(signedOut.closed, [0]);

  const failed = fixture({
    extensions: null,
    legacyReply: { success: false, message: 'Kiro service rejected synthetic-private-key' },
    cleanupError: new Error('Cleanup interrupted'),
  });
  const report = await failed.read();
  assert.equal(report.status, 'error');
  assert.doesNotMatch(report.message, /synthetic-private-key/);
  assert.deepEqual(failed.closed, [0]);
  assert.deepEqual(failed.sessionStore.pending(null).map(record => record.sessionId), ['usage-session']);
});

test('Kiro preserves fractional balances and a date-only reset without supplying a clock time', () => {
  const [plan, bonus, addOn] = normalizeKiroPlanUsage(usage).limits;
  assert.deepEqual(plan.windows, [{
    id: 'billing-cycle', label: 'Billing cycle', usedPercent: 25, remainingPercent: 75,
    resetsAt: null, resetDate: '2030-02-01', windowDurationMins: null,
  }]);
  assert.equal(plan.credits.balance, (37.5).toLocaleString());
  assert.equal(bonus.credits.balance, '4');
  assert.match(bonus.detail, /Expires in 1 day$/);
  assert.equal(addOn.credits.balance, '8');
});

test('Kiro handles exhausted, zero, and unbounded credit limits and invalid provider data', () => {
  const limited = (entry, billingCycleReset) => normalizeKiroPlanUsage({ usageBreakdowns: [entry], billingCycleReset }).limits[0];
  const over = limited({ ...credits, used: 53 }, '2030-02-01T07:05:00Z');
  assert.equal(over.windows[0].usedPercent, 100);
  assert.equal(over.windows[0].resetsAt, Date.parse('2030-02-01T07:05:00Z'));
  assert.equal(over.credits.balance, '0');
  for (const entry of [{ ...credits, limit: 0 }, { ...credits, hasLimit: false }]) {
    assert.deepEqual(limited(entry, 'invalid date').windows, []);
  }
  const badReset = limited(credits, '2030-02-30').windows[0];
  assert.equal(badReset.resetsAt, null);
  assert.equal(badReset.resetDate, undefined);
  assert.equal(normalizeKiroPlanUsage({ usageBreakdowns: [{ resourceType: 'CREDIT', limit: -1 }] }).status, 'unavailable');
});
