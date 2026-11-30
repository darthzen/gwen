import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import type { ReplyTarget } from './adapters/types.js';
import type { HandoffConfig } from './config.js';
import { safe, writeAtomic } from './store.js';

// Handoff, clear, resume. A task that outgrows one run would otherwise end at
// the step limit with whatever the model had to say, and nothing would carry
// it on. Instead the host watches the run's budget, and when a limit is
// reached with tool calls still coming:
//
//   budget stop ─> model writes a handoff note (tools off)
//               ─> note saved, conversation state archived and cleared
//               ─> a resume turn is queued with the note as its input
//
// The host enforces all of it. The model is never asked to notice its own
// limits; it is only asked to write the note.
//
// Two things end a chain of resumes and hand the task back to the owner: the
// limit on resumes in a row, and a stall. A stall is several notes in a row
// whose first next step is the same unsolved problem (judged by Jev, see
// sameProblem in jev.ts) written by runs that left no new commit on Gwen's
// machine (see workState in sandbox.ts). Without it a task stuck on one bug
// runs every resume it is allowed, each a full run, before anyone is told.
//
// A note is the model's account and can be wrong in one known way: with the
// last note at the top of its context, the model copies it. A copied note is
// asked for once more (settleNote), and one that is still a copy counts
// neither for nor against a stall: it says nothing about the work.

export type StopReason = 'steps' | 'tokens' | 'items';

/** What ended a chain of automatic resumes. */
export type StopCause = 'resumes' | 'stalled';

/** How much of a next step is compared and shown. */
const STEP_CHARS = 400;

/**
 * The first step under the note's "Next" heading: what the next run will start
 * on. Empty when the note has no such heading, which turns stall detection off
 * for that note.
 */
export function nextStep(note: string): string {
  const section = /^(?:\*\*|#+ )?Next\b[^\n]*\n([\s\S]*?)(?=^(?:\*\*|#+ )?(?:Task|Done|State|Open)\b|$(?![\s\S]))/m.exec(note)?.[1] ?? '';
  const item = /^\s*(?:\d+[.)]|[-*])\s*(.+)/m.exec(section)?.[1] ?? section.trim();
  return item.slice(0, STEP_CHARS);
}

const HEADING = /^(?:\*\*|#+ )?(Task|Done|State|Next|Open)\b/;

/** Text with every run of whitespace made one space, for comparing notes. */
export function normalise(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

/** One section of a note, heading line included, normalised. Empty when the note has no such heading. */
export function section(note: string, name: 'Task' | 'Done' | 'State' | 'Next' | 'Open'): string {
  const lines: string[] = [];
  let inside = false;
  for (const line of note.split('\n')) {
    const heading = HEADING.exec(line)?.[1];
    if (heading) inside = heading === name;
    if (inside) lines.push(line);
  }
  return normalise(lines.join('\n'));
}

/**
 * Whether `note` is the note its run started from, written out again: the
 * same text, or the same "Done" and "Next" sections. Whitespace is ignored.
 */
export function copied(previous: string, note: string): boolean {
  if (normalise(previous) === normalise(note)) return true;
  const done = section(note, 'Done');
  const next = section(note, 'Next');
  return done !== '' && next !== '' && done === section(previous, 'Done') && next === section(previous, 'Next');
}

/** What the model is told when the note it wrote is the note its run started from. */
export function copiedNoteDirective(): string {
  return [
    'The note you just wrote is unchanged from the note this turn started with. This turn did work after that note was written, and your note does not show it.',
    'Write the handoff note again, under the same headings. "Done" must include what this turn did. "Next" must start with the first thing that is not yet done.',
    'Tools are still not available. Write only the note. Keep it under 600 words.',
  ].join('\n\n');
}

export interface SettledNote {
  /** The note to save. */
  note: string;
  /** True when the model was asked for the note a second time. */
  retried: boolean;
  /** True when the note that is kept is a copy of the one the run started from. */
  copied: boolean;
  /** Why the second request produced nothing, when it did not. */
  error?: string;
}

/**
 * Reject a copied note once. `from` is the note the run started from, if it
 * started from one; `ask` makes one more tool-less request with the given
 * directive and returns the model's text. A second copy, an empty answer or a
 * failed request keeps what there is: the task must still be carried on.
 */
export async function settleNote(from: string | undefined, note: string, ask: (directive: string) => Promise<string>): Promise<SettledNote> {
  if (from === undefined || !copied(from, note)) return { note, retried: false, copied: false };
  try {
    const second = (await ask(copiedNoteDirective())).trim();
    if (!second) return { note, retried: true, copied: true, error: 'empty' };
    return { note: second, retried: true, copied: copied(from, second) };
  } catch (e) {
    return { note, retried: true, copied: true, error: e instanceof Error ? e.message : String(e) };
  }
}

/** What the note before this one left behind for the stall check. */
export interface Checkpoint {
  /** Its first next step. */
  step: string;
  /** Notes in a row, ending with it, that counted towards a stall. */
  stalled: number;
  /** The work state on Gwen's machine when it was written, if that was read. */
  work?: string;
}

/** What is known at a handoff, for the stall check. */
export interface StallCheck {
  /** Undefined for the first note of a chain. */
  before: Checkpoint | undefined;
  /** This note's first next step. */
  step: string;
  /** This note is a copy of the one before it, even after being asked for again. */
  copied: boolean;
  /** False when there is no machine to read a work state from. */
  probed: boolean;
  /** The work state now. Undefined when it was not read, or reading it failed. */
  work: string | undefined;
  /** At or above this probability two steps are the same unsolved problem. */
  threshold: number;
  /** Jev's reading of two next steps. Asked only when nothing else settles it. */
  judge: (previous: string, next: string) => Promise<{ same: number; ms: number; error?: string }>;
}

/**
 * How many notes in a row, this one included, count towards a stall, and
 * what to put in the turn log about it.
 *
 * A note counts only when both hold: its first next step is the same unsolved
 * problem as the note before it, and the run that wrote it left the work
 * state as it found it. Either reading failing counts as progress: an outage
 * must not stop a healthy task. With no machine there is no work state, and
 * the next step decides alone.
 *
 * A copied note is no evidence either way, so the count stays where it was.
 */
export async function countStall(check: StallCheck): Promise<{ stalled: number; fields: Record<string, unknown> }> {
  const { before, step } = check;
  if (!before) return { stalled: 0, fields: {} };
  if (check.copied) return { stalled: before.stalled, fields: { stalled: before.stalled } };
  const workMoved = check.probed ? !check.work || !before.work || check.work !== before.work : undefined;
  if (workMoved) return { stalled: 0, fields: { workMoved, stalled: 0 } };
  if (!before.step || !step) return { stalled: 0, fields: { workMoved } };
  const progress = await check.judge(before.step, step);
  const stalled = progress.same >= check.threshold ? before.stalled + 1 : 0;
  return { stalled, fields: { workMoved, sameProblem: progress.same, stalled, stallMs: progress.ms, stallError: progress.error } };
}

/** The part of an SDK step the budget reads. */
interface Step {
  text?: string;
  toolCalls?: readonly unknown[];
  toolResults?: readonly unknown[];
  usage?: { inputTokens?: number } | null;
}

/** Watches one run and stops it at the first limit reached. */
export class Budget {
  /** Set when a limit stopped the run. */
  reason?: StopReason;
  private stepsAtStop = 0;

  constructor(private limits: { maxSteps: number; inputTokens: number; items: number }) {}

  /** The run's stop condition. A limit of 0 is off. */
  stopWhen = ({ steps }: { steps: readonly unknown[] }): boolean => {
    const reason = this.check(steps as readonly Step[]);
    if (!reason) return false;
    this.reason = reason;
    this.stepsAtStop = steps.length;
    return true;
  };

  private check(steps: readonly Step[]): StopReason | undefined {
    const { maxSteps, inputTokens, items } = this.limits;
    if (steps.length >= maxSteps) return 'steps';
    // The newest round's prompt size is the context in use; the run's total
    // is a sum over rounds and says nothing about how full the context is.
    const last = steps[steps.length - 1]?.usage?.inputTokens ?? 0;
    if (inputTokens > 0 && last >= inputTokens) return 'tokens';
    if (items > 0 && itemsAdded(steps) >= items) return 'items';
    return undefined;
  }

  /**
   * Whether the run ended on the forced, tool-less final request, so its text
   * is a handoff note and not a reply. The stop condition sees only finished
   * tool rounds. When it fires, the model's next response is already in hand:
   * if that response is plain text the run ends there (rounds = steps + 1);
   * if it calls tools, they run and the SDK makes one more request with the
   * handoff directive (rounds = steps + 2).
   */
  handedOff(rounds: number): boolean {
    return this.reason !== undefined && rounds >= this.stepsAtStop + 2;
  }
}

/** History items this run has added: its input, then each round's text, calls and results. */
export function itemsAdded(steps: readonly Step[]): number {
  return steps.reduce(
    (sum, step) => sum + (step.text ? 1 : 0) + (step.toolCalls?.length ?? 0) + (step.toolResults?.length ?? 0),
    1,
  );
}

/**
 * What the model is told on the final, tool-less request of a run that hit a
 * limit. `resumed` is true when the run itself began from a handoff note:
 * that note is then at the top of the conversation, and the model has to be
 * told not to hand it back.
 */
export function handoffDirective(owner: string, resumed = false): string {
  return [
    'You have reached a resource limit for this turn, and tools are no longer available. Do not attempt to call any more tools.',
    'Your conversation history is about to be cleared. You will continue this task in a fresh turn, and the note you write now is the only thing you will have. Write that handoff note to yourself, in plain text, under these headings:',
    `Task: what ${owner} asked for, in their words where the wording matters, and what done looks like.`,
    'Done: what is finished, and what you verified.',
    'State: the exact name of everything you will need again: branches, file paths, directories, commands, URLs, job ids. Files in the sandbox survive; your memory of this conversation does not.',
    'Next: the next concrete step, then the steps after it, in order.',
    `Open: anything unresolved, and anything that needs ${owner}.`,
    ...(resumed
      ? [
          'The handoff note at the top of this conversation was written before this turn started. It has nothing in it that this turn did. Do not copy it. Write what is true now: "Done" includes what this turn finished, and "Next" starts with the first thing that is not yet done.',
        ]
      : []),
    'Write only the note. Keep it under 600 words.',
  ].join('\n\n');
}

/** A handoff waiting to be picked up. */
export interface Pending {
  id: string;
  target: ReplyTarget;
  /** Which automatic resume in a row this one is, from 1. */
  resume: number;
  /** True when the chain was stopped: nothing is queued, a person has to continue it. */
  capped: boolean;
  /** Why it was stopped, when it was: the resume limit, or a stall. */
  stopped?: StopCause;
  /** Notes in a row, ending with this one, that counted towards a stall. See countStall. */
  stalled: number;
  /** The work state on Gwen's machine when the note was written, if it was read. */
  work?: string;
  reason: StopReason;
  text: string;
  at: string;
}

/** Input of the turn that resumes a task from its note. */
export function frameResume(pending: Pending, maxResumes: number, owner: string): string {
  return `[Automatic resume ${pending.resume} of ${maxResumes}. You ran out of room on a task and wrote the handoff note below; your earlier conversation was cleared. Continue the task from the note. ${owner} has not been told about this and has not sent a new message. When the task is finished, reply with the result for ${owner}: that reply is the only part of this they will see.${stuckWarning(pending, owner)}]\n\n${pending.text}`;
}

/** Added to a resume whose note starts on the problem the note before it started on. */
function stuckWarning(pending: Pending, owner: string): string {
  if (!pending.stalled) return '';
  return ` Your last run ended on the same unsolved problem it began with. If the first step below is that problem again, do not attack it another way: reply to ${owner} now with what you tried, what each attempt printed, and what you think is wrong.`;
}

/** Put in front of a person's message that arrives while a handoff is waiting. */
export function frameInterrupted(pending: Pending): string {
  const next = pending.capped
    ? 'You had reached the limit on automatic resumes and stopped. Answer the message below. Continue the task from the note only if it asks you to.'
    : 'You will continue the task automatically right after this turn. Answer the message below first. If it tells you to stop the task or changes what the task is, call cancel_resume.';
  return `[You ran out of room on a task and wrote the handoff note below; your earlier conversation was cleared. ${next}]\n\n${pending.text}\n\n[End of handoff note]`;
}

/** What the owner is told when the resume limit stops a task. */
export function frameCapped(pending: Pending, maxResumes: number): string {
  if (pending.stopped === 'stalled') {
    return `I stopped this task: ${pending.stalled + 1} runs in a row ended on the same unsolved problem, so more of the same was not going to finish it. Where it stands:\n\n${pending.text}\n\nTell me to continue, or tell me what to try instead.`;
  }
  return `I stopped this task after ${maxResumes} automatic resumes without finishing it. Where it stands:\n\n${pending.text}\n\nTell me to continue and I will pick it up from here.`;
}

/**
 * Handoff notes on disk, one waiting note per conversation.
 *
 *   <conversation>.md            the latest note, for reading
 *   <conversation>.<time>.md     every note ever written
 *   <conversation>.pending.json  the note waiting to be resumed, if any
 */
export class Handoffs {
  private dir: string;

  constructor(dataDir: string, private cfg: HandoffConfig) {
    this.dir = join(dataDir, 'handoffs');
    mkdirSync(this.dir, { recursive: true });
  }

  get enabled(): boolean {
    return this.cfg.maxResumes > 0;
  }

  /**
   * Record a new note. `resumesSoFar` is how many automatic resumes in a row
   * led here; `stalled` is how many notes in a row, this one included, counted
   * towards a stall; `work` is the work state on Gwen's machine now.
   */
  save(target: ReplyTarget, text: string, reason: StopReason, resumesSoFar: number, at = new Date(), stalled = 0, work?: string): Pending {
    const resume = resumesSoFar + 1;
    const stopped: StopCause | undefined =
      this.cfg.stallNotes > 0 && stalled >= this.cfg.stallNotes ? 'stalled' : resume > this.cfg.maxResumes ? 'resumes' : undefined;
    const pending: Pending = {
      id: `h-${randomUUID().slice(0, 8)}`,
      target,
      resume,
      capped: stopped !== undefined,
      ...(stopped ? { stopped } : {}),
      stalled,
      ...(work ? { work } : {}),
      reason,
      text,
      at: at.toISOString(),
    };
    const name = safe(target.conversationId);
    writeAtomic(join(this.dir, `${name}.md`), `${text}\n`);
    writeAtomic(join(this.dir, `${name}.${stamp(at)}.md`), `${text}\n`);
    this.write(pending);
    return pending;
  }

  pending(conversationId: string): Pending | undefined {
    const path = this.path(conversationId);
    if (!existsSync(path)) return undefined;
    try {
      return JSON.parse(readFileSync(path, 'utf8')) as Pending;
    } catch {
      return undefined;
    }
  }

  /** A person spoke: the count of resumes in a row starts again. */
  restart(conversationId: string): void {
    const pending = this.pending(conversationId);
    if (pending && !pending.capped && (pending.resume !== 1 || pending.stalled)) this.write({ ...pending, resume: 1, stalled: 0 });
  }

  clear(conversationId: string): void {
    rmSync(this.path(conversationId), { force: true });
  }

  /** Every waiting note. For re-queuing resumes after a restart. */
  all(): Pending[] {
    return readdirSync(this.dir)
      .filter((f) => f.endsWith('.pending.json'))
      .flatMap((f) => {
        try {
          return [JSON.parse(readFileSync(join(this.dir, f), 'utf8')) as Pending];
        } catch {
          return [];
        }
      });
  }

  private write(pending: Pending): void {
    writeAtomic(this.path(pending.target.conversationId), JSON.stringify(pending, null, 2));
  }

  private path(conversationId: string): string {
    return join(this.dir, `${safe(conversationId)}.pending.json`);
  }
}

/** A timestamp that is safe in a file name and sorts by time. */
export function stamp(at: Date): string {
  return at.toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
}
