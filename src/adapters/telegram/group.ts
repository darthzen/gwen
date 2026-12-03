// Who may speak to the bot in its one Telegram group, which messages it
// answers, and the guard that keeps two bots from talking to each other
// forever. Pure: the adapter supplies the facts about each message and acts
// on the verdict, so every rule here is tested without a network.
//
// The rules, as built:
//   - Only the owner and the configured peer bots are heard. Everyone else is ignored.
//   - The owner is answered when the message is addressed to this bot
//     (addressedToMe below, or a reply to one of its messages). Anything else
//     the owner says is kept as context for the next answered message.
//   - A peer is answered only when it @mentions this bot or replies to one of
//     its messages; otherwise it, too, is context.
//   - Loop guard: after `maxTurns` peer messages answered since the owner last
//     posted in the group, peers are not answered until the owner posts again.
//     The first message that trips it says so (`notice`), once per streak.
//   - At most one answer to the same peer per `minIntervalMs`.
//   - A message id is handled once.

export interface GroupMessage {
  messageId: number;
  isOwner: boolean;
  isPeer: boolean;
  /** The sender's user id when it is a peer. */
  peerId: number;
  text: string;
  /** The adapter's judgement: an @mention, or for the owner any form of addressedToMe. */
  mentionsMe: boolean;
  repliesToMe: boolean;
}

export type Verdict =
  | { kind: 'ignore'; why: 'duplicate' | 'stranger' }
  | { kind: 'context' }
  | { kind: 'answer' }
  | { kind: 'tripped'; notice: boolean; turns: number }
  | { kind: 'rate-limited' };

export interface GateOptions {
  maxTurns: number;
  minIntervalMs: number;
  now?: () => number;
  /** How many unanswered lines are kept as context. */
  contextLines?: number;
  /** How many message ids are remembered for dedup. */
  seenIds?: number;
}

const CONTEXT_LINES = 20;
const SEEN_IDS = 500;

/**
 * Whether an owner's group message is meant for this bot: it @mentions the
 * bot's username, opens with the bot's name ("Gwen, ..." or "Gwen: ..."), or
 * is addressed to everyone (@all, @everyone, @both, or a message that opens
 * with "everyone" or "both"). A reply to the bot's message counts too; the
 * adapter checks that separately.
 */
export function addressedToMe(text: string, me: { username: string; agentName: string }): boolean {
  const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  if (new RegExp(`@${escape(me.username)}(?![A-Za-z0-9_])`, 'i').test(text)) return true;
  if (new RegExp(`^\\s*${escape(me.agentName)}(?![\\p{L}\\p{N}])`, 'iu').test(text)) return true;
  if (/(^|\s)@(all|everyone|both)(?![A-Za-z0-9_])/i.test(text)) return true;
  return /^\s*(everyone|both)(?![\p{L}\p{N}])/iu.test(text);
}

export class GroupGate {
  private peerTurns = 0;
  private noticed = false;
  private lastAnswer = new Map<number, number>();
  private seen: number[] = [];
  private seenSet = new Set<number>();
  private context: string[] = [];
  private now: () => number;

  constructor(private opts: GateOptions) {
    this.now = opts.now ?? Date.now;
  }

  decide(m: GroupMessage): Verdict {
    if (this.seenSet.has(m.messageId)) return { kind: 'ignore', why: 'duplicate' };
    this.seenSet.add(m.messageId);
    this.seen.push(m.messageId);
    if (this.seen.length > (this.opts.seenIds ?? SEEN_IDS)) this.seenSet.delete(this.seen.shift()!);

    if (m.isOwner) {
      this.peerTurns = 0;
      this.noticed = false;
      return m.mentionsMe || m.repliesToMe ? { kind: 'answer' } : { kind: 'context' };
    }
    if (!m.isPeer) return { kind: 'ignore', why: 'stranger' };
    if (!m.mentionsMe && !m.repliesToMe) return { kind: 'context' };
    if (this.peerTurns >= this.opts.maxTurns) {
      const notice = !this.noticed;
      this.noticed = true;
      return { kind: 'tripped', notice, turns: this.peerTurns };
    }
    const now = this.now();
    const last = this.lastAnswer.get(m.peerId);
    if (last !== undefined && now - last < this.opts.minIntervalMs) return { kind: 'rate-limited' };
    this.lastAnswer.set(m.peerId, now);
    this.peerTurns += 1;
    return { kind: 'answer' };
  }

  /** Keep a line the bot heard but did not answer. */
  remember(line: string): void {
    this.context.push(line);
    const max = this.opts.contextLines ?? CONTEXT_LINES;
    if (this.context.length > max) this.context.splice(0, this.context.length - max);
  }

  /** The kept lines, oldest first; the store is emptied. */
  takeContext(): string[] {
    const lines = this.context;
    this.context = [];
    return lines;
  }
}
