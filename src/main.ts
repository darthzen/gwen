import { BuzzAdapter } from './adapters/buzz/adapter.js';
import { CliAdapter } from './adapters/cli.js';
import { TelegramAdapter } from './adapters/telegram/adapter.js';
import { VoiceAdapter } from './adapters/voice.js';
import type { ChatAdapter } from './adapters/types.js';
import { join } from 'node:path';
import { loadConfig, type Config } from './config.js';
import { Gwen } from './gwen.js';
import { log, errText } from './log.js';
import {
  applyProfile,
  drainThenExit,
  handleProfileCommand,
  sendStartupNotice,
  watchProfile,
} from './profile.js';

/** How often the selector file is polled for a profile switch. A ConfigMap update
 * is already seconds late, so polling faster buys nothing. */
const WATCH_INTERVAL_MS = 5_000;

/** Every chat platform Gwen can run on. A new platform is one entry here. */
const ADAPTERS: Record<string, (cfg: Config) => ChatAdapter> = {
  cli: (cfg) => new CliAdapter(cfg.ownerName),
  // loadConfig fills cfg.buzz and cfg.telegram whenever that adapter is enabled.
  buzz: (cfg) => new BuzzAdapter(cfg.buzz!, cfg.ownerName),
  telegram: (cfg) => new TelegramAdapter(cfg.telegram!, cfg.ownerName, cfg.agentName),
  voice: (cfg) => new VoiceAdapter(cfg.voice!, cfg.ownerName),
};

function createAdapter(name: string, cfg: Config): ChatAdapter {
  const create = ADAPTERS[name];
  if (!create) throw new Error(`unknown adapter ${JSON.stringify(name)}; known: ${Object.keys(ADAPTERS).join(', ')}`);
  return create(cfg);
}

async function main(): Promise<void> {
  // WP-01: the profile is applied to the env BEFORE loadConfig, so every setting
  // downstream sees one consistent view. The two env names are read directly here
  // because loadConfig cannot run until the env is final, and the defaults match
  // config.ts exactly. A bad profile is a warning, not a crash: the default config
  // is right there and usable, and crash-looping on a stale ConfigMap key is worse.
  const profilesDir = process.env.GWEN_PROFILES_DIR ?? '';
  const profilesFile =
    process.env.GWEN_PROFILE_FILE ?? join(process.env.GWEN_DATA_DIR ?? './data', 'model-profile');
  const profile = applyProfile(process.env, { dir: profilesDir, file: profilesFile });
  if (profile.error) log.warn('profile_invalid', { name: profile.name, error: profile.error });
  else log.info('profile_applied', { name: profile.name, applied: profile.applied, ignored: profile.ignored });

  const cfg = loadConfig();
  const gwen = new Gwen(cfg);
  const adapters = cfg.adapters.map((name) => createAdapter(name, cfg));
  // A spoken turn belongs to the owner's private chat, wherever that is: one
  // conversation, whichever interface they used.
  for (const adapter of adapters) {
    if (adapter instanceof VoiceAdapter) adapter.linkOwner(adapters.find((a) => a !== adapter && a.ownerPost));
  }

  for (const adapter of adapters) {
    gwen.register(adapter);
    await adapter.start((message) => {
      // WP-01: /profile is answered here and never reaches Gwen. Intercepting is
      // safe because every adapter filters by owner before the callback runs;
      // telegram does so in receive() in src/adapters/telegram/adapter.ts. A
      // peer bot in a Telegram group gets past that filter, so its messages
      // never run a command; `command` is the bare command when `text` carries
      // a group prefix.
      const handled = message.fromPeer
        ? Promise.resolve(undefined)
        : handleProfileCommand(adapter, { ...message, text: message.command ?? message.text }, {
        env: process.env,
        dir: cfg.profiles.dir,
        file: cfg.profiles.file,
        drainMs: cfg.profiles.drainMs,
        front: { model: cfg.front.model, baseUrl: cfg.front.baseUrl },
        noticeFile: join(cfg.dataDir, 'profile-notice.json'),
      });
      // A profile reply is awaited before the message is passed on, so a /profile
      // that also reached Gwen would be a duplicate turn. A throw here must not
      // become an unhandled rejection, and must not swallow the message either.
      void handled
        .then((reply) => {
          if (reply === undefined) void gwen.onMessage(adapter, message);
        })
        .catch((e: unknown) => {
          log.error('profile command failed', { error: errText(e) });
          void gwen.onMessage(adapter, message);
        });
    });
  }
  log.info('gwen started', {
    adapters: adapters.map((a) => a.name),
    frontModel: cfg.front.model,
    frontServedBy: cfg.front.baseUrl || 'openrouter',
    researchModel: cfg.research.model,
    memory: cfg.memory.key !== '',
    sandbox: cfg.sandbox?.host ?? null,
    profile: profile.name ?? null,
  });
  gwen.recover();

  // WP-01: confirm a switch that survived the restart, in the conversation that
  // asked for it. Every adapter is up now, so the reply has somewhere to go.
  // Failures are logged inside sendStartupNotice and never thrown.
  await sendStartupNotice(adapters, join(cfg.dataDir, 'profile-notice.json'), {
    dir: cfg.profiles.dir,
    file: cfg.profiles.file,
    front: { model: cfg.front.model, baseUrl: cfg.front.baseUrl },
    error: profile.error,
  });

  let stopping = false;
  // The watcher's stop function, set once the watch starts. shutdown clears it so a
  // process on its way out is not still polling a selector it no longer owns.
  let stopProfileWatch: (() => void) | undefined;
  const shutdown = async (why: string): Promise<void> => {
    if (stopping) return;
    stopping = true;
    stopProfileWatch?.();
    log.info('gwen stopping', { why });
    await Promise.allSettled([...adapters.map((a) => a.stop()), gwen.stop()]);
    process.exit(0);
  };
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT', () => void shutdown('SIGINT'));

  // An adapter with a finite input (the terminal, when piped) ends the process
  // once every message is answered and every research job has reported.
  const finite = adapters.flatMap((a) => (a.ended ? [a.ended()] : []));

  // WP-01: watch the selector, but only when profiles are configured AND at least
  // one adapter is long-lived. A pure-CLI run (ask-gwen.sh) has finite input and
  // would otherwise restart itself instead of finishing its work.
  if (cfg.profiles.dir !== '' && finite.length !== adapters.length) {
    stopProfileWatch = watchProfile(
      cfg.profiles.file,
      (name) => {
        log.info('profile_changed', { name: name ?? null });
        // shutdown ends in process.exit(0), so the exit record has to be written
        // before it is called, not after it returns.
        void drainThenExit(
          () => gwen.idle(),
          async (why) => {
            log.info('profile_switch_exit', { name: name ?? null });
            await shutdown(why);
          },
          cfg.profiles.drainMs,
        );
      },
      WATCH_INTERVAL_MS,
    );
  }

  if (finite.length === adapters.length) {
    await Promise.all(finite);
    await gwen.idle();
    await shutdown('input ended');
  }
}

main().catch((e) => {
  log.error('fatal', { error: errText(e) });
  process.exit(1);
});
