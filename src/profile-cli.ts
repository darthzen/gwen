// WP-01: the profile CLI, built to dist/profile-cli.js and exec'd on the pod:
//   kubectl exec deploy/gwen -n buzz -- node dist/profile-cli.js set local
// It reads GWEN_PROFILES_DIR and GWEN_PROFILE_FILE from the env it is handed, so a
// test can drive it with a plain object, and main.ts can point it anywhere.
//
// The exit codes are part of the contract: 0 success, 1 a profile problem (unknown
// name, nothing configured), 2 the command line itself is wrong.

import { pathToFileURL } from 'node:url';
import { activeProfile, listProfiles, setProfile } from './profile.js';

const USAGE = 'usage: node dist/profile-cli.js list | show | set <name>';

/**
 * Run one command and return the exit code. Every message goes to `out`, one call
 * per line, so a caller can capture or ignore the text as it likes.
 */
export function runProfileCli(argv: string[], env: NodeJS.ProcessEnv, out: (s: string) => void): number {
  const dir = env.GWEN_PROFILES_DIR ?? '';
  const file = env.GWEN_PROFILE_FILE ?? '';
  const command = (argv[0] ?? '').toLowerCase();
  if (argv.length === 0) {
    out(USAGE);
    return 2;
  }

  switch (command) {
    case 'list': {
      const active = activeProfile(file);
      for (const name of listProfiles(dir)) out(name === active ? `* ${name}` : `  ${name}`);
      return 0;
    }

    case 'show': {
      out(activeProfile(file) ?? '(none)');
      return 0;
    }

    case 'set': {
      const name = argv[1];
      if (argv.length !== 2 || name === undefined || name === '') {
        out(USAGE);
        return 2;
      }
      if (dir === '' || file === '') {
        out('profiles are not configured: set GWEN_PROFILES_DIR and GWEN_PROFILE_FILE');
        return 1;
      }
      try {
        setProfile(dir, file, name.toLowerCase());
      } catch (e) {
        out(e instanceof Error ? e.message : String(e));
        return 1;
      }
      out(`profile set to ${name.toLowerCase()}; gwen restarts when idle`);
      return 0;
    }

    default:
      out(USAGE);
      return 2;
  }
}

// Run only as a script: `node dist/profile-cli.js ...`. Importing this module from
// a test must not exit the process.
if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exit(runProfileCli(process.argv.slice(2), process.env, console.log));
}
