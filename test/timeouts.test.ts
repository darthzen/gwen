import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { callModel } from '@openrouter/agent';
import { errText } from '../src/log.js';
import { createClient, finish } from '../src/openrouter.js';
import { fakeModel, type FakeReply } from './support/fake-model.js';

// The limits on one model request, against a server that is slow in the two
// ways a real one is: silent before it answers, and long in answering.

const NO_RETRIES = { strategy: 'none' } as const;

async function ask(reply: FakeReply, limits: { requestTimeoutMs: number; idleTimeoutMs: number }) {
  const model = await fakeModel(() => reply);
  const client = createClient('k', { model: 'fake', maxSteps: 1, baseUrl: model.url, apiKey: '', ...limits }, NO_RETRIES);
  const started = Date.now();
  try {
    const { text } = await finish(callModel(client, { model: 'fake', input: 'hello' }));
    return { text, ms: Date.now() - started };
  } catch (e) {
    return { error: errText(e), ms: Date.now() - started };
  } finally {
    await model.close();
  }
}

test('a reply inside both limits is returned', async () => {
  const result = await ask({ text: 'hi' }, { requestTimeoutMs: 2000, idleTimeoutMs: 500 });
  assert.equal(result.text, 'hi');
});

test('the request limit ends a reply that is still arriving', async () => {
  // 40 deltas 50 ms apart: two seconds of healthy output against a 400 ms limit.
  const result = await ask({ text: 'hi', deltas: 40, everyMs: 50 }, { requestTimeoutMs: 400, idleTimeoutMs: 0 });
  assert.match(result.error ?? '', /^RequestTimeoutError/);
  assert.ok(result.ms >= 350 && result.ms < 1500, `ended after ${result.ms} ms`);
});

test('the idle limit ends a request the server is silent on, long before the request limit', async () => {
  const result = await ask({ text: 'hi', silentMs: 3000 }, { requestTimeoutMs: 10_000, idleTimeoutMs: 300 });
  assert.match(result.error ?? '', /^RequestTimeoutError: .*the model server sent nothing for 300 ms/);
  assert.ok(result.ms >= 250 && result.ms < 1500, `ended after ${result.ms} ms`);
});

test('the idle limit ends a reply that stops part way', async () => {
  const result = await ask({ text: 'hi', deltas: 2, everyMs: 2000 }, { requestTimeoutMs: 10_000, idleTimeoutMs: 300 });
  assert.match(result.error ?? '', /sent nothing for 300 ms/);
});

test('a reply longer than the idle limit is not ended while it keeps arriving', async () => {
  // 20 deltas 50 ms apart: a second of output, no gap near 300 ms.
  const result = await ask({ text: 'long', deltas: 20, everyMs: 50 }, { requestTimeoutMs: 10_000, idleTimeoutMs: 300 });
  assert.equal(result.text, 'long');
  assert.ok(result.ms >= 900, `took ${result.ms} ms`);
});

test('a silence shorter than the idle limit, before the first byte, is waited out', async () => {
  const result = await ask({ text: 'hi', silentMs: 500 }, { requestTimeoutMs: 10_000, idleTimeoutMs: 1500 });
  assert.equal(result.text, 'hi');
});

test('the request and idle limits come from the environment', async () => {
  const { loadConfig } = await import('../src/config.js');
  const persona = join(mkdtempSync(join(tmpdir(), 'gwen-timeouts-')), 'SOUL.md');
  writeFileSync(persona, 'persona');
  const saved = { ...process.env };
  try {
    Object.assign(process.env, { OPENROUTER_API_KEY: 'k', GWEN_PERSONA_FILE: persona, GWEN_ADAPTERS: 'cli' });
    for (const name of ['GWEN_SANDBOX_HOST', 'GWEN_FRONT_TIMEOUT_MS', 'GWEN_FRONT_IDLE_TIMEOUT_MS', 'GWEN_HISTORY_MAX_CHARS', 'GWEN_HISTORY_MAX_RESULT_CHARS']) delete process.env[name];
    const defaults = loadConfig();
    assert.equal(defaults.front.requestTimeoutMs, 90_000);
    assert.equal(defaults.front.idleTimeoutMs, 0);
    assert.equal(defaults.research.requestTimeoutMs, 90_000);
    assert.deepEqual(defaults.history, { maxChars: 120_000, maxResultChars: 20_000 });
    Object.assign(process.env, {
      GWEN_FRONT_TIMEOUT_MS: '900000',
      GWEN_FRONT_IDLE_TIMEOUT_MS: '600000',
      GWEN_HISTORY_MAX_CHARS: '0',
      GWEN_HISTORY_MAX_RESULT_CHARS: '5000',
    });
    const set = loadConfig();
    assert.equal(set.front.requestTimeoutMs, 900_000);
    assert.equal(set.front.idleTimeoutMs, 600_000);
    assert.deepEqual(set.history, { maxChars: 0, maxResultChars: 5000 });
    process.env.GWEN_FRONT_TIMEOUT_MS = '0';
    assert.throws(() => loadConfig(), /GWEN_FRONT_TIMEOUT_MS must be greater than 0/);
    process.env.GWEN_FRONT_TIMEOUT_MS = '90000';
    process.env.GWEN_HISTORY_MAX_RESULT_CHARS = '50';
    assert.throws(() => loadConfig(), /GWEN_HISTORY_MAX_RESULT_CHARS must be 0 \(off\) or at least 1000/);
  } finally {
    for (const name of Object.keys(process.env)) if (!(name in saved)) delete process.env[name];
    Object.assign(process.env, saved);
  }
});
