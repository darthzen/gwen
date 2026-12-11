import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { ConversationState } from '@openrouter/agent';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MAX_ITEMS, Store, TRIM_TO, compact, trim, type Compaction } from '../src/store.js';

function stateOf(roles: string[]): ConversationState {
  return { messages: roles.map((role, i) => ({ role, content: String(i) })) } as unknown as ConversationState;
}
const roles = (s: ConversationState) => (s.messages as unknown as Array<{ role: string }>).map((m) => m.role);

test('a short history is returned untouched', () => {
  const state = stateOf(['user', 'assistant']);
  assert.equal(trim(state), state);
});

test('a long history is cut to start at a user message', () => {
  // Two items over the limit, and the first kept candidate is a tool result.
  const history = ['user', 'assistant', 'tool', 'assistant', ...Array(MAX_ITEMS - 2).fill(null).map((_, i) => (i % 2 ? 'assistant' : 'user'))];
  const kept = roles(trim(stateOf(history)));
  assert.equal(kept[0], 'user');
  // Cut down to TRIM_TO of the limit, not to just under it.
  assert.equal(kept.length, MAX_ITEMS * TRIM_TO);
});

test('after a cut the start of the history stays put for the turns that follow', () => {
  // A prompt cache holds only an unchanged prefix: a cut on every turn means no turn reuses the last one's.
  const full = Array(MAX_ITEMS + 2).fill(null).map((_, i) => (i % 2 ? 'assistant' : 'user'));
  let state = trim(stateOf(full));
  const first = (state.messages as unknown[])[0];
  for (let turn = 0; turn < 10; turn++) {
    const grown = { ...state, messages: [...(state.messages as unknown[]), { role: 'user', content: `q${turn}` }, { role: 'assistant', content: `a${turn}` }] } as typeof state;
    const next = trim(grown);
    assert.equal(next, grown, `turn ${turn} was cut again`);
    assert.equal((next.messages as unknown[])[0], first);
    state = next;
  }
});

test('a long history with no user message to cut at is left whole', () => {
  const state = stateOf(Array(MAX_ITEMS + 5).fill('assistant'));
  assert.equal(trim(state), state);
});

// Size limits. Items are shaped as the SDK stores them.

type Stored = { role?: string; type?: string; content?: unknown; callId?: string; name?: string; arguments?: string; output?: string };
const user = (content: string): Stored => ({ role: 'user', content });
const said = (content: string): Stored => ({ role: 'assistant', type: 'message', content });
const call = (callId: string, name: string, args = '{}'): Stored => ({ type: 'function_call', callId, name, arguments: args });
const result = (callId: string, output: string): Stored => ({ type: 'function_call_output', callId, output });
const holding = (items: Stored[]) => ({ messages: items }) as unknown as ConversationState;
const kept = (s: ConversationState) => s.messages as unknown as Stored[];
const chars = (items: Stored[]) => items.reduce((sum, item) => sum + JSON.stringify(item).length, 0);

test('a stored tool result over the limit is cut to its start and end and says how to get it back', () => {
  const skill = `START${'s'.repeat(200_000)}END`;
  const state = holding([user('load it'), call('c1', 'load_skill'), result('c1', skill), call('c2', 'sandbox_run'), result('c2', 'x'.repeat(30_000)), said('done')]);
  const out = compact(state, { maxChars: 0, maxResultChars: 20_000 });
  const [, , loaded, , ran] = kept(out.state);
  assert.equal(out.clipped, 2);
  assert.ok(loaded!.output!.length <= 20_000);
  assert.ok(loaded!.output!.startsWith('START') && loaded!.output!.endsWith('END'));
  assert.match(loaded!.output!, /\[\.\.\. 180308 of this result's 200008 characters were dropped from the stored conversation to save room\. Call load_skill again to read the skill in full\. \.\.\.\]/);
  assert.match(ran!.output!, /Call sandbox_run again if you need the rest\./);
  // The caller's state is not changed: the run that made the call keeps the whole result.
  assert.equal(kept(state)[2]!.output, skill);
});

test('a result at or under the limit, and one already cut, are left alone', () => {
  const state = holding([user('go'), call('c1', 'load_skill'), result('c1', 'x'.repeat(20_000))]);
  const first = compact(state, { maxChars: 0, maxResultChars: 20_000 });
  assert.equal(first.clipped, 0);
  assert.equal(first.state, state);
  const cut = compact(holding([user('go'), call('c1', 'load_skill'), result('c1', 'x'.repeat(20_001))]), { maxChars: 0, maxResultChars: 20_000 });
  assert.equal(cut.clipped, 1);
  assert.equal(compact(cut.state, { maxChars: 0, maxResultChars: 20_000 }).clipped, 0);
});

test('a history over the size limit is cut at a user message, never inside a tool round', () => {
  const turn = (n: number) => [user(`question ${n}`), call(`c${n}`, 'sandbox_run'), result(`c${n}`, 'r'.repeat(3000)), said(`answer ${n}`)];
  const state = holding([1, 2, 3, 4, 5].flatMap(turn));
  const out = compact(state, { maxChars: 8000, maxResultChars: 0 });
  const items = kept(out.state);
  // Down to TRIM_TO of the limit: one turn is left, where two would fit under it.
  assert.equal(items[0]!.content, 'question 5');
  assert.equal(items.length, 4);
  assert.equal(out.dropped, 16);
  assert.equal(out.chars, chars(items));
  assert.ok(out.chars <= 8000);
  // Every result that is left still follows its call.
  for (const [i, item] of items.entries()) if (item.type === 'function_call_output') assert.equal(items[i - 1]!.callId, item.callId);
});

test('the newest user message is kept when it and what followed are over the limit, and old results give way', () => {
  const state = holding([
    user('earlier'),
    said('earlier answer'),
    user('the long task'),
    call('c1', 'sandbox_run'),
    result('c1', 'a'.repeat(5000)),
    call('c2', 'sandbox_run'),
    result('c2', 'b'.repeat(5000)),
    call('c3', 'sandbox_run'),
    result('c3', 'c'.repeat(5000)),
  ]);
  const out = compact(state, { maxChars: 11_000, maxResultChars: 0 });
  const items = kept(out.state);
  assert.equal(items[0]!.content, 'the long task');
  assert.equal(items.length, 7);
  assert.equal(out.emptied, 1);
  assert.match(items[2]!.output!, /^\[This result was dropped from the stored conversation/);
  assert.equal(items[1]!.callId, 'c1');
  assert.equal(items[4]!.output, 'b'.repeat(5000));
  assert.equal(items[6]!.output, 'c'.repeat(5000));
  assert.ok(out.chars <= 11_000 && out.chars === chars(items));
});

test('the real case: 448,776 characters with a 202,862-character skill and a 55,778-character recall', () => {
  const small = (n: number) => [user(`message ${n}`), call(`s${n}`, 'sandbox_run'), result(`s${n}`, 'o'.repeat(7000)), said('ok')];
  const state = holding([
    ...[1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13].flatMap(small),
    user('check my mail'),
    call('k1', 'load_skill', '{"name":"google-workspace"}'),
    result('k1', 'g'.repeat(202_862)),
    call('m1', 'recall_memory'),
    result('m1', 'm'.repeat(55_778)),
    said('you have mail'),
    ...[14, 15, 16, 17].flatMap(small),
    user('and now?'),
  ]);
  const before = chars(kept(state));
  const out = compact(state, { maxChars: 120_000, maxResultChars: 20_000 });
  const items = kept(out.state);
  assert.ok(before > 350_000);
  assert.equal(out.clipped, 2);
  assert.ok(out.chars <= 120_000, `${out.chars} characters left`);
  assert.equal(items[0]!.role, 'user');
  assert.equal(items[items.length - 1]!.content, 'and now?');
  assert.ok(items.every((item) => (item.output ?? '').length <= 20_000));
});

test('with both limits off only the item count applies', () => {
  const state = holding([user('q'), call('c1', 'load_skill'), result('c1', 'x'.repeat(500_000))]);
  assert.equal(compact(state, { maxChars: 0, maxResultChars: 0 }).state, state);
});

test('a conversation is compacted when it is read, and the reader is told', async () => {
  const store = new Store(mkdtempSync(join(tmpdir(), 'gwen-store-')), { maxChars: 0, maxResultChars: 1000 });
  const seen: Compaction[] = [];
  const accessor = store.state('c1', (compaction) => seen.push(compaction));
  const fresh = (await accessor.load())!;
  assert.equal(seen[0]!.items, 0);
  await accessor.save({ ...fresh, messages: [user('q'), call('c1', 'load_skill'), result('c1', 'x'.repeat(5000))] } as unknown as ConversationState);
  const loaded = kept((await accessor.load())!);
  assert.ok(loaded[2]!.output!.length <= 1000);
  assert.equal(seen[1]!.clipped, 1);
  assert.equal(seen[1]!.items, 3);
});
