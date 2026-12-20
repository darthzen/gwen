import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, test } from 'node:test';
import type { ChatAdapter } from '../src/adapters/types.js';
import type { Config } from '../src/config.js';
import { Gwen } from '../src/gwen.js';
import type { Route } from '../src/jev.js';
import { fakeModel, type FakeReply, type FakeRequest } from './support/fake-model.js';

// Whole turns through Gwen with Jev's answer stubbed: what a bound route does
// to the run. The front model here always asks for the wrong thing, and the
// tests check that the code, not the model, has the last word.

const CONVERSATION = 'cli:local';
const RESEARCH_CALL: FakeReply = { calls: [{ name: 'start_research', arguments: { question: 'Which of the three options is the best fit?' } }] };
const SEARCH_CALL: FakeReply = { calls: [{ name: 'search_history', arguments: { query: 'options' } }] };

function config(dataDir: string, baseUrl: string): Config {
  const model = { maxSteps: 8, baseUrl, apiKey: '', requestTimeoutMs: 5000, idleTimeoutMs: 0 };
  return {
    openrouterKey: 'k',
    front: { ...model, model: 'fake', maxOutputTokens: 512 },
    history: { maxChars: 120_000, maxResultChars: 20_000 },
    handoff: { maxResumes: 3, stallNotes: 0, inputTokens: 0, items: 0 },
    research: { ...model, model: 'fake', timeoutMs: 1000, maxCostUsd: 1 },
    jev: { model: 'fake', timeoutMs: 1000, bindConfidence: 0.75 },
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

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

/** Answer the Decisions API with `route` at `probability`; every other request goes out as usual. */
function jevAnswers(route: Route, probability: number): void {
  globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    if (!String(input instanceof Request ? input.url : input).includes('/alpha/decisions')) return realFetch(input, init);
    return new Response(JSON.stringify({ answers: { route: { type: 'choice', choice: route, probabilities: { [route]: probability } } } }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  }) as typeof fetch;
}

/** One message from a person, answered against a scripted model. */
async function message(script: (request: FakeRequest) => FakeReply) {
  const model = await fakeModel(script);
  const gwen = new Gwen(config(mkdtempSync(join(tmpdir(), 'gwen-binding-')), model.url));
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
    gwen.onMessage(adapter, { conversationId: CONVERSATION, senderName: 'Owner', text: 'Which should I pick?', replyRef: null });
    await gwen.idle();
  } finally {
    await gwen.stop();
    await model.close();
  }
  return { sent, requests: model.requests };
}

/** What the tools answered in the conversation a request carries. */
const toolOutputs = (request: FakeRequest): string =>
  (request.body.input as Array<{ type?: string; output?: unknown }>)
    .filter((item) => item.type === 'function_call_output')
    .map((item) => String(item.output))
    .join('\n');

/** The newest thing the model was told. */
const lastInput = (request: FakeRequest): string => {
  const input = request.body.input as string | Array<{ content?: unknown }>;
  return typeof input === 'string' ? input : String(input[input.length - 1]!.content);
};

/**
 * No request names a tool the model must call: llama-server rejects the form
 * the Responses API gives a forced tool choice, so a route is never enforced
 * that way.
 */
const noForcedTool = (requests: FakeRequest[]): boolean => requests.every((request) => typeof request.body.tool_choice !== 'object');

test('bound direct: start_research is refused and no research starts', async () => {
  jevAnswers('direct', 0.9);
  const replies = [RESEARCH_CALL, { text: 'Pick the second one.' }];
  const { sent, requests } = await message(({ index }) => replies[index] ?? { text: 'unexpected request' });
  // Two requests and no more: a research job would have made its own.
  assert.equal(requests.length, 2);
  assert.match(toolOutputs(requests[1]!), /Not run\. Jev routed this message as direct/);
  assert.deepEqual(sent, ['Pick the second one.']);
});

test('bound clarify: every tool is refused and the question is asked', async () => {
  jevAnswers('clarify', 0.9);
  const replies = [SEARCH_CALL, { text: 'Which three do you mean?' }];
  const { sent, requests } = await message(({ index }) => replies[index] ?? { text: 'unexpected request' });
  assert.equal(requests.length, 2);
  assert.match(toolOutputs(requests[1]!), /Not run\. Jev routed this message as clarify/);
  assert.deepEqual(sent, ['Which three do you mean?']);
});

test('bound research: a tool ahead of start_research is refused, then start_research runs', async () => {
  jevAnswers('research', 0.9);
  const replies = [SEARCH_CALL, RESEARCH_CALL];
  const { sent, requests } = await message(({ index }) => replies[index] ?? { text: 'On it.' });
  assert.match(toolOutputs(requests[1]!), /Not run\. Jev routed this message as research/);
  // The front model's third request and the research worker's own: the job started.
  assert.ok(requests.length > 3);
  assert.equal(sent[0], 'On it.');
  assert.ok(noForcedTool(requests));
});

test('bound research: a turn that ends without start_research has it started by the code', async () => {
  jevAnswers('research', 0.9);
  const { sent, requests } = await message(({ index }) => ({ text: index === 0 ? 'I think the second one.' : 'Research is running.' }));
  // The model's own answer is not sent: the notice it is asked for is.
  assert.ok(!sent.includes('I think the second one.'));
  assert.equal(sent[0], 'Research is running.');
  const notice = requests.find((request) => request.body.tool_choice === 'none');
  assert.ok(notice, 'a request for the notice, tools off');
  assert.match(lastInput(notice), /You did not start the research, so the code did: job r-/);
  // The first answer, the research worker's request, and the notice.
  assert.ok(requests.length >= 3);
  assert.ok(noForcedTool(requests));
});

test('an advised route enforces nothing: the model may start research on a message routed direct', async () => {
  jevAnswers('direct', 0.68);
  const { requests } = await message(({ index }) => (index === 0 ? RESEARCH_CALL : { text: 'On it.' }));
  assert.ok(requests.every((request) => !/Not run\. Jev routed/.test(Array.isArray(request.body.input) ? toolOutputs(request) : '')));
  // The front model's second request and the research worker's own.
  assert.ok(requests.length > 2);
  assert.ok(noForcedTool(requests));
});
