// WP-01: the model-profile switch.
//
// A profile is an env-style file that may set only GWEN_FRONT_* and GWEN_RESEARCH_*
// variables. The active one is named by a single line in a selector file that lives
// outside git. Three paths reach the same two files: the Kubernetes ConfigMap
// (mounted read-only, changed by a redeploy), `dist/profile-cli.js` (exec'd on the
// pod), and the `/profile` chat command. All three end in the selector changing, and
// the watcher in main.ts turns that into a restart once the current turn has drained.
//
// Nothing here reads process.env on its own: applyProfile takes the env it mutates,
// so a test can hand it a plain object.

import { existsSync, readFileSync, readdirSync, renameSync, watchFile, unwatchFile, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/** The only variable names a profile may set. Secrets are not in this namespace. */
export const PROFILE_KEY = /^GWEN_(FRONT|RESEARCH)_[A-Z_]+$/;

/** A bare profile name: no slashes, no dots, no surprises from a ConfigMap key. */
const PROFILE_NAME = /^[a-z0-9][a-z0-9-]{0,31}$/;

export interface ProfileFile {
  /** Variables to copy into the env, in the order they appear in the file. */
  vars: Record<string, string>;
  /** Names that appeared as KEY=... but are outside the profile namespace. */
  ignored: string[];
}

/**
 * Read `<dir>/<name>.env`. Blank lines and `#` comments are skipped; the value is
 * everything after the first `=`, trimmed, so a URL may carry its own `?a=b`.
 * Throws when the file is missing, when `name` is not a bare profile name, or when a
 * line that is neither blank nor a comment has no `=`.
 */
export function readProfile(dir: string, name: string): ProfileFile {
  if (!PROFILE_NAME.test(name)) {
    throw new Error(`profile '${name}' is not a bare name: lowercase letters, digits and hyphens, up to 32`);
  }
  const file = join(dir, `${name}.env`);
  let text: string;
  try {
    text = readFileSync(file, 'utf8');
  } catch {
    throw new Error(`profile '${name}' was not found at ${file}`);
  }

  const vars: Record<string, string> = {};
  const ignored: string[] = [];
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (line === '' || line.startsWith('#')) continue;
    const at = line.indexOf('=');
    if (at === -1) throw new Error(`profile '${name}': this line has no '=': ${line}`);
    const key = line.slice(0, at);
    const value = line.slice(at + 1).trim();
    if (PROFILE_KEY.test(key)) vars[key] = value;
    else ignored.push(key);
  }
  return { vars, ignored };
}

/** The first line of the selector, trimmed. Undefined when it is missing or empty. */
export function activeProfile(file: string): string | undefined {
  if (!existsSync(file)) return undefined;
  let text: string;
  try {
    text = readFileSync(file, 'utf8');
  } catch {
    return undefined;
  }
  const first = (text.split('\n')[0] ?? '').trim();
  return first === '' ? undefined : first;
}

export interface ProfileApply {
  name: string | undefined;
  /** Variables copied into env, in the order they appear in the file. */
  applied: string[];
  ignored: string[];
  /** Set only when the named profile could not be read. env is then untouched. */
  error?: string;
}

/**
 * Copy the active profile's variables into `env`, overwriting. An empty value sets
 * the variable to '', which loadConfig already treats as unset, so the default
 * applies: that is how a local profile drops the OpenRouter base URL.
 *
 * Never throws. A profile that cannot be read leaves env exactly as it was and
 * reports the reason, because a bad ConfigMap key must not crash-loop the pod while
 * a perfectly good default config sits right there.
 */
export function applyProfile(env: NodeJS.ProcessEnv, opts: { dir: string; file: string }): ProfileApply {
  if (opts.dir === '') return { name: undefined, applied: [], ignored: [] };
  const name = activeProfile(opts.file);
  if (name === undefined) return { name: undefined, applied: [], ignored: [] };

  let profile: ProfileFile;
  try {
    profile = readProfile(opts.dir, name);
  } catch (e) {
    return { name, applied: [], ignored: [], error: e instanceof Error ? e.message : String(e) };
  }

  const applied = Object.keys(profile.vars);
  for (const key of applied) env[key] = profile.vars[key] ?? '';
  return { name, applied, ignored: profile.ignored };
}

/**
 * Point the selector at `name`, after readProfile has agreed the profile exists.
 * Written as a temp file then renamed, so a reader never sees a half-written line.
 */
export function setProfile(dir: string, file: string, name: string): void {
  readProfile(dir, name);
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, `${name}\n`);
  renameSync(tmp, file);
}

/** The basenames of `*.env` in `dir`, sorted. Empty when there is no dir. */
export function listProfiles(dir: string): string[] {
  if (dir === '' || !existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((n) => n.endsWith('.env'))
    .map((n) => n.slice(0, -'.env'.length))
    .sort();
}

/**
 * Watch the selector and report a real switch: the name is compared with the one
 * recorded when watching started, so rewriting the same value stays silent. Polling
 * through fs.watchFile is deliberate; a ConfigMap volume updates by swapping a
 * symlink, and inotify on that is unreliable across the kernel versions here.
 */
export function watchProfile(file: string, onChange: (name: string | undefined) => void, intervalMs: number): () => void {
  let seen = activeProfile(file);
  watchFile(file, { interval: intervalMs }, () => {
    const now = activeProfile(file);
    if (now === seen) return;
    seen = now;
    onChange(now);
  });
  return () => unwatchFile(file);
}

export type ProfileCommand = { kind: 'show' } | { kind: 'set'; name: string };

/**
 * Recognise the chat command. Only a whole `/profile` or `/profile <one word>`
 * matches, case-insensitively on the command itself; the name comes back
 * lower-cased because that is what PROFILE_NAME allows and what setProfile writes.
 * Anything else returns undefined so the message reaches Gwen as ordinary text.
 */
export function parseProfileCommand(text: string): ProfileCommand | undefined {
  const trimmed = text.trim();
  const parts = trimmed.split(/\s+/);
  if ((parts[0] ?? '').toLowerCase() !== '/profile') return undefined;
  if (parts.length === 1) return { kind: 'show' };
  if (parts.length === 2) return { kind: 'set', name: parts[1]!.toLowerCase() };
  return undefined;
}

/**
 * Wait for the current turn to finish, then shut down, and do it exactly once.
 * Whichever comes first wins: idle() when the turn ends naturally, the timer when it
 * does not. Whichever path wins clears the timer, so nothing is left pending to
 * hold a finished test run open.
 */
export function drainThenExit(
  idle: () => Promise<void>,
  shutdown: (why: string) => Promise<void>,
  timeoutMs: number,
): Promise<void> {
  return new Promise<void>((resolve) => {
    let done = false;
    const finish = (): void => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      void shutdown('profile switch').then(() => resolve());
    };
    const timer = setTimeout(finish, timeoutMs);
    void idle().then(finish, finish);
  });
}
