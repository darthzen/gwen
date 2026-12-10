// The boundary that keeps Gwen portable. The core knows nothing about Buzz,
// Nostr, or any other chat platform: it receives Incoming messages and calls
// send(). A new platform is a new file in this directory.

/** Where a reply goes. JSON-serialisable, so a background job can keep it on disk. */
export interface ReplyTarget {
  /** Name of the adapter that owns the conversation. */
  adapter: string;
  /** Stable id for the conversation, prefixed with the adapter name. */
  conversationId: string;
  /**
   * Opaque routing data the adapter needs to answer in the right place
   * (thread, channel). Only the adapter that produced it reads it.
   */
  replyRef: unknown;
}

export interface Incoming {
  conversationId: string;
  replyRef: unknown;
  text: string;
  senderName: string;
  /** Set when the sender is a peer bot, not the owner. Chat commands are never run for it. */
  fromPeer?: boolean;
  /**
   * The bare command when the message is one (`/profile`), for adapters whose
   * `text` carries a prefix. Absent means `text` is read as it is.
   */
  command?: string;
  /**
   * How this message arrived, when the model needs to know to answer well
   * (spoken aloud, say). Shown to it as the `channel:` line of the context block.
   */
  channelNote?: string;
}

export interface ChatAdapter {
  readonly name: string;
  start(onMessage: (m: Incoming) => void): Promise<void>;
  send(conversationId: string, text: string, replyRef: unknown): Promise<void>;
  /** Show a typing indicator until the returned function is called. */
  typing(conversationId: string, replyRef: unknown): () => void;
  stop(): Promise<void>;
  /** Only for adapters that say something while she works: the turn's model has just called a tool. */
  working?(conversationId: string, replyRef: unknown): void;
  /** Only for adapters with a shared group: post there unprompted, e.g. to announce an action. */
  groupPost?(text: string): Promise<void>;
  /**
   * Only for adapters where the owner has a private chat: message the owner
   * there unprompted. Resolves to the conversation the message went to.
   */
  ownerPost?(text: string): Promise<string>;
  /** The owner's private conversation, when the adapter knows it yet. */
  ownerConversation?(): string | undefined;
  /** Only for adapters whose input can run out: resolves when it has. */
  ended?(): Promise<void>;
}
