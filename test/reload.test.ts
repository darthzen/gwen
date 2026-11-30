import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, statSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { ChatAdapter } from '../src/adapters/types.js';
import type { Config } from '../src/config.js';
import { Gwen } from '../src/gwen.js';
import { HotReload, type Loaded } from '../src/reload.js';
import { fakeMcp } from './support/fake-mcp.js';
import { fakeModel, type FakeReply, type FakeRequest } from './support/fake-model.js';

// Hot reload: what a turn gets after the skill files or the persona file
// change, and what it keeps when they cannot be used.

type Line = { level: string; msg: string; [field: string]: unknown };

/**
 * Collect the log lines written while `work` runs. Anything else written
 * meanwhile goes through: the test runner reports on the same stream.
 */
async function logged<T>(work: () => T | Promise<T>): Promise<{ result: T; lines: Line[] }> {
  const lines: Line[] = [];
  const streams = [process.stdout, process.stderr] as const;
  const originals = streams.map((stream) => stream.write);
  streams.forEach((stream, i) => {
    stream.write = ((chunk: string | Uint8Array, ...rest: unknown[]) => {
      if (typeof chunk === 'string' && chunk.startsWith('{"ts":')) {
        lines.push(JSON.parse(chunk) as Line);
        return true;
      }
      return (originals[i] as (...args: unknown[]) => boolean).call(stream, chunk, ...rest);
    }) as typeof stream.write;
  });
  try {
    return { result: await work(), lines };
  } finally {
    streams.forEach((stream, i) => (stream.write = originals[i]!));
  }
}

const skill = (name: string, body: string, header = '') => `---\nname: ${name}\ndescription: About ${name}.\n${header}---\n${body}\n`;

function fixture(files: Record<string, string> = { 'alpha.md': skill('alpha', 'Alpha one.') }, enabled = true) {
  const root = mkdtempSync(join(tmpdir(), 'gwen-reload-'));
  const dir = join(root, 'skills');
  const personaFile = join(root, 'SOUL.md');
  mkdirSync(dir);
  for (const [file, text] of Object.entries(files)) writeFileSync(join(dir, file), text);
  writeFileSync(personaFile, 'You are Gwen.\n');
  const reload = new HotReload({ skillsDir: dir, personaFile, persona: 'You are Gwen.', enabled, mcpCallTimeoutMs: 2_000 });
  /** One whole turn: begin, look, end. */
  const turn = () => {
    const t = reload.begin();
    t.end();
    return t;
  };
  return { root, dir, personaFile, reload, turn };
}

/** Call a tool the way the SDK does. */
const call = (loaded: Loaded, name: string, args: object): Promise<any> => {
  const found = (loaded.tools as readonly any[]).find((t) => t.function.name === name);
  assert.ok(found, `no tool ${name}`);
  return found.function.execute(args);
};

test('a skill file added, edited and removed is loaded by the next turn, with one log line each', async () => {
  const f = fixture();
  assert.deepEqual([...f.turn().loaded.skills.keys()], ['alpha']);

  writeFileSync(join(f.dir, 'beta.md'), skill('beta', 'Beta one.'));
  let { result, lines } = await logged(f.turn);
  assert.equal(result.skillsReloaded, true);
  assert.equal(result.personaReloaded, false);
  assert.deepEqual([...result.loaded.skills.keys()], ['alpha', 'beta']);
  assert.match(result.loaded.instructions, /^You are Gwen\.[\s\S]*\n- alpha: About alpha\.\n- beta: About beta\.$/);
  assert.equal(lines.length, 1);
  assert.equal(lines[0]!.msg, 'reloaded');
  assert.deepEqual([lines[0]!.skillsAdded, lines[0]!.skillsRemoved, lines[0]!.skillsChanged, lines[0]!.personaChanged], [['beta'], [], [], false]);

  writeFileSync(join(f.dir, 'alpha.md'), skill('alpha', 'Alpha two.'));
  ({ result, lines } = await logged(f.turn));
  assert.deepEqual((await call(result.loaded, 'load_skill', { name: 'alpha' })).procedure, 'Alpha two.');
  assert.deepEqual([lines[0]!.skillsAdded, lines[0]!.skillsRemoved, lines[0]!.skillsChanged], [[], [], ['alpha']]);

  unlinkSync(join(f.dir, 'beta.md'));
  ({ result, lines } = await logged(f.turn));
  assert.deepEqual([...result.loaded.skills.keys()], ['alpha']);
  assert.deepEqual([lines[0]!.skillsAdded, lines[0]!.skillsRemoved, lines[0]!.skillsChanged], [[], ['beta'], []]);
  assert.doesNotMatch(result.loaded.instructions, /beta/);
});

test('nothing reloads and nothing is logged when nothing changed', async () => {
  const f = fixture();
  const first = f.turn().loaded;
  const { result, lines } = await logged(() => [f.turn(), f.turn(), f.turn()]);
  assert.deepEqual(lines, []);
  for (const t of result) {
    assert.equal(t.loaded, first);
    assert.equal(t.skillsReloaded || t.personaReloaded, false);
  }
  // A file written again with the same text is not a change either.
  writeFileSync(join(f.dir, 'alpha.md'), skill('alpha', 'Alpha one.'));
  assert.deepEqual((await logged(f.turn)).lines, []);
});

test('a skill file that breaks keeps its last good version; a new broken file is left out', async () => {
  const f = fixture({ 'alpha.md': skill('alpha', 'Alpha one.'), 'beta.md': skill('beta', 'Beta one.') });
  writeFileSync(join(f.dir, 'alpha.md'), 'no header any more');
  writeFileSync(join(f.dir, 'gamma.md'), 'never was a skill');
  let { result, lines } = await logged(f.turn);
  assert.deepEqual([...result.loaded.skills.keys()].sort(), ['alpha', 'beta']);
  assert.equal(result.loaded.skills.get('alpha')!.body, 'Alpha one.');
  // The skills are what they were: no reload, only the two warnings.
  assert.equal(result.skillsReloaded, false);
  assert.deepEqual(lines.map((l) => [l.level, l.msg, l.file]), [
    ['warn', 'skill kept at its last good version', 'alpha.md'],
    ['error', 'skill skipped', 'gamma.md'],
  ]);
  assert.equal(lines[0]!.skill, 'alpha');
  // Said once, not on every turn.
  assert.deepEqual((await logged(f.turn)).lines, []);

  // Another file changes while alpha is still broken: alpha still stands.
  writeFileSync(join(f.dir, 'beta.md'), skill('beta', 'Beta two.'));
  ({ result, lines } = await logged(f.turn));
  assert.equal(result.loaded.skills.get('alpha')!.body, 'Alpha one.');
  assert.equal(result.loaded.skills.get('beta')!.body, 'Beta two.');
  assert.deepEqual(lines.find((l) => l.msg === 'reloaded')!.skillsChanged, ['beta']);

  // Mended, it loads.
  writeFileSync(join(f.dir, 'alpha.md'), skill('alpha', 'Alpha three.'));
  assert.equal(f.turn().loaded.skills.get('alpha')!.body, 'Alpha three.');
});

test('an unreadable or empty directory keeps the previous skills', async () => {
  const f = fixture({ 'alpha.md': skill('alpha', 'Alpha one.'), 'beta.md': skill('beta', 'Beta one.') });
  const before = f.turn().loaded;
  const away = join(f.root, 'away');

  renameSync(f.dir, away);
  let { result, lines } = await logged(f.turn);
  assert.equal(result.loaded, before);
  assert.equal(result.skillsReloaded, false);
  assert.deepEqual(lines.map((l) => [l.level, l.msg]), [['warn', 'skills not reloaded: the directory cannot be read']]);
  assert.deepEqual(lines[0]!.kept, ['alpha', 'beta']);
  assert.deepEqual((await logged(f.turn)).lines, []);

  mkdirSync(f.dir);
  ({ result, lines } = await logged(f.turn));
  assert.equal(result.loaded, before);
  assert.deepEqual(lines.map((l) => [l.level, l.msg]), [['warn', 'skills not reloaded: the directory has no skill file']]);
  assert.deepEqual((await logged(f.turn)).lines, []);

  // Back as it was: nothing to say. Back with a change: loaded.
  rmSync(f.dir, { recursive: true });
  renameSync(away, f.dir);
  ({ result, lines } = await logged(f.turn));
  assert.equal(result.loaded, before);
  assert.deepEqual(lines, []);
  unlinkSync(join(f.dir, 'beta.md'));
  assert.deepEqual([...f.turn().loaded.skills.keys()], ['alpha']);
});

test('an edited persona is loaded by the next turn; an unreadable or empty one keeps the previous', async () => {
  const f = fixture();
  writeFileSync(f.personaFile, 'You are Gwen, and brief.\n');
  let { result, lines } = await logged(f.turn);
  assert.equal(result.personaReloaded, true);
  assert.equal(result.skillsReloaded, false);
  assert.match(result.loaded.instructions, /^You are Gwen, and brief\.\n\nYour skills\./);
  assert.equal(lines.length, 1);
  assert.deepEqual([lines[0]!.msg, lines[0]!.personaChanged, lines[0]!.skillsChanged], ['reloaded', true, []]);

  unlinkSync(f.personaFile);
  ({ result, lines } = await logged(f.turn));
  assert.equal(result.personaReloaded, false);
  assert.equal(result.loaded.persona, 'You are Gwen, and brief.');
  assert.deepEqual(lines.map((l) => [l.level, l.msg]), [['warn', 'persona not reloaded: the file cannot be read']]);
  assert.deepEqual((await logged(f.turn)).lines, []);

  writeFileSync(f.personaFile, '  \n');
  ({ result, lines } = await logged(f.turn));
  assert.equal(result.loaded.persona, 'You are Gwen, and brief.');
  assert.deepEqual(lines.map((l) => [l.level, l.msg]), [['warn', 'persona not reloaded: the file is empty']]);

  writeFileSync(f.personaFile, 'You are Gwen again.');
  assert.equal(f.turn().loaded.persona, 'You are Gwen again.');
});

test('a ConfigMap mount is detected when the kubelet re-points ..data', async () => {
  // The layout the kubelet writes: the files in a timestamped directory,
  // `..data` a link to it, each visible name a link through `..data`.
  const root = mkdtempSync(join(tmpdir(), 'gwen-reload-cm-'));
  const dir = join(root, 'skills');
  const personaDir = join(root, 'persona');
  const when = new Date('2026-11-30T12:00:00Z');
  const publish = (mount: string, stamp: string, files: Record<string, string>) => {
    mkdirSync(join(mount, stamp), { recursive: true });
    for (const [file, text] of Object.entries(files)) {
      writeFileSync(join(mount, stamp, file), text);
      // Every version carries the same times, so only content can tell them apart.
      utimesSync(join(mount, stamp, file), when, when);
      try {
        symlinkSync(join('..data', file), join(mount, file));
      } catch {
        // The visible link is already there, as on a real update.
      }
    }
    symlinkSync(stamp, join(mount, '..data_tmp'));
    renameSync(join(mount, '..data_tmp'), join(mount, '..data'));
  };
  publish(dir, '..2026_11_30_12_00_00.1', { 'alpha.md': skill('alpha', 'Alpha one.') });
  publish(personaDir, '..2026_11_30_12_00_00.1', { 'SOUL.md': 'You are Gwen.' });
  const personaFile = join(personaDir, 'SOUL.md');
  const reload = new HotReload({ skillsDir: dir, personaFile, persona: 'You are Gwen.', enabled: true });
  const turn = () => {
    const t = reload.begin();
    t.end();
    return t;
  };
  assert.deepEqual([...turn().loaded.skills.keys()], ['alpha']);
  const linkTimes = statSync(join(dir, 'alpha.md')).mtimeMs;

  // Same size, same times, new text, and one more file.
  publish(dir, '..2026_11_30_12_05_00.2', { 'alpha.md': skill('alpha', 'Alpha two.'), 'beta.md': skill('beta', 'Beta one.') });
  publish(personaDir, '..2026_11_30_12_05_00.2', { 'SOUL.md': 'You are Gwyn.' });
  rmSync(join(dir, '..2026_11_30_12_00_00.1'), { recursive: true });
  assert.equal(statSync(join(dir, 'alpha.md')).mtimeMs, linkTimes);
  const { result, lines } = await logged(turn);
  assert.deepEqual([result.skillsReloaded, result.personaReloaded], [true, true]);
  assert.equal(result.loaded.skills.get('alpha')!.body, 'Alpha two.');
  assert.equal(result.loaded.persona, 'You are Gwyn.');
  assert.deepEqual([lines[0]!.skillsAdded, lines[0]!.skillsChanged, lines[0]!.personaChanged], [['beta'], ['alpha'], true]);
  assert.deepEqual((await logged(turn)).lines, []);

  // A file dropped from the ConfigMap: for an instant its visible link points
  // at nothing. The skill stands until the link is gone too.
  mkdirSync(join(dir, '..2026_11_30_12_10_00.3'));
  writeFileSync(join(dir, '..2026_11_30_12_10_00.3', 'alpha.md'), skill('alpha', 'Alpha two.'));
  symlinkSync('..2026_11_30_12_10_00.3', join(dir, '..data_tmp'));
  renameSync(join(dir, '..data_tmp'), join(dir, '..data'));
  const dangling = await logged(turn);
  assert.deepEqual([...dangling.result.loaded.skills.keys()], ['alpha', 'beta']);
  assert.deepEqual(dangling.lines.map((l) => [l.msg, l.file]), [['skill kept at its last good version', 'beta.md']]);
  unlinkSync(join(dir, 'beta.md'));
  assert.deepEqual([...turn().loaded.skills.keys()], ['alpha']);
});

test('the MCP servers follow the skills: a new one connects, a removed one is dropped, an unchanged one is untouched', async () => {
  const one = await fakeMcp();
  const two = await fakeMcp();
  const connections = (server: { methods: string[] }) => server.methods.filter((m) => m === 'initialize').length;
  const f = fixture({ 'alpha.md': skill('alpha', 'Alpha.', `mcp: one ${one.url}\n`) });
  try {
    let loaded = f.turn().loaded;
    assert.equal(await loaded.hub.call('one', 'wait', { ms: 1 }), 'waited');
    assert.equal(connections(one), 1);

    writeFileSync(join(f.dir, 'beta.md'), skill('beta', 'Beta.', `mcp: two ${two.url}\n`));
    let { result, lines } = await logged(f.turn);
    loaded = result.loaded;
    assert.deepEqual([lines[0]!.mcpAdded, lines[0]!.mcpRemoved, lines[0]!.mcpChanged], [['two'], [], []]);
    assert.deepEqual(loaded.hub.servers, ['one', 'two']);
    assert.equal(await loaded.hub.call('two', 'wait', { ms: 1 }), 'waited');
    assert.equal(await loaded.hub.call('one', 'wait', { ms: 1 }), 'waited');
    // The server both sets name is on the connection it had.
    assert.equal(connections(one), 1);
    assert.equal(connections(two), 1);

    unlinkSync(join(f.dir, 'beta.md'));
    ({ result, lines } = await logged(f.turn));
    loaded = result.loaded;
    assert.deepEqual([lines[0]!.mcpAdded, lines[0]!.mcpRemoved, lines[0]!.mcpChanged], [[], ['two'], []]);
    await assert.rejects(loaded.hub.call('two', 'wait', { ms: 1 }), /no MCP server named "two"; servers your skills name: one/);
    assert.equal(await loaded.hub.call('one', 'wait', { ms: 1 }), 'waited');
    assert.equal(connections(one), 1);

    // Named again, it is a new connection: the old one was closed, not kept.
    writeFileSync(join(f.dir, 'beta.md'), skill('beta', 'Beta.', `mcp: two ${two.url}\n`));
    loaded = f.turn().loaded;
    assert.equal(await loaded.hub.call('two', 'wait', { ms: 1 }), 'waited');
    assert.equal(connections(two), 2);
    assert.equal(connections(one), 1);
  } finally {
    await f.reload.close();
    await one.close();
    await two.close();
  }
});

test('a reload that gives one server name two addresses keeps the previous set', async () => {
  const f = fixture({ 'alpha.md': skill('alpha', 'Alpha.', 'mcp: one http://a/mcp\n') });
  const before = f.turn().loaded;
  writeFileSync(join(f.dir, 'beta.md'), skill('beta', 'Beta.', 'mcp: one http://b/mcp\n'));
  const { result, lines } = await logged(f.turn);
  assert.equal(result.loaded, before);
  assert.deepEqual(lines.map((l) => [l.level, l.msg]), [['warn', 'skills not reloaded: their MCP servers cannot be combined']]);
  assert.match(String(lines[0]!.error), /used for both/);
});

test('a run in progress keeps the skills and servers it began with', async () => {
  const one = await fakeMcp();
  const f = fixture({ 'alpha.md': skill('alpha', 'Alpha one.', `mcp: one ${one.url}\n`) });
  try {
    const running = f.reload.begin();
    assert.equal(await running.loaded.hub.call('one', 'wait', { ms: 1 }), 'waited');

    // Another conversation's turn starts after the skill lost its server and its text changed.
    writeFileSync(join(f.dir, 'alpha.md'), skill('alpha', 'Alpha two.'));
    const other = f.turn();
    assert.equal(other.skillsReloaded, true);
    assert.equal((await call(other.loaded, 'load_skill', { name: 'alpha' })).procedure, 'Alpha two.');
    assert.deepEqual(other.loaded.hub.servers, []);

    // The first run sees none of it, and its server still answers on the same connection.
    assert.equal(running.skillsReloaded, false);
    assert.equal((await call(running.loaded, 'load_skill', { name: 'alpha' })).procedure, 'Alpha one.');
    assert.deepEqual(await call(running.loaded, 'skill_tool', { server: 'one', tool: 'wait', arguments: { ms: 1 } }), { result: 'waited', truncated: false });
    assert.equal(one.methods.filter((m) => m === 'initialize').length, 1);

    // When it ends, the connection nobody can use any more is closed: a call
    // through the old hub would have to connect again.
    running.end();
    assert.equal(await running.loaded.hub.call('one', 'wait', { ms: 1 }), 'waited');
    assert.equal(one.methods.filter((m) => m === 'initialize').length, 2);
  } finally {
    await f.reload.close();
    await one.close();
  }
});

test('skills that share a server each list their own tools, on one connection', async () => {
  const server = await fakeMcp(['mail_read', 'mail_send', 'cal_list', 'cal_add']);
  const mcp = (tools: string) => `mcp: workspace ${server.url} tools=${tools}\n`;
  const f = fixture({
    'mail.md': skill('mail', 'Mail.', mcp('mail_read,mail_send')),
    'cal.md': skill('cal', 'Calendar.', mcp('cal_list')),
    'plain.md': skill('plain', 'No server.'),
  });
  const listed = async (loaded: Loaded, name: string) => ((await call(loaded, 'load_skill', { name })).tools as Array<{ server: string; tool: string }>).map((t) => `${t.server}/${t.tool}`);
  try {
    let loaded = f.turn().loaded;
    assert.deepEqual(loaded.hub.servers, ['workspace']);
    assert.deepEqual(await listed(loaded, 'mail'), ['workspace/mail_read', 'workspace/mail_send']);
    assert.deepEqual(await listed(loaded, 'cal'), ['workspace/cal_list']);
    // skill_tool reaches a tool from either skill, and nothing outside both lists.
    const tool = (name: string) => call(loaded, 'skill_tool', { server: 'workspace', tool: name, arguments: {} });
    assert.deepEqual(await tool('mail_send'), { result: 'mail_send', truncated: false });
    assert.deepEqual(await tool('cal_list'), { result: 'cal_list', truncated: false });
    assert.match((await logged(() => tool('cal_add'))).result.error, /has no tool "cal_add"; it has: mail_read, mail_send, cal_list$/);
    assert.equal(server.methods.filter((m) => m === 'initialize').length, 1);

    // One skill's list changes: its load lists the new tools, and the union follows.
    writeFileSync(join(f.dir, 'cal.md'), skill('cal', 'Calendar.', mcp('cal_list,cal_add')));
    const { result, lines } = await logged(f.turn);
    loaded = result.loaded;
    assert.deepEqual([lines[0]!.skillsChanged, lines[0]!.mcpChanged, lines[0]!.mcpAdded, lines[0]!.mcpRemoved], [['cal'], ['workspace'], [], []]);
    assert.deepEqual(await listed(loaded, 'cal'), ['workspace/cal_list', 'workspace/cal_add']);
    assert.deepEqual(await listed(loaded, 'mail'), ['workspace/mail_read', 'workspace/mail_send']);
    assert.deepEqual(await tool('cal_add'), { result: 'cal_add', truncated: false });
    assert.deepEqual(await tool('mail_read'), { result: 'mail_read', truncated: false });
    // Still one connection at a time: the old one was replaced, not added to.
    assert.equal(server.methods.filter((m) => m === 'initialize').length, 2);

    // A skill with no tools= line lists everything the connection offers.
    writeFileSync(join(f.dir, 'all.md'), skill('all', 'All.', `mcp: workspace ${server.url}\n`));
    loaded = f.turn().loaded;
    assert.deepEqual(await listed(loaded, 'all'), ['workspace/wait', 'workspace/mail_read', 'workspace/mail_send', 'workspace/cal_list', 'workspace/cal_add']);
    assert.deepEqual(await listed(loaded, 'cal'), ['workspace/cal_list', 'workspace/cal_add']);
  } finally {
    await f.reload.close();
    await server.close();
  }
});

test('a server one skill names lists what it did before', async () => {
  const server = await fakeMcp(['a', 'b']);
  const f = fixture({ 'whole.md': skill('whole', 'Whole.', `mcp: s ${server.url}\n`) });
  const g = fixture({ 'part.md': skill('part', 'Part.', `mcp: s ${server.url} tools=a\n`) });
  try {
    assert.deepEqual((await call(f.turn().loaded, 'load_skill', { name: 'whole' })).tools.map((t: any) => t.tool), ['wait', 'a', 'b']);
    assert.deepEqual((await call(g.turn().loaded, 'load_skill', { name: 'part' })).tools.map((t: any) => t.tool), ['a']);
  } finally {
    await f.reload.close();
    await g.reload.close();
    await server.close();
  }
});

test('the load_skill log line carries the size of what was returned', async () => {
  const f = fixture();
  const { result, lines } = await logged(() => call(f.turn().loaded, 'load_skill', { name: 'alpha' }));
  assert.deepEqual(lines.map((l) => [l.msg, l.skill, l.found, l.chars]), [['load_skill', 'alpha', true, JSON.stringify(result).length]]);
  const missing = await logged(() => call(f.turn().loaded, 'load_skill', { name: 'nope' }));
  assert.deepEqual([missing.lines[0]!.found, missing.lines[0]!.chars], [false, JSON.stringify(missing.result).length]);
});

test('a skill that names an unset token variable is loaded, with a warning that names both', async () => {
  const f = fixture();
  writeFileSync(join(f.dir, 'gh.md'), skill('gh', 'GitHub.', 'mcp: github http://gh/mcp bearer=GWEN_TEST_UNSET_TOKEN\n'));
  const { result, lines } = await logged(f.turn);
  assert.equal(result.loaded.skills.get('gh')!.body, 'GitHub.');
  const warning = lines.find((l) => l.level === 'warn')!;
  assert.deepEqual([warning.msg, warning.skill, warning.variable], ['skill names an environment variable that is not set', 'gh', 'GWEN_TEST_UNSET_TOKEN']);
  // As at start: the text loads, and the server is refused when it is used.
  assert.match((await call(result.loaded, 'load_skill', { name: 'gh' })).unreachable[0].error, /GWEN_TEST_UNSET_TOKEN is not set/);
  assert.deepEqual((await logged(f.turn)).lines, []);
});

test('with hot reload off, nothing is read again', async () => {
  const f = fixture(undefined, false);
  const before = f.turn().loaded;
  writeFileSync(join(f.dir, 'beta.md'), skill('beta', 'Beta.'));
  writeFileSync(f.personaFile, 'Someone else.');
  const { result, lines } = await logged(f.turn);
  assert.equal(result.loaded, before);
  assert.deepEqual(lines, []);
});

test('GWEN_HOT_RELOAD is on unless it says off', async () => {
  const { loadConfig } = await import('../src/config.js');
  const personaFile = join(mkdtempSync(join(tmpdir(), 'gwen-cfg-')), 'SOUL.md');
  writeFileSync(personaFile, 'p\n');
  const saved = { ...process.env };
  try {
    Object.assign(process.env, { OPENROUTER_API_KEY: 'k', GWEN_PERSONA_FILE: personaFile, GWEN_ADAPTERS: 'cli' });
    delete process.env.GWEN_SANDBOX_HOST;
    delete process.env.GWEN_HOT_RELOAD;
    assert.equal(loadConfig().hotReload, true);
    assert.equal(loadConfig().personaFile, personaFile);
    for (const off of ['off', '0', 'false', 'no']) {
      process.env.GWEN_HOT_RELOAD = off;
      assert.equal(loadConfig().hotReload, false);
    }
    process.env.GWEN_HOT_RELOAD = 'on';
    assert.equal(loadConfig().hotReload, true);
    process.env.GWEN_HOT_RELOAD = 'maybe';
    assert.throws(() => loadConfig(), /GWEN_HOT_RELOAD must be one of/);
  } finally {
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
    Object.assign(process.env, saved);
  }
});

// Whole turns through Gwen against a scripted model.

function config(root: string, baseUrl: string): Config {
  const model = { maxSteps: 8, baseUrl, apiKey: '', requestTimeoutMs: 5000, idleTimeoutMs: 0 };
  return {
    openrouterKey: 'k',
    front: { ...model, model: 'fake', maxOutputTokens: 512 },
    history: { maxChars: 120_000, maxResultChars: 20_000 },
    handoff: { maxResumes: 3, stallNotes: 0, inputTokens: 0, items: 0 },
    research: { ...model, model: 'fake', timeoutMs: 1000, maxCostUsd: 1 },
    jev: { model: 'fake', timeoutMs: 1 },
    memory: { url: 'http://127.0.0.1:9', key: '', banks: { user: 'u', self: 's' }, libraryBank: 'l', prefetchTimeoutMs: 1, prefetchMaxTokens: 1 },
    web: { searxngUrl: 'http://127.0.0.1:9', firecrawlUrl: 'http://127.0.0.1:9' },
    mcp: { callTimeoutMs: 1000 },
    sandbox: null,
    dataDir: join(root, 'data'),
    skillsDir: join(root, 'skills'),
    persona: 'You are Gwen.',
    personaFile: join(root, 'SOUL.md'),
    hotReload: true,
    ownerName: 'Owner',
    timeZone: 'UTC',
    adapters: ['cli'],
    buzz: null,
    telegram: null,
  };
}

async function service(script: (request: FakeRequest) => FakeReply | Promise<FakeReply>) {
  const root = mkdtempSync(join(tmpdir(), 'gwen-reload-turns-'));
  mkdirSync(join(root, 'skills'));
  writeFileSync(join(root, 'skills', 'alpha.md'), skill('alpha', 'Alpha one.'));
  writeFileSync(join(root, 'SOUL.md'), 'You are Gwen.');
  const model = await fakeModel(script);
  const gwen = new Gwen(config(root, model.url));
  const sent: string[] = [];
  const adapter: ChatAdapter = {
    name: 'cli',
    start: async () => {},
    send: async (_conversation, text) => void sent.push(text),
    typing: () => () => {},
    stop: async () => {},
  };
  gwen.register(adapter);
  const fire = (conversationId = 'cli:local') =>
    gwen.deliverScheduled({
      id: 's1',
      name: 'job',
      cron: '* * * * *',
      prompt: 'Do the job.',
      target: { adapter: 'cli', conversationId, replyRef: null },
      createdAt: new Date().toISOString(),
    });
  const close = async () => {
    await gwen.stop();
    await model.close();
  };
  return { root, gwen, model, sent, fire, close };
}

const instructions = (request: FakeRequest) => String(request.body.instructions);
const toolNames = (request: FakeRequest) => (request.body.tools as Array<{ name: string }>).map((t) => t.name);

test('the turn after a change runs on the new skills and persona, and its log line says so', async () => {
  const s = await service(() => ({ text: 'Done.' }));
  try {
    const { lines } = await logged(async () => {
      s.fire();
      await s.gwen.idle();
      writeFileSync(join(s.root, 'skills', 'beta.md'), skill('beta', 'Beta.', 'mcp: one http://127.0.0.1:9/mcp\n'));
      writeFileSync(join(s.root, 'SOUL.md'), 'You are Gwen, and brief.');
      s.fire();
      await s.gwen.idle();
      s.fire();
      await s.gwen.idle();
    });
    const [first, second, third] = s.model.requests;
    assert.match(instructions(first!), /^You are Gwen\.\n[\s\S]*- alpha: About alpha\.$/);
    assert.ok(toolNames(first!).includes('load_skill') && !toolNames(first!).includes('skill_tool'));
    assert.match(instructions(second!), /^You are Gwen, and brief\.\n[\s\S]*- alpha: About alpha\.\n- beta: About beta\.$/);
    // The tool list is new too: a skill with a server brings skill_tool.
    assert.ok(toolNames(second!).includes('skill_tool'));
    assert.equal(instructions(third!), instructions(second!));
    const turns = lines.filter((l) => l.msg === 'turn');
    assert.deepEqual(turns.map((l) => [l.skillsReloaded, l.personaReloaded]), [[undefined, undefined], [true, true], [undefined, undefined]]);
    assert.equal(lines.filter((l) => l.msg === 'reloaded').length, 1);
  } finally {
    await s.close();
  }
});

test('a change during a run reaches other turns and not that run', async () => {
  let release = () => {};
  const held = new Promise<void>((resolve) => (release = resolve));
  // Conversation a: one tool round, held open at the model, then its answer.
  // Conversation b: starts while a is held, after the files changed.
  const s = await service(async ({ body }) => {
    const input = Array.isArray(body.input) ? (body.input as Array<{ type?: string }>) : [];
    if (body.session_id === 'cli:b') return { text: 'B done.' };
    if (input.some((item) => item.type === 'function_call_output')) return { text: 'A done.' };
    await held;
    return { calls: [{ name: 'load_skill', arguments: { name: 'alpha' } }] };
  });
  try {
    s.fire('cli:a');
    while (s.model.requests.length < 1) await new Promise((resolve) => setTimeout(resolve, 5));
    writeFileSync(join(s.root, 'skills', 'alpha.md'), skill('alpha', 'Alpha two.'));
    writeFileSync(join(s.root, 'SOUL.md'), 'You are someone else.');
    s.fire('cli:b');
    while (!s.sent.includes('B done.')) await new Promise((resolve) => setTimeout(resolve, 5));
    release();
    await s.gwen.idle();
    const of = (id: string) => s.model.requests.filter((r) => r.body.session_id === id);
    assert.match(instructions(of('cli:b')[0]!), /^You are someone else\./);
    // The run that was in progress: its second request is on the persona it
    // began with, and the skill it loaded after the change is the old text.
    const [, after] = of('cli:a');
    assert.match(instructions(after!), /^You are Gwen\.\n/);
    assert.match(JSON.stringify(after!.body.input), /Alpha one\./);
    assert.doesNotMatch(JSON.stringify(after!.body.input), /Alpha two\./);
    assert.deepEqual(s.sent.sort(), ['A done.', 'B done.']);
  } finally {
    release();
    await s.close();
  }
});

test('an automatic resume is a new turn: it gets the new skills and the chain carries on', async () => {
  const NOTE = 'Task: do the job.\n\nDone: looked once.\n\nState: nothing.\n\nNext:\n1. Look again.\n\nOpen: nothing.';
  let s!: Awaited<ReturnType<typeof service>>;
  // A tool round, a failed request, the note, then the resume's answer. The
  // skill files change while the first run is asked for its note.
  const replies: FakeReply[] = [{ calls: [{ name: 'search_history', arguments: { query: 'job' } }] }, { status: 400 }, { text: NOTE }, { text: 'Job done.' }];
  s = await service(({ index }) => {
    if (index === 2) {
      writeFileSync(join(s.root, 'skills', 'alpha.md'), 'broken in the middle of a task');
      writeFileSync(join(s.root, 'skills', 'beta.md'), skill('beta', 'Beta.'));
    }
    return replies[index] ?? { status: 400 };
  });
  try {
    const { lines } = await logged(async () => {
      s.fire();
      await s.gwen.idle();
    });
    assert.equal(s.model.requests.length, 4);
    const [, , note, resume] = s.model.requests;
    assert.doesNotMatch(instructions(note!), /beta/);
    assert.match(String(resume!.body.input), /^\[Automatic resume 1 of 3\./);
    // The broken file stands at its last good version; the new one is there.
    assert.match(instructions(resume!), /- alpha: About alpha\.\n- beta: About beta\.$/);
    assert.deepEqual(s.sent, ['Job done.']);
    const turns = lines.filter((l) => l.msg === 'turn');
    assert.deepEqual(turns.map((l) => [l.kind, l.skillsReloaded]), [['schedule', undefined], ['resume', true]]);
  } finally {
    await s.close();
  }
});
