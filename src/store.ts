import { mkdirSync, readFileSync, writeFileSync, renameSync, existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import {
  createInitialState,
  serializeConversationState,
  deserializeConversationState,
} from '@openrouter/agent';
import type { ConversationState, StateAccessor } from '@openrouter/agent';
import type { ReplyTarget } from './adapters/types.js';
import type { HistoryConfig } from './config.js';
import type { Usage } from './openrouter.js';
import { log, errText } from './log.js';

// Plain files on a volume. One writer (this process), small objects, and the
// data has to be readable with `cat` when something goes wrong. Writes go to a
// temp file and are renamed into place so a crash never leaves half a file.

export function safe(id: string): string {
  return id.replace(/[^A-Za-z0-9_.-]/g, '_');
}

export function writeAtomic(path: string, body: string): void {
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, body);
  renameSync(tmp, path);
}

export type JobStatus = 'running' | 'done' | 'failed';

export interface Job extends ReplyTarget {
  id: string;
  question: string;
  context: string;
  status: JobStatus;
  createdAt: string;
  finishedAt?: string;
  report?: string;
  error?: string;
  delivered: boolean;
  usage?: Usage;
  /** Set when the report is to be filed in the library under this topic. */
  libraryTopic?: string;
  /** How the filing went, once the job has finished: the topic tag, or the error. */
  library?: { filedAs: string } | { error: string };
}

/** History is trimmed to this many items, cut at a user message. */
export const MAX_ITEMS = 80;

/**
 * When a conversation goes over a limit it is cut down to this fraction of it,
 * not to just under it. A cut moves the start of the history, and a prompt
 * cache holds only an unchanged prefix: trimming to just under the limit made
 * every later turn cut again, so no turn ever reused the last one's prefix
 * (measured 2026-12-11 on the local model: 8k of 45k tokens cached, 26 s a
 * turn, against 2.5 s with the prefix intact). Cutting deeper keeps the start
 * still for many turns.
 */
export const TRIM_TO = 0.6;

/** The limits a stored conversation is held to when no others are given. */
export const DEFAULT_HISTORY: HistoryConfig = { maxChars: 120_000, maxResultChars: 20_000 };

/** What compact did to a conversation, for the turn log. */
export interface Compaction {
  /** Items and characters handed to the run. */
  items: number;
  chars: number;
  /** Items dropped from the start. */
  dropped: number;
  /** Tool results cut to their start and end. */
  clipped: number;
  /** Tool results replaced by a one-line marker because the newest turn alone was over the size limit. */
  emptied: number;
}

export class Store {
  private convDir: string;
  private jobDir: string;

  constructor(
    private dataDir: string,
    private history: HistoryConfig = DEFAULT_HISTORY,
  ) {
    this.convDir = join(dataDir, 'conversations');
    this.jobDir = join(dataDir, 'jobs');
    mkdirSync(this.convDir, { recursive: true });
    mkdirSync(this.jobDir, { recursive: true });
  }

  /**
   * A conversation's state for the SDK. It is compacted every time it is
   * read, and `onLoad`, when given, is told what that did. The SDK saves what
   * it was handed plus what the run adds, so a compaction reaches the file at
   * the run's first save.
   */
  state(conversationId: string, onLoad?: (compaction: Compaction) => void): StateAccessor {
    const path = join(this.convDir, `${safe(conversationId)}.json`);
    return {
      load: async (): Promise<ConversationState | null> => {
        if (!existsSync(path)) {
          onLoad?.({ items: 0, chars: 0, dropped: 0, clipped: 0, emptied: 0 });
          return createInitialState(conversationId);
        }
        try {
          const s = deserializeConversationState(readFileSync(path, 'utf8'));
          const { state, ...compaction } = compact(s, this.history);
          onLoad?.(compaction);
          return state;
        } catch (e) {
          // An unreadable history must not stop Gwen answering. Keep the bad
          // file for inspection and start the conversation again.
          log.error('conversation state unreadable, starting fresh', { conversationId, error: errText(e) });
          renameSync(path, `${path}.corrupt-${Date.now()}`);
          return createInitialState(conversationId);
        }
      },
      save: async (s: ConversationState): Promise<void> => {
        writeAtomic(path, serializeConversationState(s));
      },
    };
  }

  /**
   * Move a conversation's state out of the way so its next turn starts from
   * nothing. Returns where it went, or undefined when there was none.
   */
  retire(conversationId: string, label: string): string | undefined {
    const from = join(this.convDir, `${safe(conversationId)}.json`);
    if (!existsSync(from)) return undefined;
    const dir = join(this.dataDir, 'backup');
    mkdirSync(dir, { recursive: true });
    const to = join(dir, `${safe(conversationId)}.${label}.json`);
    renameSync(from, to);
    return to;
  }

  /** Every stored conversation as parsed JSON, unreadable files skipped. For the transcript backfill. */
  rawConversations(): unknown[] {
    return readdirSync(this.convDir)
      .filter((f) => f.endsWith('.json'))
      .flatMap((f) => {
        try {
          return [JSON.parse(readFileSync(join(this.convDir, f), 'utf8')) as unknown];
        } catch {
          return [];
        }
      });
  }

  saveJob(job: Job): void {
    writeAtomic(join(this.jobDir, `${safe(job.id)}.json`), JSON.stringify(job, null, 2));
  }

  listJobs(): Job[] {
    return readdirSync(this.jobDir)
      .filter((f) => f.endsWith('.json'))
      .map((f) => JSON.parse(readFileSync(join(this.jobDir, f), 'utf8')) as Job)
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }
}

/** One history item, as far as compaction reads it. */
interface Item {
  role?: string;
  type?: string;
  callId?: string;
  name?: string;
  output?: unknown;
}

/** Room kept for the marker inside a clipped result, so the result ends up no longer than the limit. */
const MARKER_ROOM = 300;

const EMPTIED =
  '[This result was dropped from the stored conversation to keep it within its size limit. Make the call again if you need it.]';

/**
 * A stored tool result cut to its start and its end, with a marker between
 * them that says so and how to get the rest. No longer than `max`, so a
 * result that was cut once is not cut again.
 */
export function clipStored(output: string, max: number, tool: string): string {
  if (max <= 0 || output.length <= max) return output;
  const keep = Math.max(max - MARKER_ROOM, 0);
  const head = Math.ceil(keep / 2);
  const tail = keep - head;
  const again = tool === 'load_skill' ? 'Call load_skill again to read the skill in full.' : `Call ${tool || 'the tool'} again if you need the rest.`;
  const marker = `\n[... ${output.length - keep} of this result's ${output.length} characters were dropped from the stored conversation to save room. ${again} ...]\n`.slice(0, MARKER_ROOM);
  return output.slice(0, head) + marker + (tail > 0 ? output.slice(-tail) : '');
}

function size(item: unknown): number {
  return (JSON.stringify(item) ?? '').length;
}

/**
 * Bound a stored conversation before a run is handed it. In order:
 *
 *   1. A tool result longer than `maxResultChars` is cut to its start and
 *      end. The run that made the call saw all of it; later turns do not need
 *      to carry it.
 *   2. Items are dropped from the start until at most MAX_ITEMS items and
 *      `maxChars` characters are left. The cut is always at a user message,
 *      so the kept history never starts with an orphaned tool result or half
 *      a tool round, and the newest user message is never dropped.
 *   3. When the newest user message and what followed it are over `maxChars`
 *      by themselves, tool results after it are replaced by a one-line
 *      marker, oldest first, until it fits. Calls and their results stay
 *      paired. Arguments and text are left alone, so a turn made of very long
 *      tool calls can still be over.
 *
 * A limit of 0 is off. A history with no user message is left whole.
 */
export function compact(s: ConversationState, limits: HistoryConfig = DEFAULT_HISTORY): Compaction & { state: ConversationState } {
  const all = s.messages as unknown as Item[];
  if (!Array.isArray(all)) return { state: s, items: 0, chars: 0, dropped: 0, clipped: 0, emptied: 0 };

  let clipped = 0;
  const tools = new Map<string, string>();
  let items = all.map((item) => {
    if (item?.type === 'function_call' && item.callId) tools.set(item.callId, item.name ?? '');
    if (item?.type !== 'function_call_output' || typeof item.output !== 'string') return item;
    const output = clipStored(item.output, limits.maxResultChars, tools.get(item.callId ?? '') ?? '');
    if (output === item.output) return item;
    clipped++;
    return { ...item, output };
  });

  const sizes = items.map(size);
  let chars = sizes.reduce((sum, n) => sum + n, 0);
  const users = items.flatMap((item, i) => (item?.role === 'user' ? [i] : []));
  const fits = (from: number, left: number) => items.length - from <= MAX_ITEMS && (limits.maxChars <= 0 || left <= limits.maxChars);
  const roomy = (from: number, left: number) =>
    items.length - from <= MAX_ITEMS * TRIM_TO && (limits.maxChars <= 0 || left <= limits.maxChars * TRIM_TO);
  let cut = 0;
  if (!fits(0, chars) && users.length > 0) {
    // The first user message from which what is left is down to TRIM_TO of the
    // limits; failing that the first from which it fits at all; or else the newest.
    let left = chars;
    let at = 0;
    cut = users[users.length - 1]!;
    let fitting: number | undefined;
    for (const user of users) {
      while (at < user) left -= sizes[at++]!;
      if (fitting === undefined && fits(user, left)) fitting = user;
      if (roomy(user, left)) {
        fitting = user;
        break;
      }
    }
    if (fitting !== undefined) cut = fitting;
    left = chars;
    at = 0;
    while (at < cut) left -= sizes[at++]!;
    chars = left;
    items = items.slice(cut);
    sizes.splice(0, cut);
  }

  let emptied = 0;
  if (limits.maxChars > 0 && chars > limits.maxChars) {
    const emptiedSize = size(EMPTIED);
    for (let i = 0; i < items.length && chars > limits.maxChars; i++) {
      const item = items[i]!;
      if (item?.type !== 'function_call_output' || typeof item.output !== 'string' || item.output.length <= EMPTIED.length) continue;
      chars -= size(item.output) - emptiedSize;
      items[i] = { ...item, output: EMPTIED };
      emptied++;
    }
  }

  const state = cut === 0 && clipped === 0 && emptied === 0 ? s : { ...s, messages: items as unknown as ConversationState['messages'] };
  return { state, items: items.length, chars, dropped: cut, clipped, emptied };
}

/** A stored conversation held to the default limits. */
export function trim(s: ConversationState): ConversationState {
  return compact(s).state;
}
