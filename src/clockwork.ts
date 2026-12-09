import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { HooksManager } from '@openrouter/agent';
import { log, errText } from './log.js';

// Run recording in Clockwork.
//
// Gwen posts the usage of every model call she makes to Clockwork, so the
// OpenRouter bill is attributed to her instead of showing up unattributed. One
// `chat` ticket per agent, conversation and UTC day; the totals of that day
// accumulate on one run there.
//
// Project jobs (0.15.0, Rick 2026-12-07): while a job started with job_start
// is active in a conversation, that conversation's usage goes to the job's
// run instead of the chat ticket, and the harness heartbeats the run until
// job_finish. One active job per conversation. Jobs persist in
// clockwork/jobs.json, so a restart resumes heartbeats; a run Clockwork
// abandoned meanwhile (no heartbeat for 120 s) is reported, never hidden.
// 0.15.1: usage reaches a job call by call (recordCall), because job_start
// and job_finish run inside a turn and its end is too late to tell.
//
// Nothing here may hold up a reply: record() is synchronous and only writes a
// local ledger, the flush that talks to Clockwork runs on its own, and every
// failure leaves the entry dirty for the next flush. Clockwork being down costs
// a delay in the accounting, never a delay in an answer.

export interface ClockworkConfig {
  /** Base address, no trailing /api/v1. */
  url: string;
  /** The agent's bearer token. */
  token: string;
  /** The project the tickets live in. */
  project: string;
  /** Bound on close()'s final flush, in ms. Default 15000. Not read from env. */
  closeTimeoutMs?: number;
  /** Heartbeat period for active jobs, in ms. Default 45000. Not read from env. */
  heartbeatMs?: number;
}

/** A project job claimed with job_start, active in one conversation. */
export interface ActiveJob {
  adapter: string;
  conversationId: string;
  /** The ticket's id and its ref (e.g. TDEV-3). */
  ticketId: string;
  ref: string;
  runId: string;
  startedAt: string;
  model: string;
  rounds: number;
  inputTokens: number;
  cachedTokens: number;
  outputTokens: number;
  cost: number;
  costReported: boolean;
  durationMs: number;
  generationIds: string[];
  dirty: boolean;
  version: number;
  /** Clockwork answered run_not_running: the run timed out or was closed elsewhere. */
  abandoned: boolean;
}

/** What job_start returns to the model. */
export interface JobStarted {
  ticket: string;
  run: string;
  title: string;
  description: string;
  acceptance_criteria: string;
}

/** An error from Clockwork with its HTTP status and the error code of its body. */
export class ClockworkHttpError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code: string | null,
  ) {
    super(message);
    this.name = 'ClockworkHttpError';
  }
}

const notRunning = (e: unknown): boolean =>
  e instanceof ClockworkHttpError && e.status === 409 && e.code === 'run_not_running';

/** What one turn of one model cost. */
export interface TurnUsage {
  conversationId: string;
  /** As on ReplyTarget. */
  adapter: string;
  /** ModelConfig.model as sent, e.g. `@preset/gwen-front`. */
  model: string;
  endedAt: Date;
  durationMs: number;
  rounds: number;
  inputTokens: number;
  cachedTokens: number;
  outputTokens: number;
  cost?: number;
  /** Response ids of this turn's model calls; [] for a self-hosted model. */
  generationIds: string[];
}

/** One model call's usage, as the SDK's PostModelCall hook reports it. */
export interface CallUsage {
  /** The model that served the call (for a router, the routed model). */
  model: string;
  durationMs: number;
  inputTokens: number;
  cachedTokens: number;
  outputTokens: number;
  cost?: number;
  /** Undefined for a self-hosted model, which sends no OpenRouter generation id. */
  generationId?: string;
}

/** One (UTC day, adapter, conversation) of accumulation. */
export interface LedgerEntry {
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
  /** Whether any turn of this entry reported a cost: `cost_reported_usd` is omitted when none did. */
  costReported: boolean;
  /** Bumped by every record() on this entry: a flush that spans a bump must not
   * clear dirty, or the new totals wait for a later turn that may never come. */
  version: number;
}

/** How far back a clean ledger entry may sit before a later turn prunes it. */
const PRUNE_DAYS = 35;

/** Whole days between two `YYYY-MM-DD` days (b - a). */
function dayDiff(a: string, b: string): number {
  return Math.round((Date.parse(b + 'T00:00:00Z') - Date.parse(a + 'T00:00:00Z')) / 86_400_000);
}

const RETRY_MS = 5 * 60_000;
const HEARTBEAT_MS = 45_000;
/** How long close() will wait to post what is still dirty before it gives up. */
const CLOSE_TIMEOUT_MS = 15_000;
const REQUEST_TIMEOUT_MS = 10_000;
/** Clockwork verifies one generation per id; the field is capped to what it accepts. */
const MAX_IDS = 500;

/** `cv-` + the first 16 hex chars of sha256 of the four parts joined by `|`. */
export function labelFor(agentName: string, adapter: string, conversationId: string, day: string): string {
  return 'cv-' + createHash('sha256').update(`${agentName}|${adapter}|${conversationId}|${day}`).digest('hex').slice(0, 16);
}

/** The usage object of Clockwork spec 8.1, for one ledger entry's or job's totals. */
function usageOf(e: Pick<LedgerEntry, 'model' | 'inputTokens' | 'cachedTokens' | 'outputTokens' | 'durationMs' | 'rounds' | 'costReported' | 'cost' | 'generationIds'>): Record<string, unknown> {
  const ids = e.generationIds.slice(0, MAX_IDS);
  return {
    model_requested: e.model,
    tokens: { input: Math.max(0, e.inputTokens - e.cachedTokens), output: e.outputTokens, cache_read: e.cachedTokens },
    // Clockwork's latency_ms is an integer (422 otherwise); per-call durations are fractional.
    latency_ms: Math.max(0, Math.round(e.durationMs)),
    rounds: e.rounds,
    ...(e.costReported ? { cost_reported_usd: e.cost } : {}),
    ...(ids.length === 0 ? {} : { generation_ids: ids }),
  };
}

/** The ticket body of the brief, for one entry. */
function ticketBody(e: LedgerEntry, agentName: string, ownId: string): Record<string, unknown> {
  return {
    title: `${agentName} ${e.adapter}:${e.conversationId} ${e.day}`,
    acceptance_criteria: 'Usage of this conversation on this UTC day is recorded.',
    type: 'chat',
    requires_verdict: false,
    assignee_agent_id: ownId,
    labels: [agentName.toLowerCase(), 'chat', e.label],
    metadata: { agent: agentName, adapter: e.adapter, conversation_id: e.conversationId, day: e.day },
  };
}

const isEntry = (v: unknown): v is LedgerEntry =>
  typeof v === 'object' &&
  v !== null &&
  typeof (v as LedgerEntry).label === 'string' &&
  typeof (v as LedgerEntry).day === 'string' &&
  typeof (v as LedgerEntry).rounds === 'number' &&
  Array.isArray((v as LedgerEntry).generationIds);

export class Clockwork {
  private readonly ledgerPath: string;
  private entries_: LedgerEntry[] = [];
  /** The own agent id, fetched once per process for one url and token. */
  private ownId: Promise<string> | null = null;
  private inFlight: Promise<void> | null = null;
  private wantFlush = false;
  private timer: NodeJS.Timeout | null = null;
  private closed = false;
  private tmpSeq = 0;
  private ledgerLogged = false;
  private readonly jobsPath: string;
  private jobs_: ActiveJob[] = [];
  private beatTimer: NodeJS.Timeout | null = null;

  constructor(
    private readonly cfg: ClockworkConfig,
    dataDir: string,
    private readonly agentName: string,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {
    this.ledgerPath = join(dataDir, 'clockwork', 'ledger.json');
    this.jobsPath = join(dataDir, 'clockwork', 'jobs.json');
    this.entries_ = this.readLedger();
    this.jobs_ = this.readJobs();
    this.timer = setInterval(() => void this.flush(), RETRY_MS);
    this.timer.unref();
    this.syncBeat();
  }

  // ---- project jobs ---------------------------------------------------------

  private readJobs(): ActiveJob[] {
    try {
      const parsed: unknown = JSON.parse(readFileSync(this.jobsPath, 'utf8'));
      if (!Array.isArray(parsed)) throw new Error('not a job list');
      return parsed.filter(
        (j): j is ActiveJob =>
          typeof j === 'object' && j !== null && typeof j.runId === 'string' && typeof j.conversationId === 'string' && typeof j.adapter === 'string',
      );
    } catch {
      return [];
    }
  }

  private saveJobs(): void {
    try {
      mkdirSync(join(this.jobsPath, '..'), { recursive: true });
      this.tmpSeq += 1;
      const tmp = `${this.jobsPath}.${process.pid}.${this.tmpSeq}.tmp`;
      writeFileSync(tmp, JSON.stringify(this.jobs_, null, 1) + '\n');
      renameSync(tmp, this.jobsPath);
    } catch (e) {
      log.error('clockwork: jobs write failed', { error: errText(e) });
    }
  }

  /** The heartbeat timer runs while any job is active and not abandoned. */
  private syncBeat(): void {
    const live = !this.closed && this.jobs_.some((j) => !j.abandoned);
    if (live && !this.beatTimer) {
      this.beatTimer = setInterval(() => void this.beat(), this.cfg.heartbeatMs ?? HEARTBEAT_MS);
      this.beatTimer.unref();
    } else if (!live && this.beatTimer) {
      clearInterval(this.beatTimer);
      this.beatTimer = null;
    }
  }

  jobs(): ActiveJob[] {
    return this.jobs_;
  }

  jobFor(adapter: string, conversationId: string): ActiveJob | undefined {
    return this.jobs_.find((j) => j.adapter === adapter && j.conversationId === conversationId);
  }

  /** One heartbeat for every live job, carrying its usage so far. Never throws. */
  async beat(): Promise<void> {
    for (const j of this.jobs_.filter((x) => !x.abandoned)) {
      try {
        await this.request('POST', `/runs/${encodeURIComponent(j.runId)}/heartbeat`, { usage: usageOf(j) });
      } catch (err) {
        if (notRunning(err)) {
          j.abandoned = true;
          this.saveJobs();
          log.warn('clockwork: job run is no longer running', { ticket: j.ref, runId: j.runId });
        } else {
          log.error('clockwork: heartbeat failed', { ticket: j.ref, error: errText(err) });
        }
      }
    }
    this.syncBeat();
  }

  /**
   * Claim a ticket for this conversation. From now until finishJob, this
   * conversation's usage goes to the job's run and the run is heartbeated.
   */
  async startJob(adapter: string, conversationId: string, ticket: string, model: string): Promise<JobStarted> {
    const current = this.jobFor(adapter, conversationId);
    if (current) throw new Error(`job ${current.ref} is still active in this conversation: finish it with job_finish first`);
    const t = (await this.request('GET', `/tickets/${encodeURIComponent(ticket)}`)) as {
      id?: unknown; ref?: unknown; title?: unknown; description?: unknown; acceptance_criteria?: unknown;
    };
    if (typeof t.id !== 'string' || t.id === '') throw new Error(`ticket ${ticket} has no id`);
    const claimed = (await this.request('POST', `/tickets/${encodeURIComponent(ticket)}/claim`, {})) as { run?: { id?: unknown } };
    const runId = claimed.run?.id;
    if (typeof runId !== 'string' || runId === '') throw new Error('claim returned no run id');
    const ref = typeof t.ref === 'string' && t.ref !== '' ? t.ref : ticket;
    this.jobs_.push({
      adapter, conversationId, ticketId: t.id, ref, runId, startedAt: new Date().toISOString(), model,
      rounds: 0, inputTokens: 0, cachedTokens: 0, outputTokens: 0, cost: 0, costReported: false, durationMs: 0,
      generationIds: [], dirty: false, version: 0, abandoned: false,
    });
    this.saveJobs();
    this.syncBeat();
    log.info('clockwork: job started', { ticket: ref, runId, conversationId });
    return {
      ticket: ref,
      run: runId,
      title: typeof t.title === 'string' ? t.title : '',
      description: typeof t.description === 'string' ? t.description : '',
      acceptance_criteria: typeof t.acceptance_criteria === 'string' ? t.acceptance_criteria : '',
    };
  }

  /**
   * Close this conversation's job: complete or fail its run with the summary
   * and the final usage. A run Clockwork no longer holds as running gets its
   * usage recorded and the job is dropped; the result says so.
   */
  async finishJob(
    adapter: string,
    conversationId: string,
    outcome: 'complete' | 'fail',
    summary: string,
  ): Promise<{ ticket: string; outcome: 'complete' | 'fail'; status: string | null; abandoned: boolean }> {
    const j = this.jobFor(adapter, conversationId);
    if (!j) throw new Error('no job is active in this conversation');
    const usage = usageOf(j);
    const path = `/runs/${encodeURIComponent(j.runId)}/${outcome}`;
    const body = outcome === 'complete' ? { result_summary: summary, usage } : { error: summary.slice(0, 4000), usage };
    let status: string | null = null;
    let abandoned = j.abandoned;
    try {
      const res = (await this.request('POST', path, body)) as { ticket?: { status?: unknown } };
      status = typeof res.ticket?.status === 'string' ? res.ticket.status : null;
    } catch (err) {
      if (!notRunning(err)) throw err;
      abandoned = true;
      await this.request('POST', `/runs/${encodeURIComponent(j.runId)}/usage`, { usage });
    }
    this.jobs_ = this.jobs_.filter((x) => x !== j);
    this.saveJobs();
    this.syncBeat();
    log.info('clockwork: job finished', { ticket: j.ref, outcome, status, abandoned });
    return { ticket: j.ref, outcome, status, abandoned };
  }

  // ---- the ledger file ------------------------------------------------------

  /** A corrupt or missing file starts an empty ledger, and says so once. */
  private readLedger(): LedgerEntry[] {
    let raw: string;
    try {
      raw = readFileSync(this.ledgerPath, 'utf8');
    } catch {
      if (!this.ledgerLogged) {
        this.ledgerLogged = true;
        log.info('clockwork: ledger starts empty', { file: this.ledgerPath });
      }
      return [];
    }
    try {
      const parsed: unknown = JSON.parse(raw);
      if (!Array.isArray(parsed) || !parsed.every(isEntry)) throw new Error('not a ledger');
      const loaded = parsed as LedgerEntry[];
      // A ledger written before `version` existed loads with it at 0.
      for (const e of loaded) if (typeof e.version !== 'number') e.version = 0;
      return loaded;
    } catch {
      if (!this.ledgerLogged) {
        this.ledgerLogged = true;
        log.warn('clockwork: ledger is corrupt, starting empty', { file: this.ledgerPath });
      }
      return [];
    }
  }

  /** Write-to-temp then rename, so a crash mid-write never leaves a half file. */
  private save(): void {
    try {
      mkdirSync(join(this.ledgerPath, '..'), { recursive: true });
      this.tmpSeq += 1;
      const tmp = `${this.ledgerPath}.${process.pid}.${this.tmpSeq}.tmp`;
      writeFileSync(tmp, JSON.stringify(this.entries_, null, 1) + '\n');
      renameSync(tmp, this.ledgerPath);
    } catch (e) {
      log.error('clockwork: ledger write failed', { error: errText(e) });
    }
  }

  // ---- record ---------------------------------------------------------------

  /**
   * Add one turn to the ledger, persist it and schedule a flush. Synchronous
   * and never throws: a turn's reply never waits for Clockwork.
   */
  record(u: TurnUsage): void {
    try {
      const job = this.jobFor(u.adapter, u.conversationId);
      if (job) {
        this.addToJob(job, u);
        return;
      }
      const day = u.endedAt.toISOString().slice(0, 10);
      const label = labelFor(this.agentName, u.adapter, u.conversationId, day);
      let e = this.entries_.find((x) => x.day === day && x.adapter === u.adapter && x.conversationId === u.conversationId);
      if (!e) {
        e = {
          day,
          adapter: u.adapter,
          conversationId: u.conversationId,
          label,
          model: u.model,
          rounds: 0,
          inputTokens: 0,
          cachedTokens: 0,
          outputTokens: 0,
          cost: 0,
          durationMs: 0,
          generationIds: [],
          ticketId: null,
          runId: null,
          dirty: false,
          costReported: false,
          version: 0,
        };
        this.entries_.push(e);
      }
      e.model = u.model;
      e.rounds += u.rounds;
      e.inputTokens += u.inputTokens;
      e.cachedTokens += u.cachedTokens;
      e.outputTokens += u.outputTokens;
      e.durationMs += u.durationMs;
      if (u.cost !== undefined) {
        e.cost += u.cost;
        e.costReported = true;
      }
      for (const id of u.generationIds) if (!e.generationIds.includes(id)) e.generationIds.push(id);
      e.version += 1;
      e.dirty = true;
      // The ledger is rewritten on every turn, so it is pruned here too: an
      // entry flushed clean and older than PRUNE_DAYS is fully posted and
      // cannot change again; a dirty one is kept however old it is, so its
      // totals still reach Clockwork.
      this.entries_ = this.entries_.filter((x) => x.dirty || dayDiff(x.day, day) <= PRUNE_DAYS);
      this.save();
      if (!this.closed) setImmediate(() => void this.flush());
    } catch (err) {
      log.error('clockwork: post failed', { label: 'record', error: errText(err) });
    }
  }

  /** Add usage to a job, persist the job list and schedule a flush. */
  private addToJob(job: ActiveJob, u: Omit<TurnUsage, 'conversationId' | 'adapter' | 'endedAt'>): void {
    job.model = u.model;
    job.rounds += u.rounds;
    job.inputTokens += u.inputTokens;
    job.cachedTokens += u.cachedTokens;
    job.outputTokens += u.outputTokens;
    job.durationMs += u.durationMs;
    if (u.cost !== undefined) {
      job.cost += u.cost;
      job.costReported = true;
    }
    for (const id of u.generationIds) if (!job.generationIds.includes(id)) job.generationIds.push(id);
    job.version += 1;
    job.dirty = true;
    this.saveJobs();
    if (!this.closed) setImmediate(() => void this.flush());
  }

  /**
   * Attribute one model call to the job active in its conversation at the
   * moment the call returns (0.15.1). job_start and job_finish run as tools
   * inside a turn, so a turn's end is too late to tell which of its calls
   * belonged to the job: the call that asks for job_start is not the job's,
   * every call from then until the one that asks for job_finish is. Returns
   * true when a job took the call; the caller then leaves it out of the
   * turn's record(). Synchronous and never throws.
   */
  recordCall(adapter: string, conversationId: string, requestedModel: string, call: CallUsage): boolean {
    try {
      const job = this.jobFor(adapter, conversationId);
      if (!job) return false;
      // model_requested stays the configured model; Clockwork learns the
      // routed one from the generation id.
      this.addToJob(job, {
        model: requestedModel,
        durationMs: call.durationMs,
        rounds: 1,
        inputTokens: call.inputTokens,
        cachedTokens: call.cachedTokens,
        outputTokens: call.outputTokens,
        ...(call.cost === undefined ? {} : { cost: call.cost }),
        generationIds: call.generationId === undefined ? [] : [call.generationId],
      });
      return true;
    } catch (err) {
      log.error('clockwork: post failed', { label: 'recordCall', error: errText(err) });
      return false;
    }
  }

  // ---- flush ----------------------------------------------------------------

  entries(): LedgerEntry[] {
    return this.entries_;
  }

  /** Post every dirty entry. One flush at a time; one asked for during a flush runs once more after it. */
  flush(): Promise<void> {
    this.wantFlush = true;
    if (this.inFlight) return this.inFlight;
    this.inFlight = this.drive().finally(() => {
      this.inFlight = null;
    });
    return this.inFlight;
  }

  private async drive(): Promise<void> {
    while (this.wantFlush) {
      this.wantFlush = false;
      for (const e of this.entries_.filter((x) => x.dirty)) {
        try {
          await this.flushEntry(e);
        } catch (err) {
          log.error('clockwork: post failed', { label: e.label, error: errText(err) });
        }
      }
      for (const j of this.jobs_.filter((x) => x.dirty)) {
        try {
          const versionBeforePost = j.version;
          await this.request('POST', `/runs/${encodeURIComponent(j.runId)}/usage`, { usage: usageOf(j) });
          if (j.version === versionBeforePost) j.dirty = false;
          this.saveJobs();
        } catch (err) {
          log.error('clockwork: post failed', { label: j.ref, error: errText(err) });
        }
      }
    }
  }

  /** The own agent id, once per process for this url and token. */
  private agentId(): Promise<string> {
    if (!this.ownId) {
      this.ownId = this.request('GET', '/auth/me').then((body) => {
        const id = (body as { agent?: { id?: string } }).agent?.id;
        if (typeof id !== 'string' || id === '') throw new Error('auth/me returned no agent id');
        return id;
      });
      // A failed lookup must not poison the cache for the whole process.
      this.ownId.catch(() => {
        this.ownId = null;
      });
    }
    return this.ownId;
  }

  private async flushEntry(e: LedgerEntry): Promise<void> {
    // The own agent id is only needed to name a ticket's assignee and to pick
    // this agent's run out of a ticket's runs; an entry that already has both a
    // ticket and a run posts usage without asking who it is.
    let ownId: string | null = null;

    if (e.ticketId === null) {
      ownId = await this.agentId();
      const found = (await this.request('GET', `/tickets?project_id=${encodeURIComponent(this.cfg.project)}&label=${encodeURIComponent(e.label)}&limit=100`)) as {
        items?: Array<{ id?: unknown }>;
      };
      const first = found.items?.find((i) => typeof i.id === 'string');
      e.ticketId = first ? (first.id as string) : null;
      if (e.ticketId === null) {
        const created = (await this.request('POST', `/projects/${encodeURIComponent(this.cfg.project)}/tickets`, ticketBody(e, this.agentName, ownId))) as {
          id?: unknown;
        };
        if (typeof created.id !== 'string' || created.id === '') throw new Error('ticket create returned no id');
        e.ticketId = created.id;
      }
      this.save();
    }

    if (e.runId === null) {
      if (ownId === null) ownId = await this.agentId();
      const ticket = (await this.request('GET', `/tickets/${encodeURIComponent(e.ticketId)}`)) as {
        runs?: Array<{ id?: unknown; agent_id?: unknown }>;
      };
      const mine = (ticket.runs ?? []).filter((r) => r.agent_id === ownId && typeof r.id === 'string');
      const last = mine[mine.length - 1];
      if (last) {
        e.runId = last.id as string;
      } else {
        const claimed = (await this.request('POST', `/tickets/${encodeURIComponent(e.ticketId)}/claim`, {})) as {
          run?: { id?: unknown };
        };
        const id = claimed.run?.id;
        if (typeof id !== 'string' || id === '') throw new Error('claim returned no run id');
        e.runId = id;
      }
      this.save();
    }

    const run = (await this.request('GET', `/runs/${encodeURIComponent(e.runId)}`)) as { state?: unknown };
    // Totals recorded while the POST below is in flight bump the version: the
    // post that returns carries this snapshot, so the entry stays dirty and
    // drive() posts the newer totals after it.
    const versionBeforePost = e.version;
    const usage = usageOf(e);
    const path =
      run.state === 'running'
        ? `/runs/${encodeURIComponent(e.runId)}/complete`
        : `/runs/${encodeURIComponent(e.runId)}/usage`;
    const body = run.state === 'running' ? { result_summary: `${e.rounds} model calls`, usage } : { usage };
    await this.request('POST', path, body);

    if (e.version === versionBeforePost) e.dirty = false;
    this.save();
    log.info('clockwork: recorded', { label: e.label, ticketId: e.ticketId, runId: e.runId, rounds: e.rounds });
  }

  private async request(method: 'GET' | 'POST', path: string, body?: unknown): Promise<unknown> {
    const res = await this.fetchImpl(`${this.cfg.url}/api/v1${path}`, {
      method,
      headers: { authorization: `Bearer ${this.cfg.token}`, 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    const text = await res.text();
    let parsed: unknown = {};
    if (text !== '') {
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = {};
      }
    }
    if (!res.ok) {
      const code = (parsed as { error?: { code?: unknown } | unknown }).error;
      const c = typeof code === 'string' ? code : typeof (code as { code?: unknown })?.code === 'string' ? ((code as { code: string }).code) : null;
      throw new ClockworkHttpError(`${method} ${path} returned ${res.status}${c ? ` ${c}` : ''}`, res.status, c);
    }
    return parsed;
  }

  /**
   * Post what is still dirty, then stop. Clear the retry timer, wait for any
   * in-flight flush, and if an entry is still dirty run one more; all of it
   * bounded by closeTimeoutMs. A flush cut off by the bound leaves its entries
   * dirty in the ledger file, which the next process on the same data dir
   * posts. close() never throws: shutting down is not a place to fail.
   */
  async close(): Promise<void> {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    if (this.beatTimer) {
      clearInterval(this.beatTimer);
      this.beatTimer = null;
    }
    const limit = this.cfg.closeTimeoutMs ?? CLOSE_TIMEOUT_MS;
    const work = (async () => {
      if (this.inFlight) await this.inFlight;
      if (this.entries_.some((e) => e.dirty) || this.jobs_.some((j) => j.dirty)) await this.flush();
    })();
    let timer: NodeJS.Timeout | null = null;
    try {
      await Promise.race([
        work.catch(() => undefined),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, limit);
        }),
      ]);
    } catch {
      // unreachable: work's rejection is caught above. Kept so close() never throws.
    } finally {
      if (timer) clearTimeout(timer);
    }
    this.closed = true;
  }
}

/**
 * Collects the response id of every model call. `selfHosted` true: collects
 * nothing, because a self-hosted server sends no OpenRouter generation id.
 * Pass `hooks` to callModel; the SDK emits PostModelCall once per model call.
 */
export function generationTracker(
  selfHosted: boolean,
  onCall?: (call: CallUsage) => void,
): {
  hooks: HooksManager;
  ids: string[];
  add(id: string | undefined): void;
} {
  const ids: string[] = [];
  const add = (id: string | undefined): void => {
    if (selfHosted) return;
    if (id === undefined || id === '') return;
    if (ids.includes(id)) return;
    ids.push(id);
  };
  const hooks = new HooksManager();
  hooks.on('PostModelCall', {
    handler: (payload) => {
      add(payload.responseId);
      // A call the SDK reports without usage stays in the turn's totals.
      if (!onCall || !payload.usage) return;
      const id = selfHosted || !payload.responseId ? undefined : payload.responseId;
      onCall({
        model: payload.model,
        // performance.now() based, so fractional: whole ms, as every other duration here.
        durationMs: Math.round(payload.durationMs),
        inputTokens: payload.usage.inputTokens,
        cachedTokens: payload.usage.cachedTokens,
        outputTokens: payload.usage.outputTokens,
        ...(payload.usage.cost === undefined ? {} : { cost: payload.usage.cost }),
        ...(id === undefined ? {} : { generationId: id }),
      });
    },
  });
  return { hooks, ids, add };
}
