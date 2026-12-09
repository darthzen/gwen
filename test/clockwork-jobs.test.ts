import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Clockwork, type TurnUsage } from '../src/clockwork.js';

// 0.15.0: project jobs. A fake fetch answers from a per-test script keyed by
// "METHOD path" and records every call; no timers are relied on (beat() and
// flush() are called directly, and the heartbeat period is set to an hour).

type Answer = { status?: number; body?: unknown };
function fakeFetch(script: Record<string, Answer | Answer[]>) {
  const calls: Array<{ method: string; path: string; body: any }> = [];
  const impl = (async (url: string | URL, init?: RequestInit) => {
    const path = String(url).replace('http://cw/api/v1', '');
    const method = init?.method ?? 'GET';
    calls.push({ method, path, body: init?.body ? JSON.parse(String(init.body)) : undefined });
    const key = `${method} ${path}`;
    let a = script[key];
    if (Array.isArray(a)) a = a.length > 1 ? a.shift()! : a[0]!;
    if (!a) return new Response(JSON.stringify({ error: { code: 'unscripted', message: key } }), { status: 500 });
    return new Response(JSON.stringify(a.body ?? {}), { status: a.status ?? 200 });
  }) as typeof fetch;
  return { impl, calls };
}

const cfg = { url: 'http://cw', token: 't', project: 'AGENTS', heartbeatMs: 3_600_000 };
const turn = (over: Partial<TurnUsage> = {}): TurnUsage => ({
  conversationId: 'telegram:-100',
  adapter: 'telegram',
  model: 'qwen-local',
  endedAt: new Date('2026-12-07T18:00:00Z'),
  durationMs: 1000,
  rounds: 2,
  inputTokens: 100,
  cachedTokens: 40,
  outputTokens: 10,
  generationIds: [],
  ...over,
});
const started = {
  'GET /tickets/TDEV-1': { body: { id: 'T1', ref: 'TDEV-1', title: 'WP-09 review fixes', description: 'brief: x', acceptance_criteria: 'ac' } },
  'POST /tickets/TDEV-1/claim': { body: { run: { id: 'R1' } } },
};

function withDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), 'cwjobs-'));
  return fn(dir).finally(() => rmSync(dir, { recursive: true, force: true }));
}

test('startJob claims the ticket and returns its brief pointer', () =>
  withDir(async (dir) => {
    const f = fakeFetch(started);
    const cw = new Clockwork(cfg, dir, 'Gwen', f.impl);
    const r = await cw.startJob('telegram', 'telegram:-100', 'TDEV-1', 'qwen-local');
    assert.deepEqual(r, { ticket: 'TDEV-1', run: 'R1', title: 'WP-09 review fixes', description: 'brief: x', acceptance_criteria: 'ac' });
    assert.equal(cw.jobs().length, 1);
    assert.deepEqual(JSON.parse(readFileSync(join(dir, 'clockwork', 'jobs.json'), 'utf8'))[0].runId, 'R1');
    await cw.close();
  }));

test('a second job in the same conversation is refused; another conversation may start one', () =>
  withDir(async (dir) => {
    const f = fakeFetch({ ...started, 'GET /tickets/TDEV-2': { body: { id: 'T2', ref: 'TDEV-2' } }, 'POST /tickets/TDEV-2/claim': { body: { run: { id: 'R2' } } } });
    const cw = new Clockwork(cfg, dir, 'Gwen', f.impl);
    await cw.startJob('telegram', 'telegram:-100', 'TDEV-1', 'm');
    await assert.rejects(cw.startJob('telegram', 'telegram:-100', 'TDEV-2', 'm'), /TDEV-1 is still active/);
    await cw.startJob('telegram', 'telegram:42', 'TDEV-2', 'm');
    assert.equal(cw.jobs().length, 2);
    await cw.close();
  }));

test("usage in the job's conversation goes to the job run, not the chat ledger", () =>
  withDir(async (dir) => {
    const f = fakeFetch({ ...started, 'POST /runs/R1/usage': { body: {} } });
    const cw = new Clockwork(cfg, dir, 'Gwen', f.impl);
    await cw.startJob('telegram', 'telegram:-100', 'TDEV-1', 'm');
    cw.record(turn());
    cw.record(turn({ rounds: 1, inputTokens: 50, cachedTokens: 0, outputTokens: 5, cost: 0.01 }));
    await cw.flush();
    assert.equal(cw.entries().length, 0);
    const posts = f.calls.filter((c) => c.path === '/runs/R1/usage');
    const last = posts[posts.length - 1]!;
    assert.deepEqual(last.body.usage.tokens, { input: 110, output: 15, cache_read: 40 });
    assert.equal(last.body.usage.rounds, 3);
    assert.equal(last.body.usage.cost_reported_usd, 0.01);
    assert.equal(cw.jobs()[0]!.dirty, false);
    await cw.close();
  }));

test('usage in another conversation still goes to its chat ledger entry', () =>
  withDir(async (dir) => {
    const f = fakeFetch(started);
    const cw = new Clockwork(cfg, dir, 'Gwen', f.impl);
    await cw.startJob('telegram', 'telegram:-100', 'TDEV-1', 'm');
    cw.record(turn({ conversationId: 'telegram:42' }));
    assert.equal(cw.entries().length, 1);
    assert.equal(cw.entries()[0]!.conversationId, 'telegram:42');
    assert.equal(cw.jobs()[0]!.rounds, 0);
    await cw.close();
  }));

test('beat() heartbeats every live job with its usage', () =>
  withDir(async (dir) => {
    const f = fakeFetch({ ...started, 'POST /runs/R1/heartbeat': { body: { ok: true } } });
    const cw = new Clockwork(cfg, dir, 'Gwen', f.impl);
    await cw.startJob('telegram', 'telegram:-100', 'TDEV-1', 'm');
    await cw.beat();
    const hb = f.calls.filter((c) => c.path === '/runs/R1/heartbeat');
    assert.equal(hb.length, 1);
    assert.ok(hb[0]!.body.usage);
    await cw.close();
  }));

test('a 409 run_not_running on heartbeat marks the job abandoned and stops beating it', () =>
  withDir(async (dir) => {
    const f = fakeFetch({ ...started, 'POST /runs/R1/heartbeat': { status: 409, body: { error: { code: 'run_not_running', message: 'x' } } } });
    const cw = new Clockwork(cfg, dir, 'Gwen', f.impl);
    await cw.startJob('telegram', 'telegram:-100', 'TDEV-1', 'm');
    await cw.beat();
    assert.equal(cw.jobs()[0]!.abandoned, true);
    await cw.beat();
    assert.equal(f.calls.filter((c) => c.path === '/runs/R1/heartbeat').length, 1);
    await cw.close();
  }));

test('finishJob complete posts the summary with final usage and drops the job', () =>
  withDir(async (dir) => {
    const f = fakeFetch({ ...started, 'POST /runs/R1/complete': { body: { ticket: { status: 'in_review' } } } });
    const cw = new Clockwork(cfg, dir, 'Gwen', f.impl);
    await cw.startJob('telegram', 'telegram:-100', 'TDEV-1', 'm');
    cw.record(turn());
    const r = await cw.finishJob('telegram', 'telegram:-100', 'complete', 'head abc, 240 tests');
    assert.deepEqual(r, { ticket: 'TDEV-1', outcome: 'complete', status: 'in_review', abandoned: false });
    const c = f.calls.find((x) => x.path === '/runs/R1/complete')!;
    assert.equal(c.body.result_summary, 'head abc, 240 tests');
    assert.equal(c.body.usage.rounds, 2);
    assert.equal(cw.jobs().length, 0);
    assert.deepEqual(JSON.parse(readFileSync(join(dir, 'clockwork', 'jobs.json'), 'utf8')), []);
    await cw.close();
  }));

test('finishJob fail sends the summary as the error', () =>
  withDir(async (dir) => {
    const f = fakeFetch({ ...started, 'POST /runs/R1/fail': { body: { ticket: { status: 'open' } } } });
    const cw = new Clockwork(cfg, dir, 'Gwen', f.impl);
    await cw.startJob('telegram', 'telegram:-100', 'TDEV-1', 'm');
    const r = await cw.finishJob('telegram', 'telegram:-100', 'fail', 'brief contradicts test 4');
    assert.equal(r.status, 'open');
    assert.equal(f.calls.find((x) => x.path === '/runs/R1/fail')!.body.error, 'brief contradicts test 4');
    await cw.close();
  }));

test('finishJob on an abandoned run records the usage and reports it', () =>
  withDir(async (dir) => {
    const f = fakeFetch({
      ...started,
      'POST /runs/R1/complete': { status: 409, body: { error: { code: 'run_not_running', message: 'x' } } },
      'POST /runs/R1/usage': { body: {} },
    });
    const cw = new Clockwork(cfg, dir, 'Gwen', f.impl);
    await cw.startJob('telegram', 'telegram:-100', 'TDEV-1', 'm');
    const r = await cw.finishJob('telegram', 'telegram:-100', 'complete', 'done');
    assert.equal(r.abandoned, true);
    assert.equal(f.calls.filter((x) => x.path === '/runs/R1/usage').length, 1);
    assert.equal(cw.jobs().length, 0);
    await cw.close();
  }));

test('finishJob on another error keeps the job so it can be retried', () =>
  withDir(async (dir) => {
    const f = fakeFetch({ ...started, 'POST /runs/R1/complete': { status: 503, body: {} } });
    const cw = new Clockwork(cfg, dir, 'Gwen', f.impl);
    await cw.startJob('telegram', 'telegram:-100', 'TDEV-1', 'm');
    await assert.rejects(cw.finishJob('telegram', 'telegram:-100', 'complete', 'done'), /503/);
    assert.equal(cw.jobs().length, 1);
    await cw.close();
  }));

test('finishJob with no active job is refused', () =>
  withDir(async (dir) => {
    const cw = new Clockwork(cfg, dir, 'Gwen', fakeFetch({}).impl);
    await assert.rejects(cw.finishJob('telegram', 'telegram:-100', 'complete', 'x'), /no job is active/);
    await cw.close();
  }));

test('a restart reloads active jobs from jobs.json', () =>
  withDir(async (dir) => {
    const f = fakeFetch(started);
    const a = new Clockwork(cfg, dir, 'Gwen', f.impl);
    await a.startJob('telegram', 'telegram:-100', 'TDEV-1', 'm');
    await a.close();
    const b = new Clockwork(cfg, dir, 'Gwen', f.impl);
    assert.equal(b.jobFor('telegram', 'telegram:-100')?.runId, 'R1');
    await b.close();
  }));

test('a claim that Clockwork refuses leaves no job behind', () =>
  withDir(async (dir) => {
    const f = fakeFetch({
      'GET /tickets/TDEV-1': started['GET /tickets/TDEV-1'],
      'POST /tickets/TDEV-1/claim': { status: 409, body: { error: { code: 'not_claimable', message: 'in_review' } } },
    });
    const cw = new Clockwork(cfg, dir, 'Gwen', f.impl);
    await assert.rejects(cw.startJob('telegram', 'telegram:-100', 'TDEV-1', 'm'), /409 not_claimable/);
    assert.equal(cw.jobs().length, 0);
    await cw.close();
  }));

// 0.15.1: per-call attribution. recordCall is how a turn's model calls reach
// the job active at the moment each returns.
const call = { model: 'google/gemini-4-neon', durationMs: 500, inputTokens: 1000, cachedTokens: 600, outputTokens: 50, cost: 0.01, generationId: 'gen-1' };

test('recordCall with no active job takes nothing', () =>
  withDir(async (dir) => {
    const f = fakeFetch({});
    const cw = new Clockwork(cfg, dir, 'Gwen', f.impl);
    assert.equal(cw.recordCall('telegram', 'telegram:-100', 'openrouter/auto-code', call), false);
    assert.equal(f.calls.length, 0);
    await cw.close();
  }));

test('recordCall adds one call to the active job, keeping the requested model', () =>
  withDir(async (dir) => {
    const f = fakeFetch({ ...started, 'POST /runs/R1/usage': { body: {} }, 'POST /runs/R1/complete': { body: {} } });
    const cw = new Clockwork(cfg, dir, 'Gwen', f.impl);
    await cw.startJob('telegram', 'telegram:-100', 'TDEV-1', 'openrouter/auto-code');
    assert.equal(cw.recordCall('telegram', 'telegram:-100', 'openrouter/auto-code', call), true);
    assert.equal(cw.recordCall('telegram', 'telegram:-100', 'openrouter/auto-code', { ...call, model: 'openai/gpt-6-mini', generationId: 'gen-2', cost: 0.02 }), true);
    assert.equal(cw.recordCall('telegram', 'telegram:-200', 'openrouter/auto-code', call), false, 'another conversation has no job');
    await cw.finishJob('telegram', 'telegram:-100', 'complete', 'done');
    const done = f.calls.find((c) => c.method === 'POST' && c.path === '/runs/R1/complete')!;
    assert.equal(done.body.usage.rounds, 2);
    assert.equal(done.body.usage.model_requested, 'openrouter/auto-code');
    assert.deepEqual(done.body.usage.generation_ids, ['gen-1', 'gen-2']);
    assert.equal(done.body.usage.cost_reported_usd, 0.03);
    assert.deepEqual(done.body.usage.tokens, { input: 800, output: 100, cache_read: 1200 });
    await cw.close();
  }));

test('fractional call durations post an integer latency_ms (Clockwork 422s otherwise)', () =>
  withDir(async (dir) => {
    const f = fakeFetch({ ...started, 'POST /runs/R1/usage': { body: {} }, 'POST /runs/R1/heartbeat': { body: {} }, 'POST /runs/R1/complete': { body: {} } });
    const cw = new Clockwork(cfg, dir, 'Gwen', f.impl);
    await cw.startJob('telegram', 'telegram:-100', 'TDEV-1', 'openrouter/auto-code');
    cw.recordCall('telegram', 'telegram:-100', 'openrouter/auto-code', { ...call, durationMs: 1234.567 });
    cw.recordCall('telegram', 'telegram:-100', 'openrouter/auto-code', { ...call, durationMs: 0.4, generationId: 'gen-2' });
    await cw.beat();
    await cw.finishJob('telegram', 'telegram:-100', 'complete', 'done');
    for (const c of f.calls.filter((x) => x.method === 'POST' && x.body?.usage)) {
      assert.ok(Number.isInteger(c.body.usage.latency_ms), `${c.path}: latency_ms ${c.body.usage.latency_ms} is an integer`);
    }
    await cw.close();
  }));
