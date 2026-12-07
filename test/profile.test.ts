import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { loadConfig } from '../src/config.js';
import {
  PROFILE_KEY,
  activeProfile,
  applyProfile,
  drainThenExit,
  listProfiles,
  parseProfileCommand,
  readProfile,
  setProfile,
  watchProfile,
} from '../src/profile.js';

// WP-01: the model-profile switch. A profile is an env-style file that may set
// only GWEN_FRONT_* / GWEN_RESEARCH_* variables; the active one is named in a
// selector file outside git. These are the tests, written before the module:
// they fail at import until job B adds src/profile.ts.

/** A temp dir for one test. Every test removes its own in `finally`. */
function dir(): string {
  return mkdtempSync(join(tmpdir(), 'gwen-profile-'));
}

/** Poll `check` every 10 ms, up to 2 s, then fail with what the test wanted. */
async function waitFor(check: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 2_000;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out after 2 s waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

test('PROFILE_KEY accepts only GWEN_FRONT_*, GWEN_RESEARCH_* and TELEGRAM_PEER_MAX_TURNS', () => {
  for (const ok of ['GWEN_FRONT_MODEL', 'GWEN_RESEARCH_BASE_URL', 'GWEN_FRONT_IDLE_TIMEOUT_MS', 'TELEGRAM_PEER_MAX_TURNS']) {
    assert.ok(PROFILE_KEY.test(ok), `${ok} should be allowed`);
  }
  for (const bad of ['OPENROUTER_API_KEY', 'PATH', 'GWEN_PERSONA_FILE', 'GWEN_DATA_DIR', 'GWEN_FRONT_', 'TELEGRAM_BOT_TOKEN', 'TELEGRAM_PEERS', 'TELEGRAM_PEER_MAX_TURNS_X']) {
    assert.ok(!PROFILE_KEY.test(bad), `${bad} should be rejected`);
  }
});

test('readProfile keeps an equals sign that is inside the value', () => {
  const d = dir();
  try {
    writeFileSync(join(d, 'local.env'), 'GWEN_FRONT_BASE_URL=http://h:8080/v1?a=b\n');
    assert.deepEqual(readProfile(d, 'local'), {
      vars: { GWEN_FRONT_BASE_URL: 'http://h:8080/v1?a=b' },
      ignored: [],
    });
  } finally {
    rmSync(d, { recursive: true, force: true });
  }
});

test('readProfile skips blank lines and lines starting with a hash', () => {
  const d = dir();
  try {
    writeFileSync(
      join(d, 'local.env'),
      '# a comment\n\nGWEN_FRONT_MODEL=qwen3.8-27b-uncensored\n   \n#another comment\n',
    );
    assert.deepEqual(readProfile(d, 'local').vars, { GWEN_FRONT_MODEL: 'qwen3.8-27b-uncensored' });
  } finally {
    rmSync(d, { recursive: true, force: true });
  }
});

test('readProfile gives an empty value as an empty string', () => {
  const d = dir();
  try {
    writeFileSync(join(d, 'local.env'), 'GWEN_FRONT_API_KEY=\n');
    assert.deepEqual(readProfile(d, 'local').vars, { GWEN_FRONT_API_KEY: '' });
  } finally {
    rmSync(d, { recursive: true, force: true });
  }
});

test('readProfile sends a key outside the profile namespace to ignored', () => {
  const d = dir();
  try {
    writeFileSync(join(d, 'local.env'), 'GWEN_FRONT_MODEL=m\nOPENROUTER_API_KEY=x\nPATH=x\n');
    const result = readProfile(d, 'local');
    assert.deepEqual(result.vars, { GWEN_FRONT_MODEL: 'm' });
    assert.deepEqual(result.ignored, ['OPENROUTER_API_KEY', 'PATH']);
  } finally {
    rmSync(d, { recursive: true, force: true });
  }
});

test('readProfile throws on a missing file', () => {
  const d = dir();
  try {
    assert.throws(() => readProfile(d, 'local'), /local/);
  } finally {
    rmSync(d, { recursive: true, force: true });
  }
});

test('readProfile throws on a name that is not a bare profile name', () => {
  const d = dir();
  try {
    assert.throws(() => readProfile(d, '../etc'), /etc/);
  } finally {
    rmSync(d, { recursive: true, force: true });
  }
});

test('readProfile throws on a line with no equals sign', () => {
  const d = dir();
  try {
    writeFileSync(join(d, 'local.env'), 'GWEN_FRONT_MODEL=m\nnot a pair\n');
    assert.throws(() => readProfile(d, 'local'), /not a pair/);
  } finally {
    rmSync(d, { recursive: true, force: true });
  }
});

test('activeProfile returns undefined when the selector file is missing', () => {
  const d = dir();
  try {
    assert.equal(activeProfile(join(d, 'model-profile')), undefined);
  } finally {
    rmSync(d, { recursive: true, force: true });
  }
});

test('activeProfile returns undefined for an empty selector file', () => {
  const d = dir();
  try {
    writeFileSync(join(d, 'model-profile'), '');
    assert.equal(activeProfile(join(d, 'model-profile')), undefined);
  } finally {
    rmSync(d, { recursive: true, force: true });
  }
});

test('activeProfile returns the first line, trimmed', () => {
  const d = dir();
  try {
    writeFileSync(join(d, 'model-profile'), 'local\n');
    assert.equal(activeProfile(join(d, 'model-profile')), 'local');
  } finally {
    rmSync(d, { recursive: true, force: true });
  }
});

test('activeProfile ignores surrounding spaces and any later lines', () => {
  const d = dir();
  try {
    writeFileSync(join(d, 'model-profile'), '  local  \nextra\n');
    assert.equal(activeProfile(join(d, 'model-profile')), 'local');
  } finally {
    rmSync(d, { recursive: true, force: true });
  }
});

test('applyProfile changes nothing when dir is empty', () => {
  const d = dir();
  try {
    writeFileSync(join(d, 'model-profile'), 'local\n');
    const env: Record<string, string> = { GWEN_FRONT_MODEL: '@preset/gwen-front' };
    const before = { ...env };
    const result = applyProfile(env, { dir: '', file: join(d, 'model-profile') });
    assert.deepEqual(result, { name: undefined, applied: [], ignored: [] });
    assert.deepEqual(env, before);
  } finally {
    rmSync(d, { recursive: true, force: true });
  }
});

test('applyProfile changes nothing when there is no active profile', () => {
  const d = dir();
  try {
    writeFileSync(join(d, 'local.env'), 'GWEN_FRONT_MODEL=m\n');
    const env: Record<string, string> = { GWEN_FRONT_MODEL: '@preset/gwen-front' };
    const before = { ...env };
    const result = applyProfile(env, { dir: d, file: join(d, 'model-profile') });
    assert.deepEqual(result, { name: undefined, applied: [], ignored: [] });
    assert.deepEqual(env, before);
  } finally {
    rmSync(d, { recursive: true, force: true });
  }
});

test('applyProfile overwrites existing values and reports applied in file order', () => {
  const d = dir();
  try {
    writeFileSync(
      join(d, 'local.env'),
      'GWEN_RESEARCH_BASE_URL=http://r/v1\nOPENROUTER_API_KEY=x\nGWEN_FRONT_MODEL=qwen3.8-27b-uncensored\nGWEN_FRONT_BASE_URL=http://l/v1\n',
    );
    writeFileSync(join(d, 'model-profile'), 'local\n');
    const env: Record<string, string> = {
      GWEN_FRONT_MODEL: '@preset/gwen-front',
      GWEN_FRONT_BASE_URL: 'https://openrouter.ai/api/v1',
      KEEP_ME: 'kept',
    };
    const result = applyProfile(env, { dir: d, file: join(d, 'model-profile') });
    assert.equal(result.name, 'local');
    // File order, not sorted order: the research line comes first in the file.
    assert.deepEqual(result.applied, ['GWEN_RESEARCH_BASE_URL', 'GWEN_FRONT_MODEL', 'GWEN_FRONT_BASE_URL']);
    assert.deepEqual(result.ignored, ['OPENROUTER_API_KEY']);
    assert.equal(env.GWEN_FRONT_MODEL, 'qwen3.8-27b-uncensored');
    assert.equal(env.GWEN_FRONT_BASE_URL, 'http://l/v1');
    assert.equal(env.GWEN_RESEARCH_BASE_URL, 'http://r/v1');
    assert.equal(env.KEEP_ME, 'kept');
    assert.ok(!('OPENROUTER_API_KEY' in env), 'an ignored key must not reach env');
  } finally {
    rmSync(d, { recursive: true, force: true });
  }
});

test('applyProfile sets an empty value to an empty string', () => {
  const d = dir();
  try {
    writeFileSync(join(d, 'local.env'), 'GWEN_FRONT_BASE_URL=\n');
    writeFileSync(join(d, 'model-profile'), 'local\n');
    const env: Record<string, string> = { GWEN_FRONT_BASE_URL: 'https://openrouter.ai/api/v1' };
    const result = applyProfile(env, { dir: d, file: join(d, 'model-profile') });
    assert.deepEqual(result.applied, ['GWEN_FRONT_BASE_URL']);
    assert.equal(env.GWEN_FRONT_BASE_URL, '');
  } finally {
    rmSync(d, { recursive: true, force: true });
  }
});

test('applyProfile reports an unknown profile as an error and leaves env unchanged', () => {
  const d = dir();
  try {
    writeFileSync(join(d, 'model-profile'), 'nope\n');
    const env: Record<string, string> = { GWEN_FRONT_MODEL: '@preset/gwen-front' };
    const before = structuredClone(env);
    const result = applyProfile(env, { dir: d, file: join(d, 'model-profile') });
    assert.equal(result.name, 'nope');
    assert.equal(result.error?.includes('nope'), true, `error should name the profile, got ${result.error}`);
    assert.deepEqual(result.applied, []);
    assert.deepEqual(env, before, 'a bad profile must not touch env');
  } finally {
    rmSync(d, { recursive: true, force: true });
  }
});

test('setProfile writes the name and a newline', () => {
  const d = dir();
  try {
    writeFileSync(join(d, 'local.env'), 'GWEN_FRONT_MODEL=m\n');
    const file = join(d, 'model-profile');
    setProfile(d, file, 'local');
    assert.equal(readFileSync(file, 'utf8'), 'local\n');
  } finally {
    rmSync(d, { recursive: true, force: true });
  }
});

test('setProfile leaves no tmp file behind', () => {
  const d = dir();
  try {
    writeFileSync(join(d, 'local.env'), 'GWEN_FRONT_MODEL=m\n');
    setProfile(d, join(d, 'model-profile'), 'local');
    assert.deepEqual(
      readdirSync(d).filter((n) => n.endsWith('.tmp')),
      [],
    );
  } finally {
    rmSync(d, { recursive: true, force: true });
  }
});

test('setProfile throws on an unknown name and leaves the selector unchanged', () => {
  const d = dir();
  try {
    writeFileSync(join(d, 'local.env'), 'GWEN_FRONT_MODEL=m\n');
    const file = join(d, 'model-profile');
    writeFileSync(file, 'local\n');
    assert.throws(() => setProfile(d, file, 'nope'), /nope/);
    assert.equal(readFileSync(file, 'utf8'), 'local\n');
  } finally {
    rmSync(d, { recursive: true, force: true });
  }
});

test('listProfiles returns sorted .env basenames and excludes anything else', () => {
  const d = dir();
  try {
    writeFileSync(join(d, 'local.env'), 'GWEN_FRONT_MODEL=m\n');
    writeFileSync(join(d, 'openrouter.env'), 'GWEN_FRONT_MODEL=m\n');
    writeFileSync(join(d, 'alpha.env'), 'GWEN_FRONT_MODEL=m\n');
    writeFileSync(join(d, 'README'), 'not a profile\n');
    assert.deepEqual(listProfiles(d), ['alpha', 'local', 'openrouter']);
  } finally {
    rmSync(d, { recursive: true, force: true });
  }
});

test('listProfiles returns an empty list for a missing dir and for an empty dir', () => {
  const d = dir();
  try {
    assert.deepEqual(listProfiles(join(d, 'nothing')), []);
    assert.deepEqual(listProfiles(''), []);
  } finally {
    rmSync(d, { recursive: true, force: true });
  }
});

test('watchProfile calls onChange once when the selector names another profile', async () => {
  const d = dir();
  try {
    const file = join(d, 'model-profile');
    writeFileSync(file, 'alpha\n');
    const seen: Array<string | undefined> = [];
    const stop = watchProfile(file, (name) => seen.push(name), 20);
    try {
      // Let the watch record its starting name.
      await new Promise((resolve) => setTimeout(resolve, 100));
      writeFileSync(file, 'beta\n');
      await waitFor(() => seen.length > 0, 'onChange to fire for the switch to beta');
      await new Promise((resolve) => setTimeout(resolve, 120));
      assert.deepEqual(seen, ['beta'], 'the new name must be reported exactly once');
    } finally {
      stop();
    }
  } finally {
    rmSync(d, { recursive: true, force: true });
  }
});

test('watchProfile does not call onChange when the same name is rewritten', async () => {
  const d = dir();
  try {
    const file = join(d, 'model-profile');
    writeFileSync(file, 'alpha\n');
    const seen: Array<string | undefined> = [];
    const stop = watchProfile(file, (name) => seen.push(name), 20);
    try {
      await new Promise((resolve) => setTimeout(resolve, 100));
      writeFileSync(file, 'alpha\n');
      writeFileSync(file, ' alpha \n');
      await new Promise((resolve) => setTimeout(resolve, 200));
      assert.deepEqual(seen, [], `rewriting the same name must not fire: ${JSON.stringify(seen)}`);
    } finally {
      stop();
    }
  } finally {
    rmSync(d, { recursive: true, force: true });
  }
});

test('watchProfile stops calling after the stop function runs', async () => {
  const d = dir();
  try {
    const file = join(d, 'model-profile');
    writeFileSync(file, 'alpha\n');
    const seen: Array<string | undefined> = [];
    const stop = watchProfile(file, (name) => seen.push(name), 20);
    stop();
    writeFileSync(file, 'beta\n');
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.deepEqual(seen, [], `a stopped watch must not fire: ${JSON.stringify(seen)}`);
  } finally {
    rmSync(d, { recursive: true, force: true });
  }
});

test('parseProfileCommand reads the command, its argument, and everything it rejects', () => {
  const cases: Array<[string, { kind: 'show' } | { kind: 'set'; name: string } | undefined]> = [
    ['/profile', { kind: 'show' }],
    ['  /profile  ', { kind: 'show' }],
    ['/profile   ', { kind: 'show' }],
    ['/PROFILE', { kind: 'show' }],
    ['/profile local', { kind: 'set', name: 'local' }],
    ['  /profile local  ', { kind: 'set', name: 'local' }],
    ['/PROFILE Local', { kind: 'set', name: 'local' }],
    ['/profile OPENROUTER', { kind: 'set', name: 'openrouter' }],
    // Rejected:
    ['/profiles', undefined],
    ['/profiles local', undefined],
    ['please /profile x', undefined],
    ['/profile local extra', undefined],
    ['profile local', undefined],
    ['', undefined],
    ['/profilemodel', undefined],
  ];
  for (const [text, want] of cases) {
    assert.deepEqual(parseProfileCommand(text), want, `parseProfileCommand(${JSON.stringify(text)})`);
  }
});

test('drainThenExit shuts down once when idle resolves first', async () => {
  const calls: string[] = [];
  const shutdown = async (why: string) => void calls.push(why);
  // idle resolves well inside the timeout.
  await drainThenExit(
    () => new Promise<void>((resolve) => setTimeout(resolve, 10)),
    shutdown,
    50,
  );
  assert.deepEqual(calls, ['profile switch']);
});

test('drainThenExit shuts down after the timeout when idle never resolves', async () => {
  const calls: string[] = [];
  const started = Date.now();
  await drainThenExit(
    () => new Promise<void>(() => {}),
    async (why: string) => void calls.push(why),
    40,
  );
  const elapsed = Date.now() - started;
  assert.deepEqual(calls, ['profile switch']);
  assert.ok(elapsed >= 30, `the timer must actually wait, elapsed ${elapsed} ms`);
  assert.ok(elapsed < 500, `the wait must stay bounded, elapsed ${elapsed} ms`);
});

test('drainThenExit never calls shutdown twice', async () => {
  const calls: string[] = [];
  const shutdown = async (why: string) => void calls.push(why);
  // idle resolves, and the timeout would also have fired: only one call.
  await drainThenExit(() => Promise.resolve(), shutdown, 20);
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.deepEqual(calls, ['profile switch'], `shutdown called ${calls.length} times`);
});

/**
 * Run `work` with process.env replaced by `env`, then put the real one back.
 * The only test that touches the real process.env uses this, so the swap is
 * always undone even if the assertion throws.
 */
function withEnv<T>(env: Record<string, string>, work: () => T): T {
  const saved = process.env;
  try {
    process.env = env as typeof process.env;
    return work();
  } finally {
    process.env = saved;
  }
}

test('a profile reaches loadConfig: front moves, research stays', () => {
  const d = dir();
  const persona = join(d, 'persona.txt');
  const selector = join(d, 'model-profile');
  try {
    writeFileSync(persona, 'You are a test.\n');
    writeFileSync(
      join(d, 'local.env'),
      'GWEN_FRONT_MODEL=qwen3.8-27b-uncensored\nGWEN_FRONT_BASE_URL=http://llama-server.ai.svc.cluster.local:8080/v1\n',
    );
    writeFileSync(selector, 'local\n');

    // The minimal env loadConfig requires, at today's OpenRouter settings.
    const env: Record<string, string> = {
      GWEN_PERSONA_FILE: persona,
      OPENROUTER_API_KEY: 'test-key',
      GWEN_ADAPTERS: 'cli',
      GWEN_DATA_DIR: d,
      GWEN_FRONT_MODEL: '@preset/gwen-front',
    };

    const before = withEnv(env, () => loadConfig());
    assert.equal(before.front.model, '@preset/gwen-front');
    assert.equal(before.front.baseUrl, '');

    // Apply the local profile to that env, the way startup will.
    const applied = applyProfile(env, { dir: d, file: selector });
    assert.equal(applied.name, 'local');
    assert.equal(applied.error, undefined, `applyProfile reported an error: ${applied.error}`);

    const after = withEnv(env, () => loadConfig());
    assert.equal(after.front.model, 'qwen3.8-27b-uncensored');
    assert.equal(after.front.baseUrl, 'http://llama-server.ai.svc.cluster.local:8080/v1');
    // Research is in neither profile's changed set: it stays on OpenRouter.
    assert.equal(after.research.model, before.research.model);
    assert.equal(after.openrouterKey, 'test-key');
  } finally {
    rmSync(d, { recursive: true, force: true });
  }
});

test('applyProfile carries TELEGRAM_PEER_MAX_TURNS over the env value', () => {
  const d = dir();
  try {
    writeFileSync(join(d, 'local.env'), 'GWEN_FRONT_MODEL=m\nTELEGRAM_PEER_MAX_TURNS=1000000\n');
    const file = join(d, 'model-profile');
    writeFileSync(file, 'local\n');
    const env: NodeJS.ProcessEnv = { TELEGRAM_PEER_MAX_TURNS: '6' };
    const result = applyProfile(env, { dir: d, file });
    assert.deepEqual(result.applied, ['GWEN_FRONT_MODEL', 'TELEGRAM_PEER_MAX_TURNS']);
    assert.equal(env.TELEGRAM_PEER_MAX_TURNS, '1000000');
  } finally {
    rmSync(d, { recursive: true, force: true });
  }
});
