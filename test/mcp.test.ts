import { test } from 'node:test';
import assert from 'node:assert/strict';
import { McpHub } from '../src/mcp.js';
import { fakeMcp } from './support/fake-mcp.js';

const ref = (url: string) => [{ name: 'fake', url, bearerEnv: '', tools: [] }];

test('a call inside the limit returns its result', async () => {
  const server = await fakeMcp();
  const hub = new McpHub(ref(server.url), 2_000);
  try {
    assert.deepEqual((await hub.list('fake')).map((t) => t.tool), ['wait']);
    assert.equal(await hub.call('fake', 'wait', { ms: 10 }), 'waited');
  } finally {
    await hub.close();
    await server.close();
  }
});

test('the configured limit is the one the MCP client applies', async () => {
  const server = await fakeMcp();
  const hub = new McpHub(ref(server.url), 300);
  const started = Date.now();
  try {
    await assert.rejects(hub.call('fake', 'wait', { ms: 3_000 }), /^Error: fake\/wait timed out after 0\.3 s$/);
    // Ended by the client at 300 ms: before the server would have answered,
    // and before the hub's own backstop 5 s later.
    assert.ok(Date.now() - started < 2_500, `took ${Date.now() - started} ms`);
    // The connection is dropped after a failure, and the next call makes a new one.
    assert.equal(await hub.call('fake', 'wait', { ms: 10 }), 'waited');
  } finally {
    await hub.close();
    await server.close();
  }
});

test('GWEN_MCP_CALL_TIMEOUT_MS sets the limit, 120 s without it', async () => {
  const { loadConfig } = await import('../src/config.js');
  const { mkdtempSync, writeFileSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const persona = join(mkdtempSync(join(tmpdir(), 'gwen-cfg-')), 'SOUL.md');
  writeFileSync(persona, 'p');
  const saved = { ...process.env };
  try {
    Object.assign(process.env, { OPENROUTER_API_KEY: 'k', GWEN_PERSONA_FILE: persona, GWEN_ADAPTERS: 'cli' });
    delete process.env.GWEN_SANDBOX_HOST;
    delete process.env.GWEN_MCP_CALL_TIMEOUT_MS;
    assert.equal(loadConfig().mcp.callTimeoutMs, 120_000);
    process.env.GWEN_MCP_CALL_TIMEOUT_MS = '330000';
    assert.equal(loadConfig().mcp.callTimeoutMs, 330_000);
    process.env.GWEN_MCP_CALL_TIMEOUT_MS = '0';
    assert.throws(() => loadConfig(), /GWEN_MCP_CALL_TIMEOUT_MS must be greater than 0/);
  } finally {
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
    Object.assign(process.env, saved);
  }
});
