import { timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { VoiceConfig } from '../config.js';
import { errText, log } from '../log.js';
import type { ChatAdapter, Incoming } from './types.js';

// The voice adapter: a spoken interface (the talking avatar) to the same agent
// the chat platforms reach. It is not a second bot. A spoken turn runs in the
// owner's private conversation, so what was said aloud and what was typed are
// one history, one memory and one queue.
//
//   POST /turn   Authorization: Bearer <GWEN_VOICE_TOKEN>   {"text": "..."}
//
// answers with newline-delimited JSON, one object per line, as it happens:
//   {"type":"holding","text":"Let me check."}   nothing was said yet and either the first tool call
//                                               began, or the turn has been silent for holdAfterMs
//   {"type":"say","text":"..."}                 something to speak
//   {"type":"done"}                             the turn is over
//
// Anything sent when nobody is listening any more (the caller hung up, a
// research result arrives later, the process restarted) goes to the owner's
// private chat instead: the same entity, on the interface that is still there.

/** The adapter that knows the owner's private chat. */
export interface OwnerLink {
  ownerConversation?(): string | undefined;
  ownerPost?(text: string): Promise<string>;
}

interface VoiceReplyRef {
  turn: number;
}

interface OpenTurn {
  res: ServerResponse;
  /** Something has been spoken in this turn. */
  said: boolean;
  /** Fires the holding line for a turn that stays silent without calling a tool. */
  timer?: NodeJS.Timeout;
}

/** The conversation a spoken turn uses when no chat adapter knows the owner's. */
export const VOICE_CONVERSATION = 'voice:owner';

const MAX_BODY_BYTES = 16 * 1024;

export function voiceNote(ownerName: string): string {
  return [
    `spoken aloud through the voice avatar. ${ownerName} said this and will hear your reply; they do not read it.`,
    'Answer in one to three short sentences of plain speech: no lists, links, markup, ids or symbols.',
    'When the full answer is long, say the bottom line and offer to send the rest to the chat.',
  ].join(' ');
}

export class VoiceAdapter implements ChatAdapter {
  readonly name = 'voice';
  private server: Server | undefined;
  private turns = new Map<number, OpenTurn>();
  private nextTurn = 1;
  private nextLine = 0;
  private nextThinking = 0;
  private link: OwnerLink | undefined;

  constructor(
    private cfg: VoiceConfig,
    private ownerName: string,
  ) {}

  /** Tie spoken turns to the owner's private chat on another adapter. */
  linkOwner(link: OwnerLink | undefined): void {
    this.link = link;
  }

  /** The port the server listens on, once started. */
  get port(): number | undefined {
    const at = this.server?.address();
    return at && typeof at === 'object' ? (at as AddressInfo).port : undefined;
  }

  async start(onMessage: (m: Incoming) => void): Promise<void> {
    const server = createServer((req, res) => {
      this.handle(req, res, onMessage).catch((e: unknown) => {
        log.error('voice: request failed', { error: errText(e) });
        if (!res.headersSent) reply(res, 500, { error: 'internal error' });
        else res.end();
      });
    });
    this.server = server;
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(this.cfg.port, () => resolve());
    });
    log.info('voice: listening', { port: this.port, tiedTo: this.link?.ownerConversation?.() ?? VOICE_CONVERSATION });
  }

  private async handle(req: IncomingMessage, res: ServerResponse, onMessage: (m: Incoming) => void): Promise<void> {
    const path = (req.url ?? '').split('?')[0];
    if (req.method === 'GET' && path === '/healthz') return reply(res, 200, { ok: true });
    if (req.method !== 'POST' || path !== '/turn') return reply(res, 404, { error: 'not found' });
    if (!this.authorized(req)) return reply(res, 401, { error: 'unauthorized' });
    const body = await readBody(req);
    if (body === undefined) return reply(res, 413, { error: 'body too large' });
    let text = '';
    try {
      const parsed = JSON.parse(body) as { text?: unknown };
      if (typeof parsed.text === 'string') text = parsed.text.trim();
    } catch {
      return reply(res, 400, { error: 'body must be JSON' });
    }
    if (!text) return reply(res, 400, { error: 'text is required' });

    const turn = this.nextTurn++;
    res.writeHead(200, {
      'content-type': 'application/x-ndjson; charset=utf-8',
      'cache-control': 'no-cache',
      'x-accel-buffering': 'no',
    });
    res.flushHeaders();
    const open: OpenTurn = { res, said: false };
    // A turn with no tool call can still take seconds (recall, routing, one long
    // model call), and silence that long reads as a dead line.
    if (this.cfg.holdAfterMs > 0 && this.cfg.thinkingLines.length > 0) {
      open.timer = setTimeout(() => {
        if (open.said) return;
        open.said = true;
        write(res, { type: 'holding', text: this.cfg.thinkingLines[this.nextThinking++ % this.cfg.thinkingLines.length] });
      }, this.cfg.holdAfterMs);
    }
    this.turns.set(turn, open);
    res.on('close', () => {
      clearTimeout(open.timer);
      this.turns.delete(turn);
    });
    onMessage({
      conversationId: this.link?.ownerConversation?.() ?? VOICE_CONVERSATION,
      replyRef: { turn } satisfies VoiceReplyRef,
      text,
      senderName: this.ownerName,
      channelNote: voiceNote(this.ownerName),
    });
  }

  private authorized(req: IncomingMessage): boolean {
    const given = Buffer.from((req.headers.authorization ?? '').replace(/^Bearer\s+/i, ''));
    const want = Buffer.from(this.cfg.token);
    return given.length === want.length && timingSafeEqual(given, want);
  }

  private open(replyRef: unknown): OpenTurn | undefined {
    const turn = (replyRef as VoiceReplyRef | null)?.turn;
    return turn === undefined ? undefined : this.turns.get(turn);
  }

  async send(_conversationId: string, text: string, replyRef: unknown): Promise<void> {
    const open = this.open(replyRef);
    if (open) {
      open.said = true;
      clearTimeout(open.timer);
      write(open.res, { type: 'say', text });
      return;
    }
    if (!this.link?.ownerPost) throw new Error('voice: nobody is listening and there is no private chat to send this to');
    await this.link.ownerPost(text);
  }

  /** The first tool call of a turn: say a holding line, once, unless she has already spoken. */
  working(_conversationId: string, replyRef: unknown): void {
    const open = this.open(replyRef);
    if (!open || open.said || this.cfg.holdingLines.length === 0) return;
    open.said = true;
    clearTimeout(open.timer);
    write(open.res, { type: 'holding', text: this.cfg.holdingLines[this.nextLine++ % this.cfg.holdingLines.length] });
  }

  /** Nothing to show while she works; the returned function closes the turn's stream. */
  typing(_conversationId: string, replyRef: unknown): () => void {
    return () => {
      const turn = (replyRef as VoiceReplyRef | null)?.turn;
      const open = this.open(replyRef);
      if (!open || turn === undefined) return;
      this.turns.delete(turn);
      clearTimeout(open.timer);
      write(open.res, { type: 'done' });
      open.res.end();
    };
  }

  async stop(): Promise<void> {
    for (const open of this.turns.values()) {
      clearTimeout(open.timer);
      open.res.end();
    }
    this.turns.clear();
    const server = this.server;
    if (!server) return;
    this.server = undefined;
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

function write(res: ServerResponse, event: Record<string, unknown>): void {
  if (!res.writableEnded) res.write(`${JSON.stringify(event)}\n`);
}

function reply(res: ServerResponse, status: number, body: Record<string, unknown>): void {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}

async function readBody(req: IncomingMessage): Promise<string | undefined> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY_BYTES) return undefined;
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks).toString('utf8');
}
