import { callModel, type OpenRouter } from '@openrouter/agent';
import { type CallUsage, Clockwork, generationTracker, type TurnUsage } from './clockwork.js';
import type { ChatAdapter, Incoming, ReplyTarget } from './adapters/types.js';
import type { Config } from './config.js';
import { RecentLines, frameJobResult, frameMessage, frameResearchStarted } from './frame.js';
import { formatNow } from './transcript.js';
import { Budget, Handoffs, callsMade, copied, countStall, frameCapped, frameInterrupted, frameResume, handoffDirective, hostNote, nextStep, settleNote, stamp, type Checkpoint, type MadeCall, type Pending, type StopReason } from './handoff.js';
import { SAME_PROBLEM, firstTool, refusal, routeMessage, sameProblem, type Routing } from './jev.js';
import { log, errText } from './log.js';
import { Hindsight } from './memory.js';
import { createClient, finish, maxSteps, modelFields, type Usage } from './openrouter.js';
import { KeyedQueue } from './queue.js';
import { Research } from './research.js';
import { Sandbox } from './sandbox.js';
import { HotReload } from './reload.js';
import { Store, type Job } from './store.js';
import { Transcript } from './transcript.js';
import { historyTools } from './tools/history.js';
import { libraryTools } from './tools/library.js';
import { memoryTools } from './tools/memory.js';
import { researchTools } from './tools/research.js';
import { sandboxTools } from './tools/sandbox.js';
import type { skillTools } from './tools/skills.js';
import { webTools } from './tools/web.js';
import { ScheduleStore, Scheduler, type Schedule } from './schedule.js';
import { scheduleTools } from './tools/schedule.js';
import { handoffTools } from './tools/handoff.js';
import { groupTools } from './tools/group.js';
import { ownerTools } from './tools/owner.js';
import { jobTools } from './tools/job.js';

// The core. One front-model turn per incoming message:
//
//   message ─┬─ Hindsight recall ─┐
//            └─ Jev routing ──────┴─> front model (tools) ─> reply
//
// Recall and routing run concurrently and are bounded by timeouts, so they add
// the slower of the two to the turn and nothing to the model's round count.
// The reply is whatever text the model ends with; the host posts it. The model
// never spends a round on sending a message.
//
// A finished research job comes back the same way: it becomes one more
// front-model turn in the conversation that started it.
//
// A run that hits a limit while still calling tools ends in a handoff note
// instead of a reply; the conversation is cleared and one more turn is queued
// to carry the task on from the note. A note that only repeats the note the
// run started from is asked for once more. A run that dies on a failed model
// request after tools have run is handed off the same way. See handoff.ts.

const ERROR_CHARS = 200;

/** Added to the error reply when the task a failed resume was carrying is kept. */
const PARKED = ' The task is saved: tell me to continue and I will pick it up from its last note.';

/** The speaker label for the bot's own turns, from the config's agentName. */
export function botSpeaker(cfg: Config): string {
  return cfg.agentName;
}

// This model is known to return empty turns now and then. Silence is the one
// outcome the user cannot interpret.
const EMPTY_REPLY = 'I came back with nothing on that one. Ask me again, or rephrase it.';

/** One line of the turn log: timings, sizes and outcomes, never message text. */
type TurnRecord = Record<string, unknown>;

/** A message from a person as Jev routed it, with what the code needs to enforce a bound route. */
interface Routed {
  routing: Routing;
  /** The message as the person wrote it. */
  text: string;
  /** The conversation's last lines before the message. */
  recent: string;
}

export class Gwen {
  private client: OpenRouter;
  private store: Store;
  private transcript: Transcript;
  private memory: Hindsight;
  private research: Research;
  private web: ReturnType<typeof webTools>;
  /** Empty when no sandbox is configured. */
  private sandbox: ReturnType<typeof sandboxTools> | readonly [];
  /** Her machine, for reading its work state at a handoff. Null when no sandbox is configured. */
  private machine: Sandbox | null;
  /** The persona, the skills and their MCP servers, reloaded between turns when their files change. */
  private live: HotReload;
  private adapters = new Map<string, ChatAdapter>();
  private recent = new RecentLines();
  private turns = new KeyedQueue((conversationId, e) =>
    log.error('turn crashed', { conversationId, error: errText(e) }),
  );
  private schedule: Scheduler;
  private handoffs: Handoffs;
  /** Automatic resumes in a row, per conversation. A message from a person starts it again. */
  private chain = new Map<string, Checkpoint & { resume: number }>();
  /** Where every model call's usage is posted. Null when CLOCKWORK_* is not set. */
  private clockwork: Clockwork | null;

  constructor(private cfg: Config) {
    this.client = createClient(cfg.openrouterKey, cfg.front, undefined, cfg.agentName);
    this.clockwork = cfg.clockwork ? new Clockwork(cfg.clockwork, cfg.dataDir, cfg.agentName) : null;
    this.store = new Store(cfg.dataDir, cfg.history);
    this.transcript = new Transcript(cfg.dataDir);
    this.handoffs = new Handoffs(cfg.dataDir, cfg.handoff);
    const backfilled = this.transcript.backfill(this.store.rawConversations(), cfg.agentName);
    if (backfilled) log.info('transcript backfilled from conversation state', { lines: backfilled });
    this.memory = new Hindsight(cfg.memory);
    this.web = webTools(cfg.web);
    this.machine = cfg.sandbox ? new Sandbox(cfg.sandbox) : null;
    this.sandbox = this.machine ? sandboxTools(this.machine) : [];
    this.live = new HotReload({
      skillsDir: cfg.skillsDir,
      personaFile: cfg.personaFile,
      persona: cfg.persona,
      enabled: cfg.hotReload,
      mcpCallTimeoutMs: cfg.mcp.callTimeoutMs,
    });
    const researchClient = createClient(cfg.openrouterKey, cfg.research, undefined, cfg.agentName);
    this.research = new Research(
      cfg.research,
      researchClient,
      this.store,
      this.web,
      this.memory,
      (job) => this.deliver(job),
      cfg.agentName,
      this.clockwork,
    );
    this.schedule = new Scheduler(
      new ScheduleStore(cfg.dataDir),
      cfg.timeZone,
      5 * 60 * 1000,
      (entry) => this.deliverScheduled(entry),
    );
  }

  register(adapter: ChatAdapter): void {
    this.adapters.set(adapter.name, adapter);
  }

  /** Run once at boot, after the adapters are registered. */
  recover(): void {
    for (const job of this.research.recover()) this.deliver(job);
    // A resume that was queued when the last process died.
    for (const pending of this.handoffs.all()) if (!pending.capped) this.queueResume(pending);
    this.schedule.start();
  }

  onMessage(adapter: ChatAdapter, message: Incoming): void {
    const target: ReplyTarget = {
      adapter: adapter.name,
      conversationId: message.conversationId,
      replyRef: message.replyRef,
    };
    this.turns.push(target.conversationId, () => this.answer(target, message));
  }

  /** Resolves when no turn is queued and no research is running. */
  async idle(): Promise<void> {
    // A turn can start research and a settling job queues a delivery turn, so
    // drain both until neither has anything left.
    while (this.research.busy || this.turns.busy) {
      await this.research.idle();
      await this.turns.drain();
    }
  }

  /** Close what the service holds open besides the adapters. */
  async stop(): Promise<void> {
    this.schedule.stop();
    await this.live.close();
    await this.clockwork?.close();
  }

  /** Answer a message from a person. */
  private async answer(target: ReplyTarget, message: Incoming): Promise<void> {
    const started = Date.now();
    this.record(target, message.senderName, message.text, new Date(started));
    const recent = this.recent.text(target.conversationId);
    const [prefetch, routing] = await Promise.all([
      this.memory.prefetch(message.text),
      routeMessage(this.cfg.jev, this.cfg.openrouterKey, message.text, recent),
    ]);
    this.recent.add(target.conversationId, message.senderName, message.text);

    const framed = frameMessage({
      senderName: message.senderName,
      text: message.text,
      memories: prefetch.memories,
      routing,
      now: new Date(),
      timeZone: this.cfg.timeZone,
      channelNote: message.channelNote,
    });
    // A task waiting to resume: show this turn its note. A queued resume stays
    // queued behind this turn; a note stopped at the limit is used up here.
    const conversationId = target.conversationId;
    this.chain.delete(conversationId);
    this.handoffs.restart(conversationId);
    const pending = this.handoffs.pending(conversationId);
    if (pending?.capped) this.handoffs.clear(conversationId);
    const input = pending ? `${frameInterrupted(pending)}\n\n${framed}` : framed;
    const extra = pending && !pending.capped ? handoffTools(() => this.handoffs.clear(conversationId)) : ([] as const);
    await this.respond(target, input, new Date(started), extra, pending?.text, {
      kind: 'message',
      interrupted: pending?.id,
      prepMs: Date.now() - started,
      recallMs: prefetch.ms,
      memories: prefetch.memories.length,
      recallError: prefetch.error,
      jevMs: routing.ms,
      route: routing.route,
      routeBound: routing.bound || undefined,
      jevPicked: routing.picked,
      jevConfidence: routing.confidence,
      jevError: routing.error,
    }, undefined, { routing, text: message.text, recent });
  }

  /** Hand a settled research job to the front model to relay. */
  private deliver(job: Job): void {
    this.turns.push(job.conversationId, async () => {
      const sent = await this.respond(job, frameJobResult(job, this.cfg.ownerName), new Date(), [], undefined, { kind: 'job-result', job: job.id });
      if (sent) this.research.markDelivered(job);
    });
  }

  /** Fire a scheduled task: queue a normal turn with the stored target. */
  deliverScheduled(entry: Schedule): void {
    if (!this.adapters.has(entry.target.adapter)) {
      log.info('schedule skipped: adapter not active', {
        id: entry.id,
        name: entry.name,
        adapter: entry.target.adapter,
      });
      return;
    }
    const firedAt = formatNow(new Date(), this.cfg.timeZone);
    const input = `[Scheduled task ${entry.name}, fired ${firedAt}] ${entry.prompt}`;
    this.turns.push(entry.target.conversationId, async () => {
      await this.respond(entry.target, input, new Date(), [], undefined, { kind: 'schedule', id: entry.id, name: entry.name });
    });
  }

  /** Queue the turn that carries a task on from its handoff note. */
  private queueResume(pending: Pending): void {
    const { conversationId } = pending.target;
    this.turns.push(conversationId, async () => {
      // Cancelled, or replaced by a newer note, while this waited its turn.
      const current = this.handoffs.pending(conversationId);
      if (current?.id !== pending.id) return;
      this.handoffs.clear(conversationId);
      this.chain.set(conversationId, { resume: current.resume, step: nextStep(current.text), stalled: current.stalled ?? 0, work: current.work });
      const input = frameResume(current, this.cfg.handoff.maxResumes, this.cfg.ownerName);
      await this.respond(current.target, input, new Date(), [], current.text, { kind: 'resume', handoff: current.id, resume: current.resume }, current);
    });
  }

  /**
   * A run ended in a handoff note. Save it, clear the conversation, and queue
   * the resume, or tell the owner when the chain of resumes is stopped.
   * `copied` is true when the note is the one the run started from.
   */
  private async handOff(
    target: ReplyTarget,
    note: string,
    copied: boolean,
    reason: StopReason,
    record: TurnRecord,
    send: (text: string) => Promise<void>,
  ): Promise<void> {
    const { conversationId } = target;
    const at = new Date();
    const before = this.chain.get(conversationId);
    const checking = this.cfg.handoff.stallNotes > 0;
    // Read at every handoff, the first of a chain included: the next one
    // compares against it.
    const work = checking ? await this.machine?.workState() : undefined;
    const { stalled, fields } = checking
      ? await countStall({
          before,
          step: nextStep(note),
          copied,
          probed: this.machine !== null,
          work,
          threshold: SAME_PROBLEM,
          judge: (previous, next) => sameProblem(this.cfg.jev, this.cfg.openrouterKey, previous, next),
        })
      : { stalled: 0, fields: {} };
    Object.assign(record, fields);
    const pending = this.handoffs.save(target, note, reason, before?.resume ?? 0, at, stalled, work);
    const archived = this.store.retire(conversationId, `handoff-${stamp(at)}`);
    Object.assign(record, {
      handoff: pending.id,
      handoffReason: pending.reason,
      handoffChars: note.length,
      nextResume: pending.resume,
      capped: pending.capped || undefined,
      stopped: pending.stopped,
      archived,
    });
    if (pending.capped) {
      this.chain.delete(conversationId);
      await send(frameCapped(pending, this.cfg.handoff.maxResumes));
    } else {
      this.queueResume(pending);
    }
  }

  /**
   * Run the front model on `input` and post its reply. Never throws: a failure
   * is reported to the user and logged. Returns whether the turn was dealt
   * with: a message was posted, or the task was handed off to a resume turn.
   * `asOf` is when the turn began: search_history sees nothing later. `from`
   * is the handoff note the input carries, when the turn starts from one, and
   * `resuming` is that note's record when the turn is its automatic resume.
   * `routed` is a message from a person as Jev routed it: when the route
   * binds, the tools it rules out are refused and its first step is taken.
   */
  private async respond(
    target: ReplyTarget,
    input: string,
    asOf: Date,
    extraTools: ReturnType<typeof handoffTools> | readonly [],
    from: string | undefined,
    record: TurnRecord,
    resuming?: Pending,
    routed?: Routed,
  ): Promise<boolean> {
    const started = Date.now();
    record.conversationId = target.conversationId;
    const adapter = this.adapters.get(target.adapter);
    if (!adapter) {
      log.error('turn has no adapter to reply through', { ...record, adapter: target.adapter });
      return false;
    }
    const send = async (text: string): Promise<void> => {
      await adapter.send(target.conversationId, text, target.replyRef);
      this.record(target, botSpeaker(this.cfg), text, new Date());
    };
    // Every turn starts here, whatever queued it: a message, a research result,
    // a schedule, an automatic resume. Skill files and the persona that changed
    // since the last turn are loaded now, and this run keeps what it gets here
    // to its end, the requests for a handoff note included.
    const live = this.live.begin();
    if (live.skillsReloaded) record.skillsReloaded = true;
    if (live.personaReloaded) record.personaReloaded = true;
    const stopTyping = adapter.typing(target.conversationId, target.replyRef);
    let sent = false;
    // Set once a handoff has begun, so a failure inside it is not handed off again.
    let handingOff = false;
    // What this run has added to the conversation, as the SDK last saved it.
    // The SDK's first save is made before the run's input is added, so its
    // length is where this run starts.
    let base: number | undefined;
    let added: unknown[] = [];
    const stored = this.store.state(target.conversationId, (compaction) => {
      // The first read is the one the run is built on; later ones are the SDK polling.
      if (record.historyItems !== undefined) return;
      Object.assign(record, {
        historyItems: compaction.items,
        historyChars: compaction.chars,
        historyDropped: compaction.dropped || undefined,
        historyClipped: compaction.clipped || undefined,
        historyEmptied: compaction.emptied || undefined,
      });
    });
    const state: typeof stored = {
      load: stored.load,
      save: async (s) => {
        const messages = Array.isArray(s.messages) ? (s.messages as unknown[]) : [];
        base ??= messages.length;
        added = messages.slice(base);
        await stored.save(s);
      },
    };
    const request = {
      ...modelFields(this.cfg.front, 'throughput'),
      instructions: live.loaded.instructions,
      tools: [...this.tools(target, asOf, live.loaded.tools), ...extraTools],
      state,
      maxOutputTokens: this.cfg.front.maxOutputTokens,
      sessionId: target.conversationId.slice(0, 256),
    };
    // Clockwork: what this turn's model calls spent, posted once at its end.
    // Every front callModel gets its own generation tracker, whose ids are
    // merged here; a turn that failed still records.
    const cw = {
      rounds: 0,
      inputTokens: 0,
      cachedTokens: 0,
      outputTokens: 0,
      cost: undefined as number | undefined,
      durationMs: 0,
      generationIds: [] as string[],
    };
    // The part of cw that a Clockwork job already took call by call
    // (recordCall): the turn's record() posts only the rest.
    const toJob = { rounds: 0, inputTokens: 0, cachedTokens: 0, outputTokens: 0, cost: 0, durationMs: 0, ids: new Set<string>() };
    const onCall = (call: CallUsage): void => {
      if (!this.clockwork?.recordCall(target.adapter, target.conversationId, this.cfg.front.model, call)) return;
      toJob.rounds += 1;
      toJob.inputTokens += call.inputTokens;
      toJob.cachedTokens += call.cachedTokens;
      toJob.outputTokens += call.outputTokens;
      toJob.cost += call.cost ?? 0;
      toJob.durationMs += call.durationMs;
      if (call.generationId !== undefined) toJob.ids.add(call.generationId);
    };
    const addCalls = (u: Usage, ids: readonly string[], ms: number): void => {
      cw.rounds += u.rounds;
      cw.inputTokens += u.inputTokens;
      cw.cachedTokens += u.cachedTokens;
      cw.outputTokens += u.outputTokens;
      if (u.cost !== undefined) cw.cost = (cw.cost ?? 0) + u.cost;
      cw.durationMs += ms;
      for (const id of ids) if (!cw.generationIds.includes(id)) cw.generationIds.push(id);
    };
    // The main run, kept so a turn that dies mid-run can still have its usage
    // read: getUsage() never rejects.
    let mainRun: Parameters<typeof finish>[0] | undefined;
    let mainIds: readonly string[] = [];
    // Whether the main run's usage is already in cw: the try block adds it
    // after finish; the catch must not add it a second time when it did.
    let mainUsageAdded = false;
    const mainAt = Date.now();
    // One more request on the same conversation, made the way the SDK makes
    // the final one of a run that hit a limit: the tools stay in the request
    // and may not be called.
    const ask = async (directive: string): Promise<string> => {
      const t = generationTracker(Boolean(this.cfg.front.baseUrl), onCall);
      const at = Date.now();
      const again = callModel(this.client, {
        ...request,
        input: directive,
        toolChoice: 'none',
        stopWhen: maxSteps(1),
        allowFinalResponse: false,
        hooks: t.hooks,
      });
      const { text, usage } = await finish(again);
      addCalls(usage, t.ids, Date.now() - at);
      return text;
    };
    const post = async (message: string): Promise<void> => {
      await send(message);
      this.recent.add(target.conversationId, botSpeaker(this.cfg), message);
    };
    const budget = this.handoffs.enabled
      ? new Budget({
          maxSteps: this.cfg.front.maxSteps,
          inputTokens: this.cfg.handoff.inputTokens,
          items: this.cfg.handoff.items,
        })
      : undefined;
    try {
      const t = generationTracker(Boolean(this.cfg.front.baseUrl), onCall);
      if (adapter.working) {
        // An adapter that speaks says a holding line when the work starts.
        t.hooks.on('PreToolUse', {
          handler: () => {
            try {
              adapter.working?.(target.conversationId, target.replyRef);
            } catch (e) {
              log.warn('adapter.working failed', { adapter: target.adapter, error: errText(e) });
            }
          },
        });
      }
      // Jev's route, when it binds: a tool the route rules out is refused
      // when the model calls it, and so is every tool ahead of the route's
      // first step. Nothing is asked of the request itself. A forced tool
      // choice would do it in one round, but llama-server rejects the form
      // the Responses API gives it (HTTP 400, b12973), and the tools and the
      // cached prompt prefix stay the same on every route this way.
      const ran = new Set<string>();
      if (routed?.routing.bound) {
        t.hooks.on('PreToolUse', {
          handler: ({ toolName }) => {
            const why = refusal(routed.routing, toolName, ran);
            if (!why) {
              ran.add(toolName);
              return;
            }
            record.routeRefused = [...((record.routeRefused as string[] | undefined) ?? []), toolName];
            return { block: why };
          },
        });
      }
      const run = callModel(this.client, {
        ...request,
        input,
        stopWhen: budget ? budget.stopWhen : maxSteps(this.cfg.front.maxSteps),
        hooks: t.hooks,
        // What the model is asked for when a limit stops it mid-task.
        ...(budget ? { allowFinalResponse: handoffDirective(this.cfg.ownerName, from !== undefined) } : {}),
      });
      mainRun = run;
      mainIds = t.ids;
      const { text, usage } = await finish(run);
      addCalls(usage, t.ids, Date.now() - mainAt);
      mainUsageAdded = true;
      Object.assign(record, usage, { modelMs: Date.now() - started, emptyReply: !text || undefined });

      if (budget?.handedOff(usage.rounds) && text) {
        const retryStarted = Date.now();
        const settled = await settleNote(from, text, ask);
        if (settled.retried) {
          Object.assign(record, {
            noteRetried: true,
            noteCopied: settled.copied || undefined,
            noteRetryMs: Date.now() - retryStarted,
            noteRetryError: settled.error,
          });
        }
        handingOff = true;
        await this.handOff(target, settled.note, settled.copied, budget.reason!, record, post);
        return (sent = true);
      }

      let reply = text || EMPTY_REPLY;
      // A bound route whose first step the model never took: the code takes
      // it. start_research is the only first step a route has; another would
      // need its own way of being taken here.
      const first = routed ? firstTool(routed.routing) : null;
      if (routed && first && !ran.has(first)) {
        const job = this.research.start(target, routed.text, routed.recent);
        Object.assign(record, { routeForced: first, routeForcedJob: job.id });
        reply = (await ask(frameResearchStarted(job, this.cfg.ownerName))) || EMPTY_REPLY;
      }
      await send(reply);
      sent = true;
      this.recent.add(target.conversationId, botSpeaker(this.cfg), reply);
      record.replyChars = reply.length;
    } catch (e) {
      record.error = errText(e);
      // A run that died still spent something; getUsage() never rejects. A
      // failure after the run finished (a send that rejects) has its usage
      // already added above and must not count it twice.
      if (mainRun && !mainUsageAdded) {
        const u = await mainRun.getUsage();
        addCalls(
          { rounds: u.modelCalls, inputTokens: u.inputTokens, cachedTokens: u.cachedTokens, outputTokens: u.outputTokens, cost: u.cost },
          mainIds,
          Date.now() - mainAt,
        );
      }
      const calls = callsMade(added, input);
      record.toolCallsBeforeError = calls.length;
      if (!sent && !handingOff && this.handoffs.enabled && calls.length > 0) {
        // Tools have run: the task is worth carrying on. See handoff.ts.
        sent = await this.handOffError(target, ask, input, from, calls, record, post).then(
          () => true,
          (handoffError) => {
            record.errorHandoffError = errText(handoffError);
            return false;
          },
        );
      }
      let kept = '';
      if (!sent && !handingOff && resuming && calls.length === 0) {
        // A resume that failed before it did anything: keep its note for the owner.
        record.parked = this.handoffs.park(resuming).id;
        this.chain.delete(target.conversationId);
        kept = PARKED;
      }
      if (!sent) {
        sent = await send(`I hit an error and could not finish that: ${errText(e).slice(0, ERROR_CHARS)}${kept}`).then(
          () => true,
          (sendError) => {
            record.sendError = errText(sendError);
            return false;
          },
        );
      }
    } finally {
      stopTyping();
      live.end();
      record.totalMs = Date.now() - started + (typeof record.prepMs === 'number' ? record.prepMs : 0);
      (record.error ? log.error : log.info)('turn', record);
      // A turn that made no model call records nothing. Recording must never
      // break a turn, so even a thrown error is only a log line.
      // Calls a job took one by one (onCall) are left out here, so none is
      // counted twice; what remains goes wherever record() sends it.
      const rest = {
        rounds: Math.max(0, cw.rounds - toJob.rounds),
        inputTokens: Math.max(0, cw.inputTokens - toJob.inputTokens),
        cachedTokens: Math.max(0, cw.cachedTokens - toJob.cachedTokens),
        outputTokens: Math.max(0, cw.outputTokens - toJob.outputTokens),
        durationMs: Math.max(0, cw.durationMs - toJob.durationMs),
        cost: cw.cost === undefined ? undefined : Math.max(0, cw.cost - toJob.cost),
        generationIds: cw.generationIds.filter((id) => !toJob.ids.has(id)),
      };
      if (this.clockwork && rest.rounds > 0) {
        try {
          this.clockwork.record({
            conversationId: target.conversationId,
            adapter: target.adapter,
            model: this.cfg.front.model,
            endedAt: new Date(),
            durationMs: rest.durationMs,
            rounds: rest.rounds,
            inputTokens: rest.inputTokens,
            cachedTokens: rest.cachedTokens,
            outputTokens: rest.outputTokens,
            cost: rest.cost,
            generationIds: rest.generationIds,
          } satisfies TurnUsage);
        } catch (e) {
          log.error('clockwork: record failed', { error: errText(e) });
        }
      }
    }
    return sent;
  }

  /**
   * A model request failed after this run's tools had run. Ask the model once
   * for a handoff note; if that fails too, write one from the tool calls the
   * run made. Then hand off as at a limit, with reason `error`.
   */
  private async handOffError(
    target: ReplyTarget,
    ask: (directive: string) => Promise<string>,
    input: string,
    from: string | undefined,
    calls: readonly MadeCall[],
    record: TurnRecord,
    post: (text: string) => Promise<void>,
  ): Promise<void> {
    const started = Date.now();
    let note = '';
    try {
      note = await ask(handoffDirective(this.cfg.ownerName, from !== undefined, true));
    } catch (e) {
      record.errorNoteError = errText(e);
    }
    const byModel = note !== '';
    if (!byModel) note = hostNote({ from, input, calls, error: String(record.error), owner: this.cfg.ownerName });
    Object.assign(record, { errorNote: byModel ? 'model' : 'host', errorNoteMs: Date.now() - started });
    await this.handOff(target, note, byModel && from !== undefined && copied(from, note), 'error', record, post);
  }

  /** Add a line to the permanent transcript: something a person said, or something Gwen sent. */
  private record(target: ReplyTarget, speaker: string, text: string, at: Date): void {
    this.transcript.append({
      t: at.toISOString(),
      adapter: target.adapter,
      conversation: target.conversationId,
      speaker,
      text,
    });
  }

  private tools(target: ReplyTarget, asOf: Date, skills: ReturnType<typeof skillTools>) {
    return [
      ...this.web,
      ...this.sandbox,
      ...skills,
      ...researchTools(this.research, target),
      ...memoryTools(this.memory, this.cfg.ownerName, target.conversationId, this.cfg.agentName),
      ...historyTools(this.transcript, {
        ownerName: this.cfg.ownerName,
        timeZone: this.cfg.timeZone,
        platforms: this.cfg.adapters,
        asOf,
      }),
      ...(this.memory.enabled ? libraryTools(this.memory) : []),
      ...scheduleTools(this.schedule, target, this.cfg.timeZone),
      ...this.groupTools(),
      ...this.ownerTools(target),
      ...(this.clockwork ? jobTools(this.clockwork, target.adapter, target.conversationId, this.cfg.front.model) : []),
    ] as const;
  }

  /** group_post, when the telegram adapter runs with a group configured. */
  private groupTools(): ReturnType<typeof groupTools> | readonly [] {
    const adapter = this.adapters.get('telegram');
    const groupId = this.cfg.telegram?.groupId;
    if (!adapter?.groupPost || groupId === null || groupId === undefined) return [];
    const target: ReplyTarget = { adapter: 'telegram', conversationId: `telegram:${groupId}`, replyRef: { chatId: groupId } };
    return groupTools(async (text) => {
      await adapter.groupPost!(text);
      this.record(target, botSpeaker(this.cfg), text, new Date());
      this.recent.add(target.conversationId, botSpeaker(this.cfg), text);
    });
  }

  /**
   * tell_<owner>, when the telegram adapter can reach the owner's private chat
   * and this turn is not already that chat.
   */
  private ownerTools(turn: ReplyTarget): ReturnType<typeof ownerTools> | readonly [] {
    const adapter = this.adapters.get('telegram');
    if (!adapter?.ownerPost) return [];
    if (adapter.ownerConversation?.() === turn.conversationId) return [];
    return ownerTools(this.cfg.ownerName, async (text) => {
      const conversationId = await adapter.ownerPost!(text);
      const target: ReplyTarget = { adapter: 'telegram', conversationId, replyRef: null };
      this.record(target, botSpeaker(this.cfg), text, new Date());
      this.recent.add(conversationId, botSpeaker(this.cfg), text);
    });
  }
}
