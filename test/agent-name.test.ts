import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { ModelConfig, Config } from '../src/config.js';
import { loadConfig } from '../src/config.js';
import { createClient } from '../src/openrouter.js';
import { entriesFromState } from '../src/transcript.js';
import { Research } from '../src/research.js';
import { memoryTools } from '../src/tools/memory.js';
import type { Store } from '../src/store.js';
import type { Hindsight } from '../src/memory.js';

// WP-02: GWEN_AGENT_NAME, the bot's own name in every string that names her.
// Config default and override (loadConfig), plus one test per place the brief
// lists that a hardcoded "Gwen" becomes cfg.agentName:
//
//   1. src/gwen.ts, the speaker label for the bot's own turns:
//      - the transcript line written when a reply is sent (line 307,
//        record());
//      - the recent-conversation lines Jev sees (lines 362 and 401,
//        recent.add()).
//      No exported function produces these today. The code job must export
//      `botSpeaker(cfg: Config): string` from src/gwen.ts (or the equivalent
//      single source of truth) and use it in all three places.
//   2. src/transcript.ts, entriesFromState (the backfill speaker label,
//      line 200): tested through the exported function; the code job must
//      add an optional `agentName?: string` parameter, defaulting to 'Gwen'.
//   3. src/openrouter.ts, the OpenRouter appTitle (line 48):
//      tested through the exported createClient(); the code job must add an
//      optional `agentName?: string` parameter, defaulting to 'Gwen'.
//   4. src/research.ts, the restart-error string (line 83) and the library
//      source line (line 135): tested through the exported class; the code
//      job must add `agentName` to the Research constructor (e.g. as an
//      optional last parameter defaulting to 'Gwen').
//   5. src/tools/memory.ts, the retain context (line 21): tested through the
//      exported memoryTools(); the code job must add an optional
//      `agentName?: string` parameter, defaulting to 'Gwen'.
//
// These stay hardcoded (regression guards, brief "These stay as they are"):
// the sandbox tool text in src/tools/sandbox.ts (names the Unix user,
// GWEN_SANDBOX_USER) and the defaults '@preset/gwen-front' and self bank
// 'gwen'.

/** Run `work` with process.env replaced by `env`, then put the real one back. */
function withEnv<T>(env: Record<string, string>, work: () => T): T {
  const saved = process.env;
  try {
    process.env = env as typeof process.env;
    return work();
  } finally {
    process.env = saved;
  }
}

/** The minimal env loadConfig requires, at today's OpenRouter settings. */
function env(overrides: Record<string, string> = {}): Record<string, string> {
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

const dir = () => mkdtempSync(join(tmpdir(), 'gwen-agent-name-'));

// ---- 1. loadConfig: default, empty, override ---------------------------------

test('agentName defaults to Gwen when GWEN_AGENT_NAME is unset', () => {
  const d = dir();
  try {
    assert.equal(withEnv(env(), () => loadConfig().agentName), 'Gwen');
  } finally {
    rmSync(d, { recursive: true, force: true });
  }
});

test('agentName defaults to Gwen when GWEN_AGENT_NAME is empty', () => {
  const d = dir();
  try {
    assert.equal(withEnv(env({ GWEN_AGENT_NAME: '' }), () => loadConfig().agentName), 'Gwen');
  } finally {
    rmSync(d, { recursive: true, force: true });
  }
});

test('agentName follows GWEN_AGENT_NAME', () => {
  const d = dir();
  try {
    assert.equal(withEnv(env({ GWEN_AGENT_NAME: 'Alice' }), () => loadConfig().agentName), 'Alice');
  } finally {
    rmSync(d, { recursive: true, force: true });
  }
});

// ---- 2. the speaker label for the bot's own turns -----------------------------

test('botSpeaker gives the agent name for the bot\'s own turns', async () => {
  const { botSpeaker } = await import('../src/gwen.js');
  const d = dir();
  try {
    const cfg = withEnv(env({ GWEN_AGENT_NAME: 'Alice' }), () => loadConfig());
    assert.equal(cfg.agentName, 'Alice');
    const label = botSpeaker(cfg);
    assert.match(label, /Alice/);
    assert.doesNotMatch(label, /Gwen/);
  } finally {
    rmSync(d, { recursive: true, force: true });
  }
});

// ---- 3. the transcript backfill speaker label (entriesFromState) --------------

const STATE = {
  id: 'telegram:1',
  createdAt: 1763721600000,
  messages: [
    // Framed as the bot stores user turns; unframed ones are skipped by design.
    { role: 'user', content: '<context machine-generated="true">\nnow: 2025-11-21T10:40:00Z UTC\nchannel: telegram\n</context>\n\nRick: hello there' },
    { role: 'assistant', content: [{ type: 'output_text', text: 'hi Rick' }] },
  ],
};

test('entriesFromState labels the bot\'s replies with the agent name', () => {
  const entries = entriesFromState(STATE, 'Alice');
  const replies = entries.filter((e) => e.text === 'hi Rick');
  assert.equal(replies.length, 1, `expected one reply line, got ${entries.length}`);
  assert.equal(replies[0]!.speaker, 'Alice');
  assert.doesNotMatch(entries.map((e) => e.speaker).join(' '), /Gwen/);
});

test('entriesFromState still labels replies Gwen when no name is given', () => {
  const entries = entriesFromState(STATE);
  assert.deepEqual(
    entries.map((e) => [e.speaker, e.text]),
    [
      ['Rick', 'hello there'],
      ['Gwen', 'hi Rick'],
    ],
  );
});

// ---- 4. the OpenRouter appTitle ------------------------------------------------

test('createClient uses the agent name as the OpenRouter appTitle', () => {
  const cfg: ModelConfig = {
    model: '@preset/gwen-front',
    effort: 'none',
    maxSteps: 8,
    maxOutputTokens: 8192,
    baseUrl: '',
    apiKey: '',
    temperature: undefined,
    requestTimeoutMs: 90_000,
    idleTimeoutMs: 0,
  };
  // The SDK keeps the constructor options on _options; appTitle is not a public property.
  const client: { _options: { appTitle?: string } } = createClient('test-key', cfg, undefined, 'Alice') as never;
  assert.equal(client._options.appTitle, 'Alice');
  assert.doesNotMatch(String(client._options.appTitle), /Gwen/);
});

// ---- 5. the research worker strings --------------------------------------------

const RESEARCH_CFG = {
  model: 'google/gemini-4-hydrogen',
  effort: 'low',
  maxSteps: 24,
  maxOutputTokens: 4096,
  baseUrl: '',
  apiKey: '',
  temperature: undefined,
  requestTimeoutMs: 90_000,
  idleTimeoutMs: 0,
  timeoutMs: 10 * 60_000,
  maxCostUsd: 0.75,
} as const;

/** A Store that keeps jobs in memory; Research only saves and lists them. */
class MemoryStore implements Pick<Store, 'saveJob' | 'listJobs'> {
  jobs = new Map<string, unknown>();
  saveJob(job: { id: string }): void {
    this.jobs.set(job.id, job);
  }
  listJobs(): unknown[] {
    return [...this.jobs.values()];
  }
}

function researchWithAlice(): { research: Research; store: MemoryStore } {
  const store = new MemoryStore();
  const memory = { fileInLibrary: async () => 'tag' } as unknown as Hindsight;
  const research = new Research(RESEARCH_CFG, {} as never, store as unknown as Store, [], memory, () => {}, 'Alice');
  return { research, store };
}

test('research restarts jobs with the agent name in the error', () => {
  const { research, store } = researchWithAlice();
  const job = {
    adapter: 'telegram',
    conversationId: 'telegram:1',
    replyRef: undefined,
    id: 'r-test',
    question: 'q',
    context: '',
    status: 'running',
    createdAt: '2026-12-01T00:00:00.000Z',
    delivered: false,
  };
  store.saveJob(job);
  research.recover();
  assert.match(job.error ?? '', /Alice/);
  assert.doesNotMatch(job.error ?? '', /Gwen/);
});

test('research files the library source line with the agent name', async () => {
  const { research } = researchWithAlice();
  let source = '';
  let meta: Record<string, string> | undefined;
  const memory = {
    fileInLibrary: async (_topic: string, _content: string, src: string, _id?: string, md?: Record<string, string>) => {
      source = src;
      meta = md;
      return 'tag';
    },
  } as unknown as Hindsight;
  const store = new MemoryStore();
  const r = new Research(RESEARCH_CFG, {} as never, store as unknown as Store, [], memory, () => {}, 'Alice');
  const job = {
    adapter: 'telegram',
    conversationId: 'telegram:1',
    replyRef: undefined,
    id: 'r-test2',
    question: 'what is up',
    context: '',
    status: 'running',
    createdAt: '2026-12-01T00:00:00.000Z',
    delivered: false,
    libraryTopic: 'adhd',
  };
  await (r as unknown as { file(job: typeof job): Promise<void> }).file({ ...job, status: 'done', report: 'the report' });
  assert.match(source, /Alice/);
  assert.doesNotMatch(source, /Gwen/);
  // The question is extracted into facts if it rides in the source line.
  assert.doesNotMatch(source, /what is up/);
  assert.match(source, /adhd/);
  assert.deepEqual(meta, { question: 'what is up', jobId: 'r-test2' });
});

// ---- 6. the memory retain context ----------------------------------------------

test('the remember tool retains with the agent name in the context', async () => {
  let context = '';
  const memory = {
    retain: async (_scope: string, _content: string, ctx: string) => {
      context = ctx;
      return 'bank';
    },
  } as unknown as Hindsight;
  const tools = memoryTools(memory, 'Rick', 'telegram:1', 'Alice');
  const remember = tools[0]!;
  // tool() returns { type, function: { name, inputSchema, execute, ... } }.
  await remember.function.execute({ content: 'Rick likes the color blue.', scope: 'user' } as never, undefined as never);
  assert.match(context, /Alice/);
  assert.doesNotMatch(context, /Gwen/);
});

// ---- 7. regression guards: what stays hardcoded ---------------------------------

test('the sandbox tool text still names the Unix user, not the bot', async () => {
  const { sandboxTools } = await import('../src/tools/sandbox.js');
  const text = JSON.stringify(sandboxTools({} as never));
  assert.match(text, /gwen/);
});

test('the defaults @preset/gwen-front and self bank gwen are unchanged', () => {
  const d = dir();
  try {
    const cfg = withEnv(env({ GWEN_AGENT_NAME: 'Alice' }), () => loadConfig());
    assert.equal(cfg.front.model, '@preset/gwen-front');
    assert.equal(cfg.memory.banks.self, 'gwen');
  } finally {
    rmSync(d, { recursive: true, force: true });
  }
});
