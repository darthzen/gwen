import assert from 'node:assert/strict';
import { test } from 'node:test';
import { VOICE_CONVERSATION, VoiceAdapter, type OwnerLink } from '../src/adapters/voice.js';
import type { Incoming } from '../src/adapters/types.js';

const cfg = { port: 0, token: 'secret-token', holdingLines: ['Let me check.', 'One moment.'], holdAfterMs: 0, thinkingLines: ['Let me think.'] };

async function started(link?: OwnerLink, lines = cfg.holdingLines, holdAfterMs = 0) {
  const adapter = new VoiceAdapter({ ...cfg, holdingLines: lines, holdAfterMs }, 'Rick');
  adapter.linkOwner(link);
  const got: Incoming[] = [];
  await adapter.start((m) => got.push(m));
  const url = `http://127.0.0.1:${adapter.port}`;
  const turn = (text: string, token = cfg.token) =>
    fetch(`${url}/turn`, { method: 'POST', headers: { authorization: `Bearer ${token}` }, body: JSON.stringify({ text }) });
  return { adapter, got, url, turn };
}

const events = async (res: Response) =>
  (await res.text())
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line) as { type: string; text?: string });

test('a spoken turn runs in the owner\'s private conversation and streams what she says', async () => {
  const { adapter, got, turn } = await started({ ownerConversation: () => 'telegram:42' });
  try {
    const pending = turn('Did I get any important email today?');
    while (got.length === 0) await new Promise((r) => setTimeout(r, 5));
    const m = got[0]!;
    assert.equal(m.conversationId, 'telegram:42');
    assert.equal(m.senderName, 'Rick');
    assert.equal(m.text, 'Did I get any important email today?');
    assert.match(m.channelNote ?? '', /spoken aloud/);
    const stop = adapter.typing(m.conversationId, m.replyRef);
    adapter.working(m.conversationId, m.replyRef);
    adapter.working(m.conversationId, m.replyRef);
    await adapter.send(m.conversationId, 'Two that matter.', m.replyRef);
    stop();
    assert.deepEqual(await events(await pending), [
      { type: 'holding', text: 'Let me check.' },
      { type: 'say', text: 'Two that matter.' },
      { type: 'done' },
    ]);
  } finally {
    await adapter.stop();
  }
});

test('no holding line once she has spoken, or when none are configured', async () => {
  const { adapter, got, turn } = await started(undefined, []);
  try {
    const pending = turn('hello');
    while (got.length === 0) await new Promise((r) => setTimeout(r, 5));
    const m = got[0]!;
    assert.equal(m.conversationId, VOICE_CONVERSATION);
    const stop = adapter.typing(m.conversationId, m.replyRef);
    adapter.working(m.conversationId, m.replyRef);
    await adapter.send(m.conversationId, 'Hello.', m.replyRef);
    stop();
    assert.deepEqual(await events(await pending), [{ type: 'say', text: 'Hello.' }, { type: 'done' }]);
  } finally {
    await adapter.stop();
  }
});

test('what is sent after the listener is gone goes to the owner\'s private chat', async () => {
  const posted: string[] = [];
  const link: OwnerLink = {
    ownerConversation: () => 'telegram:42',
    ownerPost: async (text) => {
      posted.push(text);
      return 'telegram:42';
    },
  };
  const { adapter, got, turn } = await started(link);
  try {
    const res = await turn('look into it');
    while (got.length === 0) await new Promise((r) => setTimeout(r, 5));
    const m = got[0]!;
    adapter.typing(m.conversationId, m.replyRef)();
    await res.text();
    await adapter.send(m.conversationId, 'The research is back.', m.replyRef);
    await adapter.send('telegram:42', 'From a stored target.', null);
    assert.deepEqual(posted, ['The research is back.', 'From a stored target.']);
  } finally {
    await adapter.stop();
  }
});

test('without a listener or a private chat, send fails loudly', async () => {
  const { adapter } = await started();
  try {
    await assert.rejects(adapter.send(VOICE_CONVERSATION, 'x', { turn: 99 }), /nobody is listening/);
  } finally {
    await adapter.stop();
  }
});

test('requests are refused without the token, with a bad body, or on another path', async () => {
  const { adapter, got, url, turn } = await started();
  try {
    assert.equal((await turn('hi', 'wrong')).status, 401);
    assert.equal((await fetch(`${url}/turn`, { method: 'POST', body: '{}' })).status, 401);
    assert.equal((await turn('   ')).status, 400);
    assert.equal((await fetch(`${url}/turn`, { method: 'POST', headers: { authorization: `Bearer ${cfg.token}` }, body: 'nope' })).status, 400);
    assert.equal((await fetch(`${url}/other`)).status, 404);
    assert.equal((await fetch(`${url}/healthz`)).status, 200);
    assert.equal(got.length, 0);
  } finally {
    await adapter.stop();
  }
});

test('a turn that stays silent gets a line even with no tool call, and only one', async () => {
  const { adapter, got, turn } = await started(undefined, cfg.holdingLines, 30);
  try {
    const pending = turn('what is your favourite colour?');
    while (got.length === 0) await new Promise((r) => setTimeout(r, 5));
    const m = got[0]!;
    const stop = adapter.typing(m.conversationId, m.replyRef);
    await new Promise((r) => setTimeout(r, 80));
    adapter.working(m.conversationId, m.replyRef);
    await adapter.send(m.conversationId, 'Deep green.', m.replyRef);
    stop();
    assert.deepEqual(await events(await pending), [
      { type: 'holding', text: 'Let me think.' },
      { type: 'say', text: 'Deep green.' },
      { type: 'done' },
    ]);
  } finally {
    await adapter.stop();
  }
});

test('a quick answer beats the silence timer', async () => {
  const { adapter, got, turn } = await started(undefined, cfg.holdingLines, 60);
  try {
    const pending = turn('hi');
    while (got.length === 0) await new Promise((r) => setTimeout(r, 5));
    const m = got[0]!;
    const stop = adapter.typing(m.conversationId, m.replyRef);
    await adapter.send(m.conversationId, 'Hi.', m.replyRef);
    await new Promise((r) => setTimeout(r, 100));
    stop();
    assert.deepEqual(await events(await pending), [{ type: 'say', text: 'Hi.' }, { type: 'done' }]);
  } finally {
    await adapter.stop();
  }
});
