import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ClockworkConfig } from './clockwork.js';

// All configuration comes from the environment and is read once, here. Every
// setting has its name, default and validation on one line of loadConfig.

/** Reasoning efforts OpenRouter accepts. */
export const EFFORTS = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const;
export type Effort = (typeof EFFORTS)[number];

/** Whose memory a fact belongs to: the owner's, or Gwen's own working notes. */
export const MEMORY_SCOPES = ['user', 'self'] as const;
export type MemoryScope = (typeof MEMORY_SCOPES)[number];

export interface ModelConfig {
  /** A model slug, or `@preset/<name>` to take routing rules from the OpenRouter dashboard. */
  model: string;
  /**
   * Reasoning effort sent with every request. Undefined sends none, which
   * leaves reasoning to the preset: a value in the request wins over the
   * preset's own, so a preset can only manage it when nothing is sent.
   */
  effort?: Effort;
  /** Upper bound on model rounds in one run. */
  maxSteps: number;
  /**
   * Upper bound on the tokens of one model round: the reply, or a tool call
   * with its arguments. Unset sends no limit. A round that hits it is cut
   * off, so it has to fit the largest file Gwen writes in one tool call.
   */
  maxOutputTokens?: number;
  /**
   * Where the model is served. Empty means OpenRouter. Set to the `/v1` address
   * of a self-hosted llama-server to run this model there instead; `model` is
   * then that server's model name.
   */
  baseUrl: string;
  /** Sent to a self-hosted server that wants a key. Unused on OpenRouter. */
  apiKey: string;
  /** Sampling temperature. Unset leaves it to the model, preset or server. */
  temperature?: number;
  /** The longest one model request may take from being sent to its last byte. */
  requestTimeoutMs: number;
  /**
   * The longest a self-hosted server may send nothing: before the first byte,
   * which is where it processes the prompt, and between any two bytes after
   * it. 0 is off, and only `requestTimeoutMs` applies. Unused on OpenRouter.
   */
  idleTimeoutMs: number;
}

/** What one conversation may keep between turns. See compact in src/store.ts. */
export interface HistoryConfig {
  /** Size of the stored conversation, in characters of its JSON. 0 is off. */
  maxChars: number;
  /** Size of one stored tool result. A longer one is cut to its start and end. 0 is off. */
  maxResultChars: number;
}

/** Automatic handoff, clear and resume of a front-model task that outgrows one run. See src/handoff.ts. */
export interface HandoffConfig {
  /** Automatic resumes in a row before Gwen stops and reports. 0 turns handoff off. */
  maxResumes: number;
  /** Stop and report when this many handoff notes in a row carry on the same unsolved problem. 0 is off. */
  stallNotes: number;
  /** Hand off when one round's prompt reaches this many tokens. 0 is off. */
  inputTokens: number;
  /** Hand off when one run has added this many history items. 0 is off. */
  items: number;
}

export interface ResearchConfig extends ModelConfig {
  timeoutMs: number;
  maxCostUsd: number;
}

export interface JevConfig {
  model: string;
  timeoutMs: number;
  /**
   * At or above this probability Jev's route is enforced by the code; below
   * it the route is advice to the front model. Above 1 nothing is enforced.
   */
  bindConfidence: number;
}

export interface MemoryConfig {
  url: string;
  /** Empty disables memory. */
  key: string;
  /** The Hindsight bank behind each scope. The only place scope maps to a bank. */
  banks: Record<MemoryScope, string>;
  /** The bank that holds reference material. Searched on request only, never before a turn. */
  libraryBank: string;
  /** Budget for the recall that runs before every turn. */
  prefetchTimeoutMs: number;
  prefetchMaxTokens: number;
}

export interface WebConfig {
  searxngUrl: string;
  firecrawlUrl: string;
}

export interface McpConfig {
  /** How long one call to an MCP tool may take before Gwen gives up on it. */
  callTimeoutMs: number;
}

export interface SandboxConfig {
  /** Empty disables the sandbox tool. */
  host: string;
  port: number;
  user: string;
  /** Contents of the private key file. */
  privateKey: string;
  /** Pinned host key as `SHA256:...`. Empty accepts any host key. */
  hostKey: string;
}

export interface BuzzConfig {
  relayUrl: string;
  privateKey: string;
  ownerPubkey: string;
}

export interface VoiceConfig {
  port: number;
  /** Bearer token a caller must present. */
  token: string;
  /** Said, in turn, when a spoken turn starts calling tools before she has answered. Empty says nothing. */
  holdingLines: string[];
  /** A turn silent this long, tool call or not, gets a line from thinkingLines. 0 turns it off. */
  holdAfterMs: number;
  thinkingLines: string[];
}

export interface TelegramConfig {
  /** The bot's token from @BotFather. */
  token: string;
  /** The one person Gwen answers: a numeric user id, or a username without the @. */
  owner: string;
  /** The one group chat she takes part in (TELEGRAM_GROUP_ID), or null for private chat only. */
  groupId: number | null;
  /** Numeric user ids of peer bots that may speak to her in the group (TELEGRAM_PEERS). */
  peers: number[];
  /** Peer messages she answers in a row before the owner must post again (TELEGRAM_PEER_MAX_TURNS). */
  peerMaxTurns: number;
  /** Shortest gap between two answers to the same peer (TELEGRAM_PEER_MIN_INTERVAL_MS). */
  peerMinIntervalMs: number;
}

/** A Telegram chat or user id: an integer, negative for a group. */
function telegramId(name: string, raw: string): number {
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value === 0) throw new Error(`${name} must be a numeric Telegram id, got ${JSON.stringify(raw)}`);
  return value;
}

export interface Config {
  openrouterKey: string;
  front: ModelConfig;
  history: HistoryConfig;
  handoff: HandoffConfig;
  research: ResearchConfig;
  jev: JevConfig;
  memory: MemoryConfig;
  web: WebConfig;
  mcp: McpConfig;
  /** Present only when GWEN_SANDBOX_HOST is set. */
  sandbox: SandboxConfig | null;
  dataDir: string;
  /**
   * WP-01: where the model profiles live. `dir` is GWEN_PROFILES_DIR, empty when the
   * switch is not configured at all; `file` is the one-line selector naming the
   * active profile; `drainMs` is how long a profile switch waits for a turn in
   * progress before restarting anyway.
   */
  profiles: { dir: string; file: string; drainMs: number };
  /** Directory of skill files (see src/skills.ts). Empty means no skills. */
  skillsDir: string;
  /** The persona as read at start. src/reload.ts reads the file again when it changes. */
  persona: string;
  /** The file `persona` came from. */
  personaFile: string;
  /** Pick up a changed skills directory or persona file at the start of the next turn. */
  hotReload: boolean;
  ownerName: string;
  /** The bot's own name, from GWEN_AGENT_NAME; the speaker label in transcripts and history. */
  agentName: string;
  /** IANA zone the owner lives in. Dates in search_history are read and shown in it. */
  timeZone: string;
  adapters: string[];
  /** Present only when the buzz adapter is enabled. */
  buzz: BuzzConfig | null;
  /** Present only when the telegram adapter is enabled. */
  telegram: TelegramConfig | null;
  /** Present only when the voice adapter is enabled. */
  voice: VoiceConfig | null;
  /** Present only when both CLOCKWORK_URL and CLOCKWORK_TOKEN are set and non-blank. */
  clockwork: ClockworkConfig | null;
}

function text(name: string, fallback?: string): string {
  const value = process.env[name]?.trim();
  if (value) return value;
  if (fallback !== undefined) return fallback;
  throw new Error(`missing required environment variable ${name}`);
}

function number(name: string, fallback: number): number {
  const raw = text(name, '');
  if (raw === '') return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value)) throw new Error(`${name} must be a number, got ${JSON.stringify(raw)}`);
  return value;
}

function positive(name: string, fallback: number): number {
  const value = number(name, fallback);
  if (value <= 0) throw new Error(`${name} must be greater than 0, got ${value}`);
  return value;
}

/** 0, which turns the setting off, or a number of at least `min`. */
function offOrAtLeast(name: string, fallback: number, min: number): number {
  const value = number(name, fallback);
  if (value !== 0 && value < min) throw new Error(`${name} must be 0 (off) or at least ${min}, got ${value}`);
  return value;
}

/** A setting that is on or off. */
function onOff(name: string, fallback: boolean): boolean {
  const on = ['1', 'true', 'on', 'yes'];
  const off = ['0', 'false', 'off', 'no'];
  const value = text(name, fallback ? 'on' : 'off').toLowerCase();
  if (on.includes(value)) return true;
  if (off.includes(value)) return false;
  throw new Error(`${name} must be one of ${[...on, ...off].join(', ')}; got ${JSON.stringify(value)}`);
}

function optionalNumber(name: string): number | undefined {
  return text(name, '') === '' ? undefined : number(name, 0);
}

function oneOf<T extends string>(name: string, allowed: readonly T[], fallback: T): T {
  const value = text(name, fallback);
  if ((allowed as readonly string[]).includes(value)) return value as T;
  throw new Error(`${name} must be one of ${allowed.join(', ')}; got ${JSON.stringify(value)}`);
}

/**
 * A model's reasoning effort. A model named as a preset sends none unless the
 * variable is set, so the preset's reasoning setting applies; any other model
 * gets the fallback.
 */
function effortFor(name: string, model: string, fallback: Effort): Effort | undefined {
  if (model.startsWith('@preset/') && !process.env[name]?.trim()) return undefined;
  return oneOf(name, EFFORTS, fallback);
}

/** Clockwork is on only with both an address and a token; a blank one is off. */
function clockworkConfig(): ClockworkConfig | null {
  const url = text('CLOCKWORK_URL', '');
  const token = text('CLOCKWORK_TOKEN', '');
  if (url === '' || token === '') return null;
  return { url, token, project: text('CLOCKWORK_PROJECT', 'AGENTS') };
}

function list(name: string, fallback: string): string[] {
  return text(name, fallback).split(',').map((item) => item.trim()).filter(Boolean);
}

function timeZone(name: string, fallback: string): string {
  const value = text(name, fallback);
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: value });
  } catch {
    throw new Error(`${name} must be an IANA time zone such as America/Chicago; got ${JSON.stringify(value)}`);
  }
  return value;
}

export function loadConfig(): Config {
  // No default: the persona lives outside this repo. See persona/README.txt.
  const personaFile = text('GWEN_PERSONA_FILE');
  const dataDir = text('GWEN_DATA_DIR', './data');
  const adapters = list('GWEN_ADAPTERS', 'cli');
  const sandboxHost = text('GWEN_SANDBOX_HOST', '');
  const frontModel = text('GWEN_FRONT_MODEL', '@preset/gwen-front');
  const researchModel = text('GWEN_RESEARCH_MODEL', 'google/gemini-4-hydrogen');
  return {
    openrouterKey: text('OPENROUTER_API_KEY'),
    front: {
      model: frontModel,
      effort: effortFor('GWEN_FRONT_EFFORT', frontModel, 'none'),
      maxSteps: number('GWEN_FRONT_MAX_STEPS', 8),
      maxOutputTokens: number('GWEN_FRONT_MAX_OUTPUT_TOKENS', 8192),
      baseUrl: text('GWEN_FRONT_BASE_URL', ''),
      apiKey: text('GWEN_FRONT_API_KEY', ''),
      temperature: optionalNumber('GWEN_FRONT_TEMPERATURE'),
      requestTimeoutMs: positive('GWEN_FRONT_TIMEOUT_MS', 90_000),
      idleTimeoutMs: offOrAtLeast('GWEN_FRONT_IDLE_TIMEOUT_MS', 0, 1),
    },
    history: {
      maxChars: offOrAtLeast('GWEN_HISTORY_MAX_CHARS', 120_000, 10_000),
      maxResultChars: offOrAtLeast('GWEN_HISTORY_MAX_RESULT_CHARS', 20_000, 1_000),
    },
    handoff: {
      maxResumes: number('GWEN_MAX_RESUMES', 10),
      stallNotes: number('GWEN_STALL_NOTES', 2),
      inputTokens: number('GWEN_HANDOFF_INPUT_TOKENS', 180_000),
      items: number('GWEN_HANDOFF_ITEMS', 80),
    },
    research: {
      model: researchModel,
      effort: effortFor('GWEN_RESEARCH_EFFORT', researchModel, 'low'),
      maxSteps: number('GWEN_RESEARCH_MAX_STEPS', 24),
      baseUrl: text('GWEN_RESEARCH_BASE_URL', ''),
      apiKey: text('GWEN_RESEARCH_API_KEY', ''),
      temperature: optionalNumber('GWEN_RESEARCH_TEMPERATURE'),
      requestTimeoutMs: positive('GWEN_RESEARCH_REQUEST_TIMEOUT_MS', 90_000),
      idleTimeoutMs: offOrAtLeast('GWEN_RESEARCH_IDLE_TIMEOUT_MS', 0, 1),
      timeoutMs: number('GWEN_RESEARCH_TIMEOUT_MS', 10 * 60_000),
      maxCostUsd: number('GWEN_RESEARCH_MAX_COST_USD', 0.75),
    },
    jev: {
      model: text('GWEN_JEV_MODEL', 'typesafe/jev-1.14'),
      timeoutMs: number('GWEN_JEV_TIMEOUT_MS', 2500),
      bindConfidence: number('GWEN_JEV_BIND_CONFIDENCE', 0.75),
    },
    memory: {
      url: text('HINDSIGHT_URL', 'https://api.hindsight.vectorize.io'),
      key: text('HINDSIGHT_API_KEY', ''),
      banks: {
        user: text('GWEN_USER_BANK', 'default'),
        self: text('GWEN_SELF_BANK', 'gwen'),
      },
      libraryBank: text('GWEN_LIBRARY_BANK', 'library'),
      prefetchTimeoutMs: number('GWEN_RECALL_TIMEOUT_MS', 2500),
      prefetchMaxTokens: number('GWEN_RECALL_MAX_TOKENS', 800),
    },
    web: {
      searxngUrl: text('SEARXNG_URL', 'http://searxng.searxng.svc.cluster.local:8080'),
      firecrawlUrl: text('FIRECRAWL_URL', 'http://api.firecrawl.svc.cluster.local:3002'),
    },
    mcp: {
      callTimeoutMs: positive('GWEN_MCP_CALL_TIMEOUT_MS', 120_000),
    },
    sandbox: sandboxHost
      ? {
          host: sandboxHost,
          port: number('GWEN_SANDBOX_PORT', 22),
          user: text('GWEN_SANDBOX_USER', 'gwen'),
          privateKey: readFileSync(text('GWEN_SANDBOX_KEY_FILE'), 'utf8'),
          hostKey: text('GWEN_SANDBOX_HOST_KEY', ''),
        }
      : null,
    dataDir,
    profiles: {
      dir: text('GWEN_PROFILES_DIR', ''),
      file: text('GWEN_PROFILE_FILE', join(dataDir, 'model-profile')),
      drainMs: positive('GWEN_PROFILE_DRAIN_MS', 120_000),
    },
    skillsDir: text('GWEN_SKILLS_DIR', ''),
    persona: readFileSync(personaFile, 'utf8').trim(),
    personaFile,
    hotReload: onOff('GWEN_HOT_RELOAD', true),
    agentName: text('GWEN_AGENT_NAME', 'Gwen'),
    ownerName: text('GWEN_OWNER_NAME', 'Rick'),
    timeZone: timeZone('GWEN_TIMEZONE', 'UTC'),
    adapters,
    buzz: adapters.includes('buzz')
      ? {
          relayUrl: text('BUZZ_RELAY_URL'),
          privateKey: text('BUZZ_PRIVATE_KEY'),
          ownerPubkey: text('BUZZ_OWNER_PUBKEY').toLowerCase(),
        }
      : null,
    telegram: adapters.includes('telegram')
      ? {
          token: text('TELEGRAM_BOT_TOKEN'),
          owner: text('TELEGRAM_OWNER').replace(/^@/, '').toLowerCase(),
          groupId: text('TELEGRAM_GROUP_ID', '') === '' ? null : telegramId('TELEGRAM_GROUP_ID', text('TELEGRAM_GROUP_ID')),
          peers: list('TELEGRAM_PEERS', '').map((id) => telegramId('TELEGRAM_PEERS', id)),
          peerMaxTurns: positive('TELEGRAM_PEER_MAX_TURNS', 6),
          peerMinIntervalMs: number('TELEGRAM_PEER_MIN_INTERVAL_MS', 5_000),
        }
      : null,
    voice: adapters.includes('voice')
      ? {
          port: number('GWEN_VOICE_PORT', 8090),
          token: text('GWEN_VOICE_TOKEN'),
          holdingLines: text('GWEN_VOICE_HOLDING_LINES', 'Let me check.|One moment.|Give me a second.|Let me look.')
            .split('|')
            .map((line) => line.trim())
            .filter(Boolean),
          holdAfterMs: number('GWEN_VOICE_HOLD_AFTER_MS', 2000),
          thinkingLines: text('GWEN_VOICE_THINKING_LINES', 'Hmm, give me a moment.|Let me think.|One second.|Hold on.')
            .split('|')
            .map((line) => line.trim())
            .filter(Boolean),
        }
      : null,
    clockwork: clockworkConfig(),
  };
}
