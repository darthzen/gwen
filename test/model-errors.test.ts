import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { ChatAdapter } from '../src/adapters/types.js';
import type { Config } from '../src/config.js';
import { Gwen } from '../src/gwen.js';
import { fakeModel, type FakeReply, type FakeRequest } from './support/fake-model.js';

// Whole turns through Gwen against a model server that fails on cue: what a
// run that dies on a model request leaves behind.

const CONVERSATION = 'cli:local';
const NOTE = 'Task: count the lines.\n\nDone: searched once.\n\nState: nothing.\n\nNext:\n1. Search again.\n\nOpen: nothing.';
const FAIL: FakeReply = { status: 400 };
const TOOL_CALL: FakeReply = { calls: [{ name: 'search_history', arguments: { query: 'lines' } }] };

function config(dataDir: string, baseUrl: string): Config {
  const model = { maxSteps: 8, baseUrl, apiKey: '', requestTimeoutMs: 5000, idleTimeoutMs: 0 };
  return {
    openrouterKey: 'k',
    front: { ...model, model: 'fake', maxOutputTokens: 512 },
    history: { maxChars: 120_000, maxResultChars: 20_000 },
    // No stall check: it would ask Jev, which is not here.
    handoff: { maxResumes: 3, stallNotes: 0, inputTokens: 0, items: 0 },
    research: { ...model, model: 'fake', timeoutMs: 1000, maxCostUsd: 1 },
    jev: { model: 'fake', timeoutMs: 1 },
    memory: { url: 'http://127.0.0.1:9', key: '', banks: { user: 'u', self: 's' }, libraryBank: 'l', prefetchTimeoutMs: 1, prefetchMaxTokens: 1 },
    web: { searxngUrl: 'http://127.0.0.1:9', firecrawlUrl: 'http://127.0.0.1:9' },
    mcp: { callTimeoutMs: 1000 },
    sandbox: null,
    dataDir,
    skillsDir: '',
    persona: 'You are a test.',
    personaFile: '',
    hotReload: false,
    ownerName: 'Owner',
    timeZone: 'UTC',
    adapters: ['cli'],
    buzz: null,
    telegram: null,
  };
}

/** Run one scheduled turn, and every resume it queues, against a scripted model. */
async function turn(script: (request: FakeRequest) => FakeReply) {
  const model = await fakeModel(script);
  const dataDir = mkdtempSync(join(tmpdir(), 'gwen-errors-'));
  const gwen = new Gwen(config(dataDir, model.url));
  const sent: string[] = [];
  const adapter: ChatAdapter = {
    name: 'cli',
    start: async () => {},
    send: async (_conversation, text) => void sent.push(text),
    typing: () => () => {},
    stop: async () => {},
  };
  gwen.register(adapter);
  try {
    gwen.deliverScheduled({
      id: 's1',
      name: 'count',
      cron: '* * * * *',
      prompt: 'Count the lines.',
      target: { adapter: 'cli', conversationId: CONVERSATION, replyRef: null },
      createdAt: new Date().toISOString(),
    });
    await gwen.idle();
  } finally {
    await gwen.stop();
    await model.close();
  }
  const handoffs = join(dataDir, 'handoffs');
  const pendingPath = join(handoffs, `${CONVERSATION.replace(':', '_')}.pending.json`);
  return {
    sent,
    requests: model.requests,
    note: existsSync(join(handoffs, 'cli_local.md')) ? readFileSync(join(handoffs, 'cli_local.md'), 'utf8') : undefined,
    pending: existsSync(pendingPath) ? JSON.parse(readFileSync(pendingPath, 'utf8')) : undefined,
    archived: existsSync(join(dataDir, 'backup')) ? readdirSync(join(dataDir, 'backup')) : [],
  };
}

/** The newest thing the model was told: the whole input when the conversation holds nothing else. */
const lastInput = (request: FakeRequest): string => {
  const input = request.body.input as string | Array<{ content?: unknown }>;
  return typeof input === 'string' ? input : String(input[input.length - 1]!.content);
};

test('a request that fails after a tool round ends in a note from the model and a resume', async () => {
  const replies = [TOOL_CALL, FAIL, { text: NOTE }, { text: 'There are 12 lines.' }];
  const { sent, requests, note, pending, archived } = await turn(({ index }) => replies[index] ?? FAIL);
  assert.equal(requests.length, 4);
  // The third request asks for the note: tools off, and it says the step was lost.
  assert.equal(requests[2]!.body.tool_choice, 'none');
  assert.match(lastInput(requests[2]!), /^Your last step in this turn was lost to an error/);
  // It is asked on the conversation as the failed run left it: the tool round is there.
  const types = (requests[2]!.body.input as Array<{ type?: string }>).map((item) => item.type);
  assert.ok(types.includes('function_call') && types.includes('function_call_output'));
  assert.equal(note, `${NOTE}\n`);
  assert.equal(archived.length, 1);
  // The fourth is the resume, on a cleared conversation, from the note.
  assert.equal(typeof requests[3]!.body.input, 'string');
  assert.match(lastInput(requests[3]!), /^\[Automatic resume 1 of 3\./);
  // The owner sees the result and nothing about the error.
  assert.deepEqual(sent, ['There are 12 lines.']);
  assert.equal(pending, undefined);
});

test('when the model cannot be asked either, the host writes the note', async () => {
  const replies = [TOOL_CALL, FAIL, FAIL, { text: 'There are 12 lines.' }];
  const { sent, requests, note } = await turn(({ index }) => replies[index] ?? FAIL);
  assert.equal(requests.length, 4);
  assert.match(note ?? '', /^\[The host wrote this note, not you\. Your last run made 1 tool call and then a model request failed/);
  assert.match(note ?? '', /Task: what this run was given:\n\[Scheduled task count, fired [^\]]+\] Count the lines\./);
  assert.match(note ?? '', /- search_history \{"query":"lines"\}/);
  assert.match(lastInput(requests[3]!), /^\[Automatic resume 1 of 3\.[\s\S]*The host wrote this note/);
  assert.deepEqual(sent, ['There are 12 lines.']);
});

test('a server that stays down ends the chain after one resume and keeps the task', async () => {
  const { sent, requests, pending } = await turn(({ index }) => (index === 0 ? TOOL_CALL : FAIL));
  // The failed round, the note request, the resume. Nothing after that.
  assert.equal(requests.length, 4);
  assert.equal(sent.length, 1);
  assert.match(sent[0]!, /^I hit an error and could not finish that: .* The task is saved: tell me to continue/);
  assert.equal(pending.capped, true);
  assert.equal(pending.stopped, 'error');
  assert.equal(pending.reason, 'error');
  assert.match(pending.text, /The host wrote this note/);
});

test('a request that fails before any tool has run is reported and not handed off', async () => {
  const { sent, requests, note, pending } = await turn(() => FAIL);
  assert.equal(requests.length, 1);
  assert.equal(sent.length, 1);
  assert.match(sent[0]!, /^I hit an error and could not finish that: /);
  assert.doesNotMatch(sent[0]!, /The task is saved/);
  assert.equal(note, undefined);
  assert.equal(pending, undefined);
});

test('errors in a row count against the resume limit', async () => {
  // Every run makes one tool call and then fails; every note request succeeds.
  const { sent, requests, pending } = await turn(({ body }) => {
    if (body.tool_choice === 'none') return { text: NOTE };
    const input = Array.isArray(body.input) ? (body.input as Array<{ type?: string }>) : [];
    return input.some((item) => item.type === 'function_call_output') ? FAIL : TOOL_CALL;
  });
  // The first run and three resumes, three requests each.
  assert.equal(requests.length, 12);
  assert.equal(pending.capped, true);
  assert.equal(pending.stopped, 'resumes');
  assert.equal(sent.length, 1);
  assert.match(sent[0]!, /^I stopped this task after 3 automatic resumes/);
});
