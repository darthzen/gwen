import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Clip, WORK_STATE_COMMAND, fingerprint, shellQuote } from '../src/sandbox.js';

test('shellQuote makes any text one shell word', () => {
  assert.equal(shellQuote('echo hi'), "'echo hi'");
  assert.equal(shellQuote("it's $HOME"), "'it'\\''s $HOME'");
});

test('fingerprint matches the form ssh-keygen prints', () => {
  // sha256 of the empty string, base64 without padding.
  assert.equal(fingerprint(Buffer.alloc(0)), 'SHA256:47DEQpj8HBSa+/TImW+5JCeuQeRkm5NMpJWZG3hSuFU');
});

test('short output is returned whole', () => {
  const clip = new Clip(4, 4);
  clip.add('abc');
  clip.add('def');
  assert.equal(clip.text(), 'abcdef');
  assert.equal(clip.truncated, false);
});

test('long output keeps its start and its end and says what was dropped', () => {
  const clip = new Clip(4, 4);
  for (const chunk of ['ab', 'cdef', 'ghij', 'klmn']) clip.add(chunk);
  assert.equal(clip.truncated, true);
  assert.equal(clip.text(), 'abcd\n[... 6 characters omitted ...]\nklmn');
});

const hasTools = ['git', 'sha256sum', 'find'].every((tool) => spawnSync('bash', ['-c', `command -v ${tool}`]).status === 0);

test('the work state changes with a commit, a branch or a clone, and with nothing else', { skip: !hasTools }, () => {
  const home = mkdtempSync(join(tmpdir(), 'gwen-home-'));
  const env = { ...process.env, HOME: home, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' };
  const sh = (command: string, cwd = home) => execFileSync('bash', ['-c', command], { cwd, env, encoding: 'utf8' }).trim();
  const state = () => sh(WORK_STATE_COMMAND);
  const git = 'git -c user.name=t -c user.email=t@example.invalid';

  const empty = state();
  assert.match(empty, /^[0-9a-f]{64}$/);
  assert.equal(state(), empty);

  const repo = join(home, 'src', 'spec');
  mkdirSync(repo, { recursive: true });
  sh(`git init -q -b main && echo one > a && git add a && ${git} commit -q -m one`, repo);
  const one = state();
  assert.notEqual(one, empty);

  // An edit, a new file and a staged change are not commits.
  writeFileSync(join(repo, 'a'), 'edited\n');
  writeFileSync(join(repo, 'b'), 'new\n');
  sh('git add b', repo);
  assert.equal(state(), one);

  sh(`${git} commit -q -am two`, repo);
  const two = state();
  assert.notEqual(two, one);

  sh('git branch topic', repo);
  const three = state();
  assert.notEqual(three, two);

  // Tool caches and dependencies are not her work.
  for (const dir of [join(home, '.cache', 'x'), join(repo, 'node_modules', 'dep')]) {
    mkdirSync(dir, { recursive: true });
    sh(`git init -q -b main && ${git} commit -q --allow-empty -m x`, dir);
  }
  assert.equal(state(), three);
});
