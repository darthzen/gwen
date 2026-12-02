import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  activeProfile,
  handleProfileCommand,
  sendStartupNotice,
  type ProfileAdapter,
  type ProfileMessage,
  type ProfileRuntime,
} from '../src/profile.js';

// WP-01: the wiring half of the switch, extracted into src/profile.ts so it can be
// driven with a fake adapter instead of a live main(). Six cases, per the brief:
// show; set success (notice and selector both written); set failure (no notice
// left); the not-configured reply; and the startup notice for both the matching and
// the mismatching case, including that the notice file is deleted.

/** An adapter that only records what was sent. */
class FakeAdapter implements ProfileAdapter {
  readonly name: string;
  readonly sent: Array<{ conversationId: string; text: string; replyRef: unknown }> = [];
  constructor(name = 'telegram') {
    this.name = name;
  }
  async send(conversationId: string, text: string, replyRef: unknown): Promise<void> {
    this.sent.push({ conversationId, text, replyRef });
  }
}

interface Fixture {
  root: string;
  dir: string;
  file: string;
  noticeFile: string;
  rt: Omit<ProfileRuntime, 'env'> & { env: NodeJS.ProcessEnv };
  message: (text: string) => ProfileMessage;
}

/** A profiles dir with `local` and `openrouter`, a selector, and a data dir. */
function fixture(active: string | undefined): Fixture {
  const root = mkdtempSync(join(tmpdir(), 'gwen-wiring-'));
  const dir = join(root, 'profiles');
  mkdirSync(dir);
  writeFileSync(join(dir, 'local.env'), 'GWEN_FRONT_MODEL=qwen3.8-27b-uncensored\n');
  writeFileSync(join(dir, 'openrouter.env'), 'GWEN_FRONT_MODEL=@preset/gwen-front\n');
  const file = join(root, 'model-profile');
  if (active !== undefined) writeFileSync(file, `${active}\n`);
  const noticeFile = join(root, 'profile-notice.json');
  return {
    root,
    dir,
    file,
    noticeFile,
    rt: {
      env: {},
      dir,
      file,
      drainMs: 120_000,
      front: { model: 'qwen3.8-27b-uncensored', baseUrl: 'http://llama-server.ai.svc.cluster.local:8080/v1' },
      noticeFile,
    },
    message: (text) => ({ conversationId: 'telegram:42', replyRef: { chatId: 42 }, text }),
  };
}

test('show reports the active profile, the front, and the list', async () => {
  const f = fixture('local');
  const adapter = new FakeAdapter();
  try {
    const handled = await handleProfileCommand(adapter, f.message('/profile'), f.rt);
    assert.notEqual(handled, undefined, 'a command must be reported as handled');
    assert.equal(adapter.sent.length, 1);
    const sent = adapter.sent[0]!;
    assert.equal(sent.conversationId, 'telegram:42');
    assert.deepEqual(sent.replyRef, { chatId: 42 });
    assert.equal(
      sent.text,
      'Profile: local. Front: qwen3.8-27b-uncensored via http://llama-server.ai.svc.cluster.local:8080/v1.\n' +
        'Available: local, openrouter.',
    );
    // A show writes nothing: no notice, and the selector is untouched.
    assert.equal(existsSync(f.noticeFile), false);
    assert.equal(activeProfile(f.file), 'local');
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test('show says (none) when there is no selector', async () => {
  const f = fixture(undefined);
  const adapter = new FakeAdapter();
  try {
    await handleProfileCommand(adapter, f.message('/profile'), f.rt);
    assert.match(adapter.sent[0]!.text, /^Profile: \(none\)\./);
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test('a message that is not a command is left for Gwen', async () => {
  const f = fixture('local');
  const adapter = new FakeAdapter();
  try {
    const handled = await handleProfileCommand(adapter, f.message('what do you think?'), f.rt);
    assert.equal(handled, undefined);
    assert.deepEqual(adapter.sent, [], 'a non-command must not be answered here');
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test('set writes the notice and the selector, and confirms with the drain budget', async () => {
  const f = fixture('local');
  const adapter = new FakeAdapter();
  try {
    await handleProfileCommand(adapter, f.message('/profile openrouter'), f.rt);
    assert.equal(activeProfile(f.file), 'openrouter');
    const notice = JSON.parse(readFileSync(f.noticeFile, 'utf8'));
    assert.deepEqual(notice, { adapter: 'telegram', conversationId: 'telegram:42', replyRef: { chatId: 42 }, name: 'openrouter' });
    assert.equal(
      adapter.sent[0]!.text,
      "Switching to openrouter. I'll restart when I'm idle (up to 120 s) and confirm here.",
    );
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test('setting the profile that is already active is a no-op', async () => {
  const f = fixture('local');
  const adapter = new FakeAdapter();
  try {
    const handled = await handleProfileCommand(adapter, f.message('/profile local'), f.rt);
    assert.notEqual(handled, undefined, 'a command must be reported as handled');
    assert.equal(
      adapter.sent[0]!.text,
      'Already on local: qwen3.8-27b-uncensored via http://llama-server.ai.svc.cluster.local:8080/v1.',
    );
    assert.equal(adapter.sent.length, 1, 'exactly one reply, no Switching promise');
    assert.equal(existsSync(f.noticeFile), false, 'a no-op must leave no notice for a later restart');
    assert.equal(activeProfile(f.file), 'local', 'the selector is not rewritten');
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test('a failed set leaves no notice and answers with the error', async () => {
  const f = fixture('local');
  const adapter = new FakeAdapter();
  try {
    await handleProfileCommand(adapter, f.message('/profile nope'), f.rt);
    assert.equal(existsSync(f.noticeFile), false, 'a failed switch must leave no notice behind');
    assert.equal(activeProfile(f.file), 'local', 'the selector must still name the old profile');
    assert.equal(adapter.sent.length, 1);
    assert.match(adapter.sent[0]!.text, /nope/);
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test('an unconfigured profile dir answers with the fixed line', async () => {
  const f = fixture('local');
  const adapter = new FakeAdapter();
  try {
    const rt = { ...f.rt, dir: '' };
    const handled = await handleProfileCommand(adapter, f.message('/profile local'), rt);
    assert.equal(handled, 'Profiles are not configured.');
    assert.equal(adapter.sent[0]!.text, 'Profiles are not configured.');
    assert.equal(existsSync(f.noticeFile), false);
    assert.equal(activeProfile(f.file), 'local', 'nothing is written when profiles are off');
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test('the startup notice confirms a matching switch', async () => {
  const f = fixture('openrouter');
  const adapter = new FakeAdapter();
  try {
    writeFileSync(f.noticeFile, `${JSON.stringify({
      adapter: 'telegram',
      conversationId: 'telegram:42',
      replyRef: { chatId: 42 },
      name: 'openrouter',
    })}\n`);
    await sendStartupNotice([adapter], f.noticeFile, { dir: f.dir, file: f.file, front: f.rt.front });
    assert.equal(adapter.sent.length, 1);
    assert.equal(adapter.sent[0]!.conversationId, 'telegram:42');
    assert.deepEqual(adapter.sent[0]!.replyRef, { chatId: 42 });
    assert.equal(
      adapter.sent[0]!.text,
      'Back on profile openrouter: qwen3.8-27b-uncensored via http://llama-server.ai.svc.cluster.local:8080/v1.',
    );
    // Deleted, so it cannot fire again on the next start.
    assert.equal(existsSync(f.noticeFile), false);
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test('the startup notice reports a mismatch, with the startup error when there is one', async () => {
  const f = fixture('local');
  const adapter = new FakeAdapter();
  try {
    writeFileSync(f.noticeFile, `${JSON.stringify({
      adapter: 'telegram',
      conversationId: 'telegram:42',
      replyRef: { chatId: 42 },
      name: 'openrouter',
    })}\n`);
    await sendStartupNotice([adapter], f.noticeFile, {
      dir: f.dir,
      file: f.file,
      front: f.rt.front,
      error: "profile 'openrouter' was not found",
    });
    assert.equal(adapter.sent.length, 1);
    assert.equal(
      adapter.sent[0]!.text,
      "Asked for openrouter but running local: profile 'openrouter' was not found.",
    );
    assert.equal(existsSync(f.noticeFile), false);
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test('the startup notice is deleted even when no adapter can take it', async () => {
  const f = fixture('openrouter');
  try {
    writeFileSync(f.noticeFile, `${JSON.stringify({
      adapter: 'nosuch',
      conversationId: 'telegram:42',
      replyRef: { chatId: 42 },
      name: 'openrouter',
    })}\n`);
    // No throw, no send, and the notice is gone.
    await sendStartupNotice([new FakeAdapter()], f.noticeFile, { dir: f.dir, file: f.file, front: f.rt.front });
    assert.equal(existsSync(f.noticeFile), false);
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test('a corrupt notice is deleted and never sent', async () => {
  const f = fixture('openrouter');
  const adapter = new FakeAdapter();
  try {
    writeFileSync(f.noticeFile, '{not json');
    await sendStartupNotice([adapter], f.noticeFile, { dir: f.dir, file: f.file, front: f.rt.front });
    assert.deepEqual(adapter.sent, []);
    assert.equal(existsSync(f.noticeFile), false);
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test('with no notice file, the startup notice does nothing at all', async () => {
  const f = fixture('openrouter');
  const adapter = new FakeAdapter();
  try {
    await sendStartupNotice([adapter], f.noticeFile, { dir: f.dir, file: f.file, front: f.rt.front });
    assert.deepEqual(adapter.sent, []);
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});
