import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { callModel, type HooksManager } from '@openrouter/agent';
import { loadConfig } from '../src/config.js';
import { createClient, finish, maxSteps } from '../src/openrouter.js';
import { fakeModel } from './support/fake-model.js';

// GWEN-RUNS-TESTS job A: the tests for Gwen's run recording in Clockwork.
//
// src/clockwork.ts does not exist yet (job B writes it), so every test imports
// it dynamically, inside the test body, and fails on its own. Nothing here
// reads the clock, waits on a timer or touches the network: the fake
// Clockwork below is a node:http server on 127.0.0.1:0 that records every
// request and answers from a per-test script, and turns carry explicit
// endedAt dates.

// ---- what job B must export (mirrors the brief; the module is absent) --------

interface ClockworkConfig {
  url: string;
  token: string;
  project: string;
  /** Bound on close()'s flush. Default 15000; not read from env. */
  closeTimeoutMs?: number;
}

interface TurnUsage {
  conversationId: string;
  adapter: string;
  model: string;
  endedAt: Date;
  durationMs: number;
  rounds: number;
  inputTokens: number;
  cachedTokens: number;
  outputTokens: number;
  cost?: number;
  generationIds: string[];
}

interface LedgerEntry {
  day: string;
  adapter: string;
  conversationId: string;
  label: string;
  model: string;
  rounds: number;
  inputTokens: number;
  cachedTokens: number;
  outputTokens: number;
  cost: number;
  durationMs: number;
  generationIds: string[];
  ticketId: string | null;
  runId: string | null;
  dirty: boolean;
}

interface ClockworkLike {
  record(u: TurnUsage): void;
  flush(): Promise<void>;
  entries(): LedgerEntry[];
  close(): Promise<void>;
}

interface ClockworkModule {
  Clockwork: new (cfg: ClockworkConfig, dataDir: string, agentName: string, fetchImpl?: typeof fetch) => ClockworkLike;
  generationTracker(selfHosted: boolean): {
    hooks: HooksManager;
    ids: string[];
    add(id: string | undefined): void;
  };
}

async function clockworkModule(): Promise<ClockworkModule> {
  return (await import('../src/clockwork.js')) as ClockworkModule;
}

// ---- helpers ----------------------------------------------------------------

const TOKEN = 't0k';

/** The label rule of the brief: cv- + first 16 hex chars of sha256 of the four parts joined by |. */
function labelOf(agent: string, adapter: string, conv: string, day: string): string {
  return 'cv-' + createHash('sha256').update(`${agent}|${adapter}|${conv}|${day}`).digest('hex').slice(0, 16);
}

/** One turn, with the brief's defaults, overridden by `over`. */
function turn(over: Partial<TurnUsage> = {}): TurnUsage {
  return {
    conversationId: 'c1',
    adapter: 'telegram',
    model: '@preset/gwen-front',
    endedAt: new Date('2026-12-05T12:00:00Z'),
    durationMs: 1000,
    rounds: 2,
    inputTokens: 1000,
    cachedTokens: 400,
    outputTokens: 50,
    cost: 0.01,
    generationIds: ['gen-1', 'gen-2'],
    ...over,
  };
}

/** The usage object of Clockwork spec 8.1, for one ledger entry's totals. */
function usageOf(e: {
  model: string;
  inputTokens: number;
  cachedTokens: number;
  outputTokens: number;
  durationMs: number;
  rounds: number;
  cost?: number;
  generationIds: string[];
}): Record<string, unknown> {
  const ids = e.generationIds.slice(0, 500);
  return {
    model_requested: e.model,
    tokens: { input: Math.max(0, e.inputTokens - e.cachedTokens), output: e.outputTokens, cache_read: e.cachedTokens },
    latency_ms: e.durationMs,
    rounds: e.rounds,
    ...(e.cost === undefined ? {} : { cost_reported_usd: e.cost }),
    ...(ids.length === 0 ? {} : { generation_ids: ids }),
  };
}

/** The ticket body of the brief, for one entry. */
function ticketBody(e: {
  conversationId: string;
  adapter: string;
  day: string;
  label: string;
}): Record<string, unknown> {
  return {
    title: `Gwen ${e.adapter}:${e.conversationId} ${e.day}`,
    acceptance_criteria: 'Usage of this conversation on this UTC day is recorded.',
    type: 'chat',
    requires_verdict: false,
    assignee_agent_id: 'AG1',
    labels: ['gwen', 'chat', e.label],
    metadata: { agent: 'Gwen', adapter: e.adapter, conversation_id: e.conversationId, day: e.day },
  };
}

interface CwRequest {
  method: string;
  /** The path with its query string, as sent. */
  path: string;
  headers: NodeJS.Dict<string | string[]>;
  body: unknown;
}

interface CwReply {
  status?: number;
  body?: unknown;
}

/** Decide, per request, how the fake answers; undefined falls back to the default
 * script. A promise is awaited first, so a script can hold one response open
 * until the test releases it. */
type CwScript = (req: CwRequest) => CwReply | undefined | Promise<CwReply | undefined>;

interface FakeClockwork {
  /** The base address for ClockworkConfig.url: no trailing /api/v1. */
  url: string;
  requests: CwRequest[];
  /** Requests recorded so far, for a test that wants only what it caused next. */
  since: (mark: number) => CwRequest[];
  /** Change an answer for the rest of the test: the fake's recovery. */
  setScript: (script: CwScript) => void;
  close: () => Promise<void>;
}

/**
 * A fake Clockwork: the API surface job B posts to, on 127.0.0.1:0.
 *
 * The default script answers every route the brief lists. A test's script runs
 * first and may replace any answer; returning undefined keeps the default. The
 * state of a run follows the default script: `running` until a complete is
 * posted to it, then `completed`.
 */
async function fakeClockwork(script: CwScript = () => undefined): Promise<FakeClockwork> {
  const requests: CwRequest[] = [];
  const completedRuns = new Set<string>();
  let current = script;
  const server: Server = createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => (raw += chunk));
    req.on('end', () => {
      const request: CwRequest = {
        method: req.method ?? '?',
        path: req.url ?? '?',
        headers: req.headers,
        body: raw === '' ? undefined : JSON.parse(raw),
      };
      requests.push(request);
      void Promise.resolve(current(request)).then((chosen) => {
        const reply = chosen ?? defaultReply(request, completedRuns);
        // A complete answered by a test's script, not the default one, still
        // moves the run to completed.
        const path = request.path.split('?')[0] ?? '';
        const done = /^\/api\/v1\/runs\/([^/]+)\/complete$/.exec(path);
        if (request.method === 'POST' && done?.[1] && (reply.status ?? 200) < 300) completedRuns.add(done[1]);
        res.writeHead(reply.status ?? 200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(reply.body ?? {}));
      });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as { port: number };
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    since: (mark) => requests.slice(mark),
    setScript: (s) => (current = s),
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

/** The default answers of the brief. */
function defaultReply(req: CwRequest, completedRuns: Set<string>): CwReply {
  const path = req.path.split('?')[0] ?? '';
  // As Clockwork's UsageBody: latency_ms and the token counts are integers.
  const usage = (req.body as { usage?: { latency_ms?: unknown; rounds?: unknown } } | undefined)?.usage;
  if (usage && [usage.latency_ms, usage.rounds].some((v) => v !== undefined && !Number.isInteger(v))) {
    return { status: 422, body: { error: { code: 'validation_failed', message: 'usage: not an integer' } } };
  }
  const rest = (prefix: string): string | undefined => (path.startsWith(prefix) ? path.slice(prefix.length) : undefined);
  if (req.method === 'GET' && path === '/api/v1/auth/me') {
    return { body: { principal: 'agent', user: null, agent: { id: 'AG1', name: 'gwen' } } };
  }
  if (req.method === 'GET' && path === '/api/v1/tickets') {
    return { body: { items: [] } };
  }
  if (req.method === 'POST' && /^\/api\/v1\/projects\/[^/]+\/tickets$/.test(path)) {
    return { status: 201, body: { id: 'TK1' } };
  }
  const ticket = rest('/api/v1/tickets/');
  if (ticket !== undefined) {
    if (ticket.endsWith('/claim')) {
      if (req.method === 'POST') {
        const id = ticket.slice(0, -'/claim'.length);
        return { status: 201, body: { ticket: { id }, run: { id: 'RN1' } } };
      }
    } else if (req.method === 'GET') {
      return { body: { id: ticket, runs: [] } };
    }
  }
  const run = rest('/api/v1/runs/');
  if (run !== undefined) {
    const id = run.split('/')[0] ?? '';
    if (req.method === 'GET' && run === id) {
      return { body: { id, state: completedRuns.has(id) ? 'completed' : 'running' } };
    }
    if (req.method === 'POST' && run === `${id}/complete`) {
      completedRuns.add(id);
      return { body: {} };
    }
    if (req.method === 'POST' && run === `${id}/usage`) {
      return { body: {} };
    }
  }
  return { status: 404, body: { error: 'no route' } };
}

/** The config job B reads: both variables set, project at its default. */
function cwConfig(url: string): ClockworkConfig {
  return { url, token: TOKEN, project: 'AGENTS' };
}

const dir = () => mkdtempSync(join(tmpdir(), 'gwen-clockwork-'));

/** A test's whole body: its own data dir, removed afterwards. */
async function withDir(work: (dataDir: string) => Promise<void>): Promise<void> {
  const d = dir();
  try {
    await work(d);
  } finally {
    rmSync(d, { recursive: true, force: true });
  }
}

/** Every request the brief says must carry the bearer token. */
function assertAuthorized(requests: CwRequest[]): void {
  for (const r of requests) {
    assert.equal(r.headers.authorization, `Bearer ${TOKEN}`, `${r.method} ${r.path} carries no token`);
  }
}

/** Requests of one path shape, as "<method> <path>". */
const shaped = (r: CwRequest): string => `${r.method} ${r.path.split('?')[0]}`;

// ---- Step 1: the file loads -------------------------------------------------

// ---- Config -------------------------------------------------------------------

/** Run `work` with process.env replaced by `env`, then put the real one back (as test/agent-name.test.ts does). */
function withEnv<T>(env: Record<string, string>, work: () => T): T {
  const saved = process.env;
  try {
    process.env = env as typeof process.env;
    return work();
  } finally {
    process.env = saved;
  }
}

/** The minimal env loadConfig requires, plus whatever a test adds. */
function baseEnv(overrides: Record<string, string> = {}): Record<string, string> {
  const d = dir();
  writeFileSync(join(d, 'persona.txt'), 'You are a test.\n');
  return {
    GWEN_PERSONA_FILE: join(d, 'persona.txt'),
    GWEN_DATA_DIR: d,
    OPENROUTER_API_KEY: 'test-key',
    GWEN_ADAPTERS: 'cli',
    ...overrides,
  };
}

/** loadConfig over one env, with its persona dir removed afterwards. */
function configWith(overrides: Record<string, string>): ReturnType<typeof loadConfig> {
  const env = baseEnv(overrides);
  try {
    return withEnv(env, () => loadConfig());
  } finally {
    rmSync(env.GWEN_DATA_DIR!, { recursive: true, force: true });
  }
}

test('config_disabled_by_default', () => {
  assert.equal(configWith({}).clockwork, null, 'neither variable set');
  assert.equal(configWith({ CLOCKWORK_URL: 'https://clockwork.ash4d.com' }).clockwork, null, 'only CLOCKWORK_URL set');
  assert.equal(configWith({ CLOCKWORK_TOKEN: 't0k' }).clockwork, null, 'only CLOCKWORK_TOKEN set');
  assert.equal(
    configWith({ CLOCKWORK_URL: 'https://clockwork.ash4d.com', CLOCKWORK_TOKEN: '' }).clockwork,
    null,
    'empty token',
  );
  assert.equal(
    configWith({ CLOCKWORK_URL: 'https://clockwork.ash4d.com', CLOCKWORK_TOKEN: '   ' }).clockwork,
    null,
    'a blank token',
  );
});

test('config_enabled', () => {
  const on = { CLOCKWORK_URL: 'https://clockwork.ash4d.com', CLOCKWORK_TOKEN: 't0k' };
  assert.deepEqual(configWith(on).clockwork, { url: 'https://clockwork.ash4d.com', token: 't0k', project: 'AGENTS' });
  assert.deepEqual(configWith({ ...on, CLOCKWORK_PROJECT: 'X' }).clockwork, {
    url: 'https://clockwork.ash4d.com',
    token: 't0k',
    project: 'X',
  });
});

// ---- Ledger -------------------------------------------------------------------

/**
 * A fetch that fails at once and never reaches a network. record() schedules a
 * flush of its own; a ledger test that only accumulates must not have that
 * flush succeed and clear `dirty` under it. A rejected fetch does exactly what
 * a refused connection does — the entry stays dirty — without the risk that a
 * never-settling promise hangs a later close(). It logs a post failure, which
 * is noise in the output and nothing else.
 */
const unreachableFetch = (async (): Promise<Response> => {
  throw new Error('clockwork ledger test: no server is configured');
}) as unknown as typeof fetch;

/**
 * A Clockwork on its own ledger file. With no `url` it is wired to a closed
 * port and a failing fetch, so record()'s scheduled flush reaches nothing: a
 * pure-ledger test sees `dirty` stay true and no request.
 */
function makeClockwork(mod: ClockworkModule, dataDir: string, url?: string, fetchImpl?: typeof fetch): ClockworkLike {
  return new mod.Clockwork(cwConfig(url ?? 'http://127.0.0.1:1'), dataDir, 'Gwen', fetchImpl ?? unreachableFetch);
}

test('same_day_accumulates', async () => {
  const mod = await clockworkModule();
  await withDir(async (d) => {
    const cw = makeClockwork(mod, d);
    try {
      cw.record(turn({ endedAt: new Date('2026-12-05T10:00:00Z') }));
      cw.record(turn({ endedAt: new Date('2026-12-05T23:59:59Z'), generationIds: ['gen-2', 'gen-3'] }));
      const entries = cw.entries();
      assert.equal(entries.length, 1, `one entry per (UTC day, adapter, conversation), got ${entries.length}`);
      const e = entries[0]!;
      assert.equal(e.day, '2026-12-05');
      assert.equal(e.adapter, 'telegram');
      assert.equal(e.conversationId, 'c1');
      assert.equal(e.model, '@preset/gwen-front');
      assert.equal(e.rounds, 4);
      assert.equal(e.inputTokens, 2000);
      assert.equal(e.cachedTokens, 800);
      assert.equal(e.outputTokens, 100);
      assert.ok(Math.abs(e.cost - 0.02) < 1e-9, `cost ${e.cost}`);
      assert.equal(e.durationMs, 2000);
      assert.deepEqual(e.generationIds, ['gen-1', 'gen-2', 'gen-3'], 'deduplicated, first-seen order');
      assert.equal(e.dirty, true);
      assert.equal(e.ticketId, null);
      assert.equal(e.runId, null);
      assert.equal(e.label, labelOf('Gwen', 'telegram', 'c1', '2026-12-05'));
    } finally {
      await cw.close();
    }
  });
});

test('utc_day_boundary', async () => {
  const mod = await clockworkModule();
  await withDir(async (d) => {
    const cw = makeClockwork(mod, d);
    try {
      cw.record(turn({ endedAt: new Date('2026-12-05T23:59:59Z') }));
      cw.record(turn({ endedAt: new Date('2026-12-06T00:00:01Z') }));
      const entries = cw.entries();
      assert.equal(entries.length, 2);
      assert.deepEqual(entries.map((e) => e.day).sort(), ['2026-12-05', '2026-12-06']);
    } finally {
      await cw.close();
    }
  });
});

test('conversations_separate', async () => {
  const mod = await clockworkModule();
  await withDir(async (d) => {
    const cw = makeClockwork(mod, d);
    try {
      cw.record(turn({ conversationId: 'c1' }));
      cw.record(turn({ conversationId: 'c2' }));
      const entries = cw.entries();
      assert.equal(entries.length, 2);
      assert.deepEqual(entries.map((e) => e.conversationId).sort(), ['c1', 'c2']);
      assert.notEqual(entries.find((e) => e.conversationId === 'c1')!.label, entries.find((e) => e.conversationId === 'c2')!.label);
      assert.equal(entries.find((e) => e.conversationId === 'c1')!.label, labelOf('Gwen', 'telegram', 'c1', '2026-12-05'));
      assert.equal(entries.find((e) => e.conversationId === 'c2')!.label, labelOf('Gwen', 'telegram', 'c2', '2026-12-05'));
    } finally {
      await cw.close();
    }
  });
});

test('ledger_survives_restart', async () => {
  const mod = await clockworkModule();
  const fake = await fakeClockwork();
  try {
    await withDir(async (d) => {
      const first = makeClockwork(mod, d, fake.url, fetch);
      first.record(turn());
      await first.flush();
      await first.close();
      const mark = fake.requests.length;
      // A new process on the same data dir: the ledger comes from ledger.json.
      const second = makeClockwork(mod, d, fake.url, fetch);
      try {
        const restored = second.entries();
        assert.equal(restored.length, 1, 'the ledger is read back from ledger.json');
        const e = restored[0]!;
        assert.equal(e.ticketId, 'TK1');
        assert.equal(e.runId, 'RN1');
        assert.equal(e.dirty, false);
        second.record(turn({ endedAt: new Date('2026-12-05T13:00:00Z') }));
        await second.flush();
        assert.deepEqual(fake.since(mark).map(shaped), ['GET /api/v1/runs/RN1', 'POST /api/v1/runs/RN1/usage']);
      } finally {
        await second.close();
      }
    });
  } finally {
    // An assertion that throws must not leave the fake listening.
    await fake.close();
  }
});

// ---- First flush --------------------------------------------------------------

test('first_flush_sequence', async () => {
  const mod = await clockworkModule();
  const fake = await fakeClockwork();
  await withDir(async (d) => {
    try {
      const cw = makeClockwork(mod, d, fake.url, fetch);
      try {
        cw.record(turn());
        await cw.flush();
        const label = labelOf('Gwen', 'telegram', 'c1', '2026-12-05');
        assert.deepEqual(
          fake.requests.map((r) => `${r.method} ${r.path}`),
          [
            'GET /api/v1/auth/me',
            `GET /api/v1/tickets?project_id=AGENTS&label=${label}&limit=100`,
            'POST /api/v1/projects/AGENTS/tickets',
            'GET /api/v1/tickets/TK1',
            'POST /api/v1/tickets/TK1/claim',
            'GET /api/v1/runs/RN1',
            'POST /api/v1/runs/RN1/complete',
          ],
        );
        assertAuthorized(fake.requests);
        const posted = fake.requests.find((r) => shaped(r) === 'POST /api/v1/projects/AGENTS/tickets')!;
        assert.deepEqual(posted.body, ticketBody({ conversationId: 'c1', adapter: 'telegram', day: '2026-12-05', label }));
        const complete = fake.requests.find((r) => shaped(r) === 'POST /api/v1/runs/RN1/complete')!;
        assert.deepEqual(complete.body, {
          result_summary: '2 model calls',
          usage: usageOf({
            model: '@preset/gwen-front',
            inputTokens: 1000,
            cachedTokens: 400,
            outputTokens: 50,
            durationMs: 1000,
            rounds: 2,
            cost: 0.01,
            generationIds: ['gen-1', 'gen-2'],
          }),
        });
        assert.equal(cw.entries()[0]!.dirty, false);
      } finally {
        await cw.close();
      }
    } finally {
      await fake.close();
    }
  });
});

test('second_flush_posts_usage', async () => {
  const mod = await clockworkModule();
  const fake = await fakeClockwork();
  await withDir(async (d) => {
    try {
      const cw = makeClockwork(mod, d, fake.url, fetch);
      try {
        cw.record(turn());
        await cw.flush();
        const mark = fake.requests.length;
        cw.record(turn({ endedAt: new Date('2026-12-05T13:00:00Z'), generationIds: ['gen-2', 'gen-3'] }));
        await cw.flush();
        const next = fake.since(mark);
        assert.deepEqual(next.map(shaped), ['GET /api/v1/runs/RN1', 'POST /api/v1/runs/RN1/usage']);
        assertAuthorized(next);
        const usage = (next[1]!.body as { usage: Record<string, unknown> }).usage;
        assert.deepEqual(usage.tokens, { input: 1200, output: 100, cache_read: 800 }, 'the new totals, not the turn\'s');
        assert.equal(usage.rounds, 4);
        assert.equal(usage.latency_ms, 2000);
        assert.deepEqual(usage.generation_ids, ['gen-1', 'gen-2', 'gen-3']);
        assert.equal(
          fake.requests.filter((r) => shaped(r) === 'GET /api/v1/auth/me').length,
          1,
          'the own agent id is fetched once per process',
        );
        assert.equal(cw.entries()[0]!.dirty, false);
      } finally {
        await cw.close();
      }
    } finally {
      await fake.close();
    }
  });
});

test('nothing_dirty_nothing_sent', async () => {
  const mod = await clockworkModule();
  const fake = await fakeClockwork();
  await withDir(async (d) => {
    try {
      const cw = makeClockwork(mod, d, fake.url, fetch);
      try {
        await cw.flush();
        assert.deepEqual(fake.requests, [], 'a flush with no dirty entry sends nothing');
      } finally {
        await cw.close();
      }
    } finally {
      await fake.close();
    }
  });
});

test('existing_ticket_reused', async () => {
  const mod = await clockworkModule();
  const label = labelOf('Gwen', 'telegram', 'c1', '2026-12-05');
  const fake = await fakeClockwork((req) => {
    const path = req.path.split('?')[0] ?? '';
    if (req.method === 'GET' && path === '/api/v1/tickets') return { body: { items: [{ id: 'TK9' }] } };
    if (req.method === 'GET' && path === '/api/v1/tickets/TK9') {
      return { body: { id: 'TK9', runs: [{ id: 'RN8', agent_id: 'OTHER' }, { id: 'RN9', agent_id: 'AG1' }] } };
    }
    return undefined;
  });
  await withDir(async (d) => {
    try {
      const cw = makeClockwork(mod, d, fake.url, fetch);
      try {
        cw.record(turn());
        await cw.flush();
        assert.deepEqual(
          fake.requests.map((r) => `${r.method} ${r.path}`),
          [
            'GET /api/v1/auth/me',
            `GET /api/v1/tickets?project_id=AGENTS&label=${label}&limit=100`,
            'GET /api/v1/tickets/TK9',
            'GET /api/v1/runs/RN9',
            'POST /api/v1/runs/RN9/complete',
          ],
          'no ticket POST and no claim: the existing ticket and this agent\'s last run are reused',
        );
        assert.equal(cw.entries()[0]!.ticketId, 'TK9');
        assert.equal(cw.entries()[0]!.runId, 'RN9');
        assert.equal(cw.entries()[0]!.dirty, false);
      } finally {
        await cw.close();
      }
    } finally {
      await fake.close();
    }
  });
});

test('no_cost_no_ids', async () => {
  const mod = await clockworkModule();
  const fake = await fakeClockwork();
  await withDir(async (d) => {
    try {
      const cw = makeClockwork(mod, d, fake.url, fetch);
      try {
        cw.record(turn({ cost: undefined, generationIds: [] }));
        await cw.flush();
        const complete = fake.requests.find((r) => shaped(r) === 'POST /api/v1/runs/RN1/complete')!;
        const usage = (complete.body as { usage: Record<string, unknown> }).usage;
        assert.equal('cost_reported_usd' in usage, false, `usage carries ${JSON.stringify(usage)}`);
        assert.equal('generation_ids' in usage, false, `usage carries ${JSON.stringify(usage)}`);
      } finally {
        await cw.close();
      }
    } finally {
      await fake.close();
    }
  });
});

test('ids_capped_at_500', async () => {
  const mod = await clockworkModule();
  const fake = await fakeClockwork();
  await withDir(async (d) => {
    try {
      const cw = makeClockwork(mod, d, fake.url, fetch);
      try {
        const ids = Array.from({ length: 600 }, (_unused, i) => `gen-${i}`);
        cw.record(turn({ generationIds: ids }));
        await cw.flush();
        const complete = fake.requests.find((r) => shaped(r) === 'POST /api/v1/runs/RN1/complete')!;
        const posted = (complete.body as { usage: { generation_ids: string[] } }).usage.generation_ids;
        assert.equal(posted.length, 500);
        assert.deepEqual(posted, ids.slice(0, 500));
      } finally {
        await cw.close();
      }
    } finally {
      await fake.close();
    }
  });
});

test('tokens_never_negative', async () => {
  const mod = await clockworkModule();
  const fake = await fakeClockwork();
  await withDir(async (d) => {
    try {
      const cw = makeClockwork(mod, d, fake.url, fetch);
      try {
        cw.record(turn({ inputTokens: 300, cachedTokens: 400 }));
        await cw.flush();
        const complete = fake.requests.find((r) => shaped(r) === 'POST /api/v1/runs/RN1/complete')!;
        const usage = (complete.body as { usage: { tokens: { input: number; cache_read: number } } }).usage.tokens;
        assert.equal(usage.input, 0, 'input never goes below zero');
        assert.equal(usage.cache_read, 400);
      } finally {
        await cw.close();
      }
    } finally {
      await fake.close();
    }
  });
});

// ---- Failures -----------------------------------------------------------------

test('clockwork_down', async () => {
  const mod = await clockworkModule();
  const label = labelOf('Gwen', 'telegram', 'c1', '2026-12-05');
  // The ticket POST fails, everything else answers as default.
  let fake = await fakeClockwork((req) =>
    req.method === 'POST' && /^\/api\/v1\/projects\/[^/]+\/tickets$/.test(req.path.split('?')[0] ?? '')
      ? { status: 503, body: { error: 'unavailable' } }
      : undefined,
  );
  await withDir(async (d) => {
    try {
      const cw = makeClockwork(mod, d, fake.url, fetch);
      try {
        cw.record(turn());
        await cw.flush();
        const e = cw.entries()[0]!;
        assert.equal(e.dirty, true, 'a failed entry stays dirty');
        assert.equal(e.ticketId, null, 'nothing was saved for a ticket that never arrived');
        assert.equal(e.runId, null);
        // The fake recovers.
        await fake.setScript(() => undefined);
        const mark = fake.requests.length;
        await cw.flush();
        assert.deepEqual(
          fake.since(mark).map((r) => `${r.method} ${r.path}`),
          [
            `GET /api/v1/tickets?project_id=AGENTS&label=${label}&limit=100`,
            'POST /api/v1/projects/AGENTS/tickets',
            'GET /api/v1/tickets/TK1',
            'POST /api/v1/tickets/TK1/claim',
            'GET /api/v1/runs/RN1',
            'POST /api/v1/runs/RN1/complete',
          ],
          'the retry completes the sequence it never started',
        );
        assert.equal(cw.entries()[0]!.dirty, false);
        assert.equal(cw.entries()[0]!.ticketId, 'TK1');
      } finally {
        await cw.close();
      }
    } finally {
      await fake.close();
    }
  });
});

test('connection_refused', async () => {
  const mod = await clockworkModule();
  // A port nobody listens on: opened, taken, closed.
  const gone = await fakeClockwork();
  const deadUrl = gone.url;
  await gone.close();
  await withDir(async (d) => {
    const cw = makeClockwork(mod, d, deadUrl, fetch);
    try {
      cw.record(turn());
      await cw.flush();
      const e = cw.entries()[0]!;
      assert.equal(e.dirty, true, 'a network error leaves the entry dirty');
      assert.equal(e.ticketId, null);
    } finally {
      await cw.close();
    }
  });
});

test('one_bad_entry_does_not_block_others', async () => {
  const mod = await clockworkModule();
  const labelA = labelOf('Gwen', 'telegram', 'ca', '2026-12-05');
  const labelB = labelOf('Gwen', 'telegram', 'cb', '2026-12-05');
  // Every request that names the first entry's label or ticket fails.
  const fake = await fakeClockwork((req) => {
    const namesA = req.path.includes(labelA) || JSON.stringify(req.body ?? '').includes(labelA);
    return namesA ? { status: 500, body: { error: 'no' } } : undefined;
  });
  await withDir(async (d) => {
    try {
      const cw = makeClockwork(mod, d, fake.url, fetch);
      try {
        cw.record(turn({ conversationId: 'ca' }));
        cw.record(turn({ conversationId: 'cb' }));
        await cw.flush();
        const byConv = Object.fromEntries(cw.entries().map((e) => [e.conversationId, e]));
        assert.equal(byConv['ca']!.dirty, true, 'the bad entry stays dirty');
        assert.equal(byConv['ca']!.ticketId, null);
        assert.equal(byConv['cb']!.dirty, false, 'the other entry still completes');
        assert.equal(byConv['cb']!.ticketId, 'TK1');
        assert.equal(byConv['cb']!.runId, 'RN1');
        assert.ok(
          fake.requests.some((r) => r.path.includes(labelB) || JSON.stringify(r.body ?? '').includes(labelB)),
          'requests for the good entry were made',
        );
        assert.ok(
          fake.requests.some((r) => shaped(r) === 'POST /api/v1/runs/RN1/complete'),
          'the good entry reached a complete',
        );
      } finally {
        await cw.close();
      }
    } finally {
      await fake.close();
    }
  });
});

// ---- Tracker ------------------------------------------------------------------
//
// Contract change (brief GWEN-RUNS-CODE, "Rules" header): job A measured that
// onTurnEnd in @openrouter/agent 1.2.2 fires once per tool round, so it never
// sees a turn's first response. The tracker therefore rides the PostModelCall
// hook, which the SDK emits once per model call, and every model call must be
// recorded (Clockwork verifies one generation per id).

test('tracker_collects_ids', async () => {
  const { generationTracker } = await clockworkModule();
  const t = generationTracker(false);
  t.add('gen-a');
  t.add('gen-b');
  t.add(undefined);
  t.add('');
  t.add('gen-a');
  assert.deepEqual(t.ids, ['gen-a', 'gen-b'], 'undefined, empty and repeated ids collect nothing');
});

test('tracker_self_hosted', async () => {
  const { generationTracker } = await clockworkModule();
  const t = generationTracker(true);
  t.add('gen-a');
  assert.deepEqual(t.ids, [], 'a self-hosted model has no OpenRouter generation ids');
});

// The tracker's hooks, passed to callModel, must see one PostModelCall per
// model request. Measured here for 1, 2 and 3 model requests (0, 1 and 2 tool
// calls before the text). If PostModelCall does not fire once per model
// request, this fails on the measured counts: no fallback.
test('tracker_with_callModel', async () => {
  const { generationTracker } = await clockworkModule();
  const { tool } = await import('@openrouter/agent');
  const { z } = await import('zod');
  const noop = tool({ name: 'noop', inputSchema: z.object({}), execute: async () => ({ ok: true }) });

  for (const requests of [1, 2, 3]) {
    const model = await fakeModel((req) =>
      req.index < requests - 1 ? { calls: [{ name: 'noop', arguments: {} }] } : { text: 'done' },
    );
    try {
      const t = generationTracker(false);
      const client = createClient(
        'k',
        { model: 'fake', maxSteps: 8, baseUrl: model.url, apiKey: '', requestTimeoutMs: 90_000, idleTimeoutMs: 0 },
        { strategy: 'none' } as never,
      );
      const run = callModel(client, {
        model: 'fake',
        input: 'hi',
        tools: [noop],
        stopWhen: maxSteps(8),
        hooks: t.hooks,
      });
      const { text } = await finish(run);
      await t.hooks.drain();
      assert.equal(text, 'done');
      assert.equal(model.requests.length, requests, `${requests} model request(s) were made`);
      assert.equal(t.ids.length, requests, `PostModelCall fired once per model request for ${requests}`);
      assert.equal(new Set(t.ids).size, requests, `the ${requests} ids are distinct`);
    } finally {
      await model.close();
    }
  }
});

// ---- Step 3: wiring -----------------------------------------------------------
//
// One whole turn through a real Gwen, as test/model-errors.test.ts builds one:
// a tool call then an answer, and the fake Clockwork below must be posted a
// complete whose usage.rounds is 2. The front model is self-hosted here (the
// fake model server), so the turn carries no generation ids.

test('front_turn_records', async () => {
  const mod = await clockworkModule();
  const { Gwen } = await import('../src/gwen.js');
  const { mkdtempSync: mkd, rmSync: rm } = await import('node:fs');
  const fake = await fakeClockwork();
  const model = await fakeModel((req) =>
    req.index === 0 ? { calls: [{ name: 'search_history', arguments: { query: 'lines' } }] } : { text: 'There are 12 lines.' },
  );
  const dataDir = mkd(join(tmpdir(), 'gwen-cw-wiring-'));
  try {
    const cwConfigValue: ClockworkConfig = { url: fake.url, token: TOKEN, project: 'AGENTS' };
    const m = { maxSteps: 8, baseUrl: model.url, apiKey: '', requestTimeoutMs: 5000, idleTimeoutMs: 0 };
    const cfg = {
      openrouterKey: 'k',
      front: { ...m, model: 'fake', maxOutputTokens: 512 },
      history: { maxChars: 120_000, maxResultChars: 20_000 },
      handoff: { maxResumes: 3, stallNotes: 0, inputTokens: 0, items: 0 },
      research: { ...m, model: 'fake', timeoutMs: 1000, maxCostUsd: 1 },
      jev: { model: 'fake', timeoutMs: 1 },
      memory: {
        url: 'http://127.0.0.1:9',
        key: '',
        banks: { user: 'u', self: 's' },
        libraryBank: 'l',
        prefetchTimeoutMs: 1,
        prefetchMaxTokens: 1,
      },
      web: { searxngUrl: 'http://127.0.0.1:9', firecrawlUrl: 'http://127.0.0.1:9' },
      mcp: { callTimeoutMs: 1000 },
      sandbox: null,
      dataDir,
      profiles: { dir: '', file: join(dataDir, 'model-profile'), drainMs: 1000 },
      skillsDir: '',
      persona: 'You are a test.',
      personaFile: '',
      hotReload: false,
      ownerName: 'Owner',
      agentName: 'Gwen',
      timeZone: 'UTC',
      adapters: ['cli'],
      buzz: null,
      telegram: null,
      clockwork: cwConfigValue,
    } as unknown as Parameters<typeof Gwen>[0];
    const gwen = new Gwen(cfg);
    const adapter = {
      name: 'cli',
      start: async () => {},
      send: async () => {},
      typing: () => () => {},
      stop: async () => {},
    };
    gwen.register(adapter as never);
    try {
      gwen.deliverScheduled({
        id: 's1',
        name: 'count',
        cron: '* * * * *',
        prompt: 'Count the lines.',
        target: { adapter: 'cli', conversationId: 'cli:local', replyRef: null },
        createdAt: new Date(0).toISOString(),
      });
      await gwen.idle();
      await gwen.stop();
    } finally {
      /* the ledger file is what the next block reads */
    }
    assert.equal(model.requests.length, 2, 'one tool call then an answer is two model requests');
    // The turn's record() persisted the ledger. A Clockwork on the same data
    // dir reads it back and flushes it, which is the deterministic way to wait
    // for the post: the turn itself never awaits one.
    const reader = makeClockwork(mod, dataDir, fake.url, fetch);
    try {
      await reader.flush();
      const complete = fake.requests.find((r) => shaped(r) === 'POST /api/v1/runs/RN1/complete');
      assert.ok(complete, 'the fake received a complete for the turn');
      const usage = (complete!.body as { usage: { rounds: number; generation_ids?: string[] } }).usage;
      assert.equal(usage.rounds, 2, 'the turn posted the two model calls it made');
      assert.equal(usage.generation_ids, undefined, 'a self-hosted front model posts no generation ids');
    } finally {
      await reader.close();
    }
  } finally {
    rm(dataDir, { recursive: true, force: true });
    await model.close();
    await fake.close();
  }
});

test('job_calls_go_to_the_job_inside_one_turn', async () => {
  const mod = await clockworkModule();
  const { Gwen } = await import('../src/gwen.js');
  const { mkdtempSync: mkd, rmSync: rm } = await import('node:fs');
  // The claim of TDEV-9 answers run JOBRUN; the chat ledger keeps the default RN1.
  const fake = await fakeClockwork((req) => {
    if (req.method === 'GET' && req.path === '/api/v1/tickets/TDEV-9') {
      return { body: { id: 'T9', ref: 'TDEV-9', title: 'a job', description: 'brief: x', acceptance_criteria: 'ac' } };
    }
    if (req.method === 'POST' && req.path === '/api/v1/tickets/TDEV-9/claim') return { status: 201, body: { run: { id: 'JOBRUN' } } };
    return undefined;
  });
  // job_start, one tool call of work, job_finish, then the reply: four calls
  // in one turn, as Gwen ran TDEV-006 on 2026-12-09.
  const model = await fakeModel((req) =>
    req.index === 0
      ? { calls: [{ name: 'job_start', arguments: { ticket: 'TDEV-9' } }] }
      : req.index === 1
        ? { calls: [{ name: 'search_history', arguments: { query: 'lines' } }] }
        : req.index === 2
          ? { calls: [{ name: 'job_finish', arguments: { outcome: 'complete', summary: 'done' } }] }
          : { text: 'Finished TDEV-9.' },
  );
  const dataDir = mkd(join(tmpdir(), 'gwen-cw-wiring-'));
  try {
    const cwConfigValue: ClockworkConfig = { url: fake.url, token: TOKEN, project: 'AGENTS' };
    const m = { maxSteps: 8, baseUrl: model.url, apiKey: '', requestTimeoutMs: 5000, idleTimeoutMs: 0 };
    const cfg = {
      openrouterKey: 'k',
      front: { ...m, model: 'fake', maxOutputTokens: 512 },
      history: { maxChars: 120_000, maxResultChars: 20_000 },
      handoff: { maxResumes: 3, stallNotes: 0, inputTokens: 0, items: 0 },
      research: { ...m, model: 'fake', timeoutMs: 1000, maxCostUsd: 1 },
      jev: { model: 'fake', timeoutMs: 1 },
      memory: {
        url: 'http://127.0.0.1:9',
        key: '',
        banks: { user: 'u', self: 's' },
        libraryBank: 'l',
        prefetchTimeoutMs: 1,
        prefetchMaxTokens: 1,
      },
      web: { searxngUrl: 'http://127.0.0.1:9', firecrawlUrl: 'http://127.0.0.1:9' },
      mcp: { callTimeoutMs: 1000 },
      sandbox: null,
      dataDir,
      profiles: { dir: '', file: join(dataDir, 'model-profile'), drainMs: 1000 },
      skillsDir: '',
      persona: 'You are a test.',
      personaFile: '',
      hotReload: false,
      ownerName: 'Owner',
      agentName: 'Gwen',
      timeZone: 'UTC',
      adapters: ['cli'],
      buzz: null,
      telegram: null,
      clockwork: cwConfigValue,
    } as unknown as Parameters<typeof Gwen>[0];
    const gwen = new Gwen(cfg);
    const adapter = {
      name: 'cli',
      start: async () => {},
      send: async () => {},
      typing: () => () => {},
      stop: async () => {},
    };
    gwen.register(adapter as never);
    try {
      gwen.deliverScheduled({
        id: 's1',
        name: 'count',
        cron: '* * * * *',
        prompt: 'Count the lines.',
        target: { adapter: 'cli', conversationId: 'cli:local', replyRef: null },
        createdAt: new Date(0).toISOString(),
      });
      await gwen.idle();
      await gwen.stop();
    } finally {
      /* the ledger file is what the next block reads */
    }
    assert.equal(model.requests.length, 4, 'job_start, work, job_finish, reply');
    // The two calls made while the job was active went to its run, at job_finish.
    const jobDone = fake.requests.find((r) => shaped(r) === 'POST /api/v1/runs/JOBRUN/complete');
    assert.ok(jobDone, 'job_finish completed the job run');
    assert.equal((jobDone!.body as { usage: { rounds: number } }).usage.rounds, 2, 'the job run holds the calls made while it was active');
    // The turn's record() persisted the ledger. A Clockwork on the same data
    // dir reads it back and flushes it, which is the deterministic way to wait
    // for the post: the turn itself never awaits one.
    const reader = makeClockwork(mod, dataDir, fake.url, fetch);
    try {
      await reader.flush();
      const complete = fake.requests.find((r) => shaped(r) === 'POST /api/v1/runs/RN1/complete');
      assert.ok(complete, 'the chat ledger posted the rest of the turn');
      const usage = (complete!.body as { usage: { rounds: number } }).usage;
      assert.equal(usage.rounds, 2, 'the chat ledger holds the job_start call and the reply, not the job\'s calls');
    } finally {
      await reader.close();
    }
  } finally {
    rm(dataDir, { recursive: true, force: true });
    await model.close();
    await fake.close();
  }
});

// GWEN-RUNS-FIX job C, defect 1: a turn whose send fails must count its main
// run's usage once, not twice. Built like front_turn_records: one tool call
// then an answer (two model requests), but the adapter's send rejects on the
// reply, so the catch in src/gwen.ts runs after the try block already added
// the usage. Without the fix the recorded entry has rounds 4.

test('send_failure_counted_once', async () => {
  const mod = await clockworkModule();
  const { Gwen } = await import('../src/gwen.js');
  const { mkdtempSync: mkd, rmSync: rm } = await import('node:fs');
  const fake = await fakeClockwork();
  const model = await fakeModel((req) =>
    req.index === 0 ? { calls: [{ name: 'search_history', arguments: { query: 'lines' } }] } : { text: 'There are 12 lines.' },
  );
  const dataDir = mkd(join(tmpdir(), 'gwen-cw-sendfail-'));
  try {
    const cwConfigValue: ClockworkConfig = { url: fake.url, token: TOKEN, project: 'AGENTS' };
    const m = { maxSteps: 8, baseUrl: model.url, apiKey: '', requestTimeoutMs: 5000, idleTimeoutMs: 0 };
    const cfg = {
      openrouterKey: 'k',
      front: { ...m, model: 'fake', maxOutputTokens: 512 },
      history: { maxChars: 120_000, maxResultChars: 20_000 },
      // Handoffs off: the defect is the double add in the catch, and a resume
      // would add a third model call on top of it.
      handoff: { maxResumes: 0, stallNotes: 0, inputTokens: 0, items: 0 },
      research: { ...m, model: 'fake', timeoutMs: 1000, maxCostUsd: 1 },
      jev: { model: 'fake', timeoutMs: 1 },
      memory: {
        url: 'http://127.0.0.1:9',
        key: '',
        banks: { user: 'u', self: 's' },
        libraryBank: 'l',
        prefetchTimeoutMs: 1,
        prefetchMaxTokens: 1,
      },
      web: { searxngUrl: 'http://127.0.0.1:9', firecrawlUrl: 'http://127.0.0.1:9' },
      mcp: { callTimeoutMs: 1000 },
      sandbox: null,
      dataDir,
      profiles: { dir: '', file: join(dataDir, 'model-profile'), drainMs: 1000 },
      skillsDir: '',
      persona: 'You are a test.',
      personaFile: '',
      hotReload: false,
      ownerName: 'Owner',
      agentName: 'Gwen',
      timeZone: 'UTC',
      adapters: ['cli'],
      buzz: null,
      telegram: null,
      clockwork: cwConfigValue,
    } as unknown as Parameters<typeof Gwen>[0];
    const gwen = new Gwen(cfg);
    const adapter = {
      name: 'cli',
      start: async () => {},
      // The reply send rejects; the error-path send after it succeeds.
      // Adapter.send is called (conversationId, text, replyRef).
      send: async (_conv: string, text: string) => {
        if (text === 'There are 12 lines.') throw new Error('send failed');
      },
      typing: () => () => {},
      stop: async () => {},
    };
    gwen.register(adapter as never);
    try {
      gwen.deliverScheduled({
        id: 's1',
        name: 'count',
        cron: '* * * * *',
        prompt: 'Count the lines.',
        target: { adapter: 'cli', conversationId: 'cli:local', replyRef: null },
        createdAt: new Date(0).toISOString(),
      });
      await gwen.idle();
      await gwen.stop();
    } finally {
      /* the ledger file is what the next block reads */
    }
    assert.equal(model.requests.length, 2, 'one tool call then an answer is two model requests');
    const reader = makeClockwork(mod, dataDir, fake.url, fetch);
    try {
      await reader.flush();
      const complete = fake.requests.find((r) => shaped(r) === 'POST /api/v1/runs/RN1/complete');
      assert.ok(complete, 'the fake received a complete for the turn');
      const usage = (complete!.body as { usage: { rounds: number } }).usage;
      assert.equal(usage.rounds, 2, 'the failed send did not add the main run usage a second time');
    } finally {
      await reader.close();
    }
  } finally {
    rm(dataDir, { recursive: true, force: true });
    await model.close();
    await fake.close();
  }
});

// GWEN-RUNS-FIX job C, defect 2: a record() that lands while a flushEntry's
// POST is in flight adds to the totals and sets dirty, and the finishing flush
// used to clear dirty anyway, so those totals waited on a later turn of the
// same conversation and day that may never come. The fake holds the complete
// response open; the second turn is recorded while it is held; after release
// and one more flush, the last POST /runs/RN1/usage carries rounds 4.

/** Yield until `pred` holds: waiting on the fake's requests without a timer. */
async function until(pred: () => boolean): Promise<void> {
  while (!pred()) await new Promise<void>((resolve) => setImmediate(resolve));
}

test('record_during_flush_is_not_lost', async () => {
  const mod = await clockworkModule();
  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  const fake = await fakeClockwork((req) =>
    shaped(req) === 'POST /api/v1/runs/RN1/complete' ? held.then(() => undefined) : undefined,
  );
  try {
  await withDir(async (d) => {
    const cw = makeClockwork(mod, d, fake.url, fetch);
    try {
      cw.record(turn({ endedAt: new Date('2026-12-05T10:00:00Z') }));
      const mark = fake.requests.length;
      await until(() => fake.requests.some((r) => shaped(r) === 'POST /api/v1/runs/RN1/complete'));
      // The flush is parked on the held POST. A second turn of the same entry lands now.
      cw.record(turn({ endedAt: new Date('2026-12-05T11:00:00Z') }));
      release();
      await cw.flush();
      // Either the entry is still dirty, or the in-flight drive has already
      // posted the new totals; both are settled by one more flush.
      await cw.flush();
      const usages = fake.requests
        .slice(mark)
        .filter((r) => shaped(r) === 'POST /api/v1/runs/RN1/usage');
      assert.ok(usages.length > 0, 'the totals recorded during the flush were posted');
      const last = usages[usages.length - 1]!.body as { usage: { rounds: number } };
      assert.equal(last.usage.rounds, 4, 'the usage post carries both turns');
    } finally {
      await cw.close();
    }
  });
  } finally {
    // An assert below must still take the fake down, or the process keeps its
    // open keep-alive sockets and the run never ends.
    await fake.close();
  }
});

// GWEN-RUNS-FIX job C, defect 3: the ledger grows forever. record() must drop
// entries that are clean and whose day is more than 35 days before the
// recorded turn's day; dirty entries are never dropped. The ledger is
// pre-seeded on disk so the state does not depend on a flush succeeding.

test('old_clean_entries_pruned', async () => {
  const mod = await clockworkModule();
  await withDir(async (d) => {
    const seededDay = (day: string, dirty: boolean): Record<string, unknown> => ({
      day,
      adapter: 'telegram',
      conversationId: 'c1',
      label: labelOf('Gwen', 'telegram', 'c1', day),
      model: '@preset/gwen-front',
      rounds: 2,
      inputTokens: 1000,
      cachedTokens: 0,
      outputTokens: 50,
      cost: 0.01,
      durationMs: 1000,
      generationIds: [],
      ticketId: 'TK1',
      runId: 'RN1',
      dirty,
      costReported: true,
      version: 1,
    });
    mkdirSync(join(d, 'clockwork'), { recursive: true });
    writeFileSync(
      join(d, 'clockwork', 'ledger.json'),
      JSON.stringify([seededDay('2026-10-01', false), seededDay('2026-10-02', true)]) + '\n',
    );
    const cw = makeClockwork(mod, d);
    try {
      cw.record(turn({ endedAt: new Date('2026-12-05T12:00:00Z') }));
      // Asserted synchronously: record() persists before scheduling its flush,
      // and this Clockwork's fetch reaches nothing, so no dirty entry clears.
      const days = cw.entries().map((e) => e.day);
      assert.ok(!days.includes('2026-10-01'), 'the clean entry 35+ days older is dropped');
      assert.ok(days.includes('2026-10-02'), 'the dirty entry is kept however old it is');
      assert.ok(days.includes('2026-12-05'), 'the recorded turn has its entry');
      const onDisk: Array<{ day: string; dirty: boolean }> = JSON.parse(
        readFileSync(join(d, 'clockwork', 'ledger.json'), 'utf8'),
      );
      assert.deepEqual(
        onDisk.map((e) => e.day).sort(),
        days.slice().sort(),
        'the ledger file matches what entries() reports',
      );
      assert.ok(!onDisk.some((e) => e.day === '2026-10-01'), 'the file no longer holds the pruned entry');
      assert.ok(onDisk.find((e) => e.day === '2026-10-02')?.dirty, 'the kept dirty entry is still dirty on disk');
    } finally {
      await cw.close();
    }
  });
});

// ---- close(): what is still dirty -------------------------------------------

/**
 * A piped CLI run reaches shutdown() before the setImmediate flush that
 * record() scheduled has started, so the turn stays dirty in that run's ledger
 * and is never posted. close() must do that flush itself.
 */
test('close_posts_dirty_entries', async () => {
  const mod = await clockworkModule();
  const fake = await fakeClockwork();
  try {
    await withDir(async (d) => {
      const cw = makeClockwork(mod, d, fake.url, fetch);
      try {
        cw.record(turn({ rounds: 1 }));
        await cw.close();
        const complete = fake.requests.find((r) => shaped(r) === 'POST /api/v1/runs/RN1/complete');
        assert.ok(complete, 'close() posts the complete for the turn record() left dirty');
        const body = complete!.body as { usage?: { rounds?: unknown } };
        assert.equal(body.usage?.rounds, 1, 'the posted usage carries the recorded round');
        assert.ok(
          fake.requests.some((r) => shaped(r) === 'POST /api/v1/projects/AGENTS/tickets'),
          'close() posts the ticket',
        );
        const onDisk: Array<{ dirty: boolean }> = JSON.parse(readFileSync(join(d, 'clockwork', 'ledger.json'), 'utf8'));
        assert.equal(onDisk.length, 1, 'one entry on disk');
        assert.equal(onDisk[0]!.dirty, false, 'the entry is clean on disk after close()');
      } finally {
        await cw.close();
      }
    });
  } finally {
    await fake.close();
  }
});

/**
 * close() is bounded by closeTimeoutMs: a Clockwork whose server never answers
 * still returns from close(), and the entry stays dirty in the ledger file for
 * the next process with the same data dir to post.
 */
test('close_is_bounded', async () => {
  const mod = await clockworkModule();
  const releases: Array<() => void> = [];
  const fake = await fakeClockwork(
    () => new Promise<CwReply | undefined>((resolve) => releases.push(() => resolve(undefined))),
  );
  try {
    await withDir(async (d) => {
      const cw = new mod.Clockwork({ ...cwConfig(fake.url), closeTimeoutMs: 300 }, d, 'Gwen', fetch);
      cw.record(turn());
      const started = Date.now();
      await cw.close();
      const elapsed = Date.now() - started;
      assert.ok(elapsed < 2000, `close() resolved in ${elapsed} ms, bounded by 300`);
      const onDisk: Array<{ dirty: boolean }> = JSON.parse(readFileSync(join(d, 'clockwork', 'ledger.json'), 'utf8'));
      assert.equal(onDisk.length, 1, 'one entry on disk');
      assert.equal(onDisk[0]!.dirty, true, 'a flush cut off by the bound leaves its entry dirty in the file');
    });
  } finally {
    for (const release of releases) release();
    await fake.close();
  }
});
