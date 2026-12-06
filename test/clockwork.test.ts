import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { callModel } from '@openrouter/agent';
import { loadConfig } from '../src/config.js';
import { createClient, finish } from '../src/openrouter.js';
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
    onTurnEnd: (context: unknown, response: { id?: string }) => void;
    ids: string[];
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

/** Decide, per request, how the fake answers; undefined falls back to the default script. */
type CwScript = (req: CwRequest) => CwReply | undefined;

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
      const reply = current(request) ?? defaultReply(request, completedRuns);
      res.writeHead(reply.status ?? 200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(reply.body ?? {}));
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
