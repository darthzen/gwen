import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { formatRouting } from '../src/frame.js';
import { firstTool, refusal, routeMessage, type Route, type Routing } from '../src/jev.js';

// 0.18.0: a route Jev is sure of binds the turn. Until now the route was one
// line of advice in the context block, and the front model was free to do
// something else. These tests pin the three things the code now decides:
// which tools a bound route refuses, which tool has to run first, and at what
// confidence a route binds at all.

const routed = (over: Partial<Routing>): Routing => ({ route: null, picked: null, confidence: 0, bound: false, ms: 1, ...over });
const bound = (route: Route): Routing => routed({ route, picked: route, confidence: 0.9, bound: true });
const advised = (route: Route): Routing => routed({ route, picked: route, confidence: 0.68 });

const TOOLS = ['start_research', 'research_status', 'web_search', 'sandbox_run', 'remember'];

test('a bound direct route refuses start_research and nothing else', () => {
  assert.match(refusal(bound('direct'), 'start_research') ?? '', /direct/);
  for (const tool of TOOLS.filter((t) => t !== 'start_research')) assert.equal(refusal(bound('direct'), tool), null, tool);
  assert.equal(firstTool(bound('direct')), null);
});

test('a bound clarify route refuses every tool', () => {
  for (const tool of TOOLS) assert.match(refusal(bound('clarify'), tool) ?? '', /clarify/, tool);
  assert.equal(firstTool(bound('clarify')), null);
});

test('a bound research route refuses every other tool until start_research has run', () => {
  const others = TOOLS.filter((t) => t !== 'start_research');
  assert.equal(firstTool(bound('research')), 'start_research');
  assert.equal(refusal(bound('research'), 'start_research'), null);
  for (const tool of others) assert.match(refusal(bound('research'), tool) ?? '', /research/, tool);
  const ran = new Set(['start_research']);
  for (const tool of TOOLS) assert.equal(refusal(bound('research'), tool, ran), null, tool);
});

test('what has run changes nothing for a route with no first step', () => {
  const ran = new Set(['web_search', 'start_research']);
  assert.match(refusal(bound('direct'), 'start_research', ran) ?? '', /direct/);
  assert.match(refusal(bound('clarify'), 'web_search', ran) ?? '', /clarify/);
});

test('an advised route, no route and an outage bind nothing', () => {
  const unbound = [advised('direct'), advised('clarify'), advised('research'), routed({}), routed({ error: 'HTTP 500' })];
  for (const routing of unbound) {
    for (const tool of TOOLS) assert.equal(refusal(routing, tool), null);
    assert.equal(firstTool(routing), null);
  }
});

test('a refusal tells the model which route refused the tool and what to do instead', () => {
  const why = refusal(bound('clarify'), 'web_search') ?? '';
  assert.match(why, /Jev routed this message as clarify/);
  assert.match(why, /clarifying question/);
});

test('the routing line says what is enforced only when the route is bound', () => {
  assert.match(formatRouting(bound('direct')), /answer directly.*Enforced: start_research is refused/);
  assert.match(formatRouting(bound('clarify')), /Enforced: every tool is refused/);
  assert.match(formatRouting(bound('research')), /Enforced: .*start_research/);
  assert.doesNotMatch(formatRouting(advised('direct')), /Enforced/);
  assert.doesNotMatch(formatRouting(routed({ error: 'HTTP 500' })), /Enforced/);
});

// routeMessage against a stubbed Decisions API.
const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

function jevAnswers(choice: Route, probability: number): void {
  globalThis.fetch = (async () =>
    new Response(
      JSON.stringify({ answers: { route: { type: 'choice', choice, probabilities: { [choice]: probability } } } }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    )) as typeof fetch;
}

const JEV = { model: 'typesafe/jev-1.14', timeoutMs: 2500, bindConfidence: 0.75 };

test('routeMessage binds at the bind confidence, advises below it, and gives no route below the floor', async () => {
  jevAnswers('research', 0.9);
  assert.deepEqual(pick(await routeMessage(JEV, 'key', 'compare these', '')), { route: 'research', picked: 'research', bound: true });

  jevAnswers('direct', 0.75);
  assert.deepEqual(pick(await routeMessage(JEV, 'key', 'hi', '')), { route: 'direct', picked: 'direct', bound: true });

  // The misroute of 2026-11-22: a plain factual question called `clarify` at 0.68.
  jevAnswers('clarify', 0.68);
  assert.deepEqual(pick(await routeMessage(JEV, 'key', 'what year was it', '')), { route: 'clarify', picked: 'clarify', bound: false });

  jevAnswers('clarify', 0.4);
  assert.deepEqual(pick(await routeMessage(JEV, 'key', 'hm', '')), { route: null, picked: 'clarify', bound: false });
});

test('routeMessage: a bind confidence above 1 turns enforcement off, and an outage binds nothing', async () => {
  jevAnswers('direct', 1);
  assert.equal((await routeMessage({ ...JEV, bindConfidence: 1.01 }, 'key', 'hi', '')).bound, false);

  globalThis.fetch = (async () => new Response('down', { status: 500 })) as typeof fetch;
  const routing = await routeMessage(JEV, 'key', 'hi', '');
  assert.equal(routing.route, null);
  assert.equal(routing.bound, false);
  assert.ok(routing.error);
});

function pick(r: Routing): Pick<Routing, 'route' | 'picked' | 'bound'> {
  return { route: r.route, picked: r.picked, bound: r.bound };
}
