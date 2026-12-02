import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { runProfileCli } from '../src/profile-cli.js';

// WP-01: the profile CLI. `node dist/profile-cli.js list|show|set <name>`,
// with the profile directory and the selector file named by GWEN_PROFILES_DIR
// and GWEN_PROFILE_FILE. Written before src/profile-cli.ts exists, so these
// fail at import until job B adds it.

function dir(): string {
  return mkdtempSync(join(tmpdir(), 'gwen-profile-'));
}

/** A fresh profiles dir with two profiles and a selector, plus the env for it. */
function fixture(active: string | undefined): {
  /** The root temp dir: remove this in `finally`. */
  root: string;
  env: Record<string, string>;
  selector: string;
} {
  const root = dir();
  const profiles = join(root, 'profiles');
  const selector = join(root, 'model-profile');
  mkdirSync(profiles);
  writeFileSync(join(profiles, 'local.env'), 'GWEN_FRONT_MODEL=qwen3.8-27b-uncensored\n');
  writeFileSync(join(profiles, 'openrouter.env'), 'GWEN_FRONT_MODEL=@preset/gwen-front\n');
  if (active !== undefined) writeFileSync(selector, `${active}\n`);
  return {
    root,
    env: { GWEN_PROFILES_DIR: profiles, GWEN_PROFILE_FILE: selector },
    selector,
  };
}

test('the CLI lists one profile per line and stars the active one', () => {
  const f = fixture('local');
  try {
    const out: string[] = [];
    const code = runProfileCli(['list'], f.env, (s) => out.push(s));
    assert.equal(code, 0);
    assert.deepEqual(out, ['* local', '  openrouter']);
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test('the CLI prints (none) for show when there is no selector file', () => {
  const f = fixture(undefined);
  try {
    const out: string[] = [];
    const code = runProfileCli(['show'], f.env, (s) => out.push(s));
    assert.equal(code, 0);
    assert.deepEqual(out, ['(none)']);
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test('the CLI set writes the selector and exits 0', () => {
  const f = fixture('local');
  try {
    const out: string[] = [];
    const code = runProfileCli(['set', 'openrouter'], f.env, (s) => out.push(s));
    assert.equal(code, 0);
    assert.deepEqual(out, ['profile set to openrouter; gwen restarts when idle']);
    assert.equal(readFileSync(f.selector, 'utf8'), 'openrouter\n');
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test('the CLI set on an unknown profile exits 1, names it, and leaves the selector alone', () => {
  const f = fixture('local');
  try {
    const out: string[] = [];
    const code = runProfileCli(['set', 'nope'], f.env, (s) => out.push(s));
    assert.equal(code, 1);
    assert.equal(out.length, 1, `expected one message, got ${JSON.stringify(out)}`);
    assert.ok(out[0]!.includes('nope'), `the message must name the profile, got ${JSON.stringify(out[0])}`);
    assert.equal(readFileSync(f.selector, 'utf8'), 'local\n');
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test('the CLI exits 2 with a usage line when there are no arguments', () => {
  const f = fixture('local');
  try {
    const out: string[] = [];
    const code = runProfileCli([], f.env, (s) => out.push(s));
    assert.equal(code, 2);
    assert.equal(out.length, 1, `expected one usage line, got ${JSON.stringify(out)}`);
    assert.match(out[0]!, /usage/i);
    // The selector is untouched by a usage error.
    assert.equal(readFileSync(f.selector, 'utf8'), 'local\n');
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});
