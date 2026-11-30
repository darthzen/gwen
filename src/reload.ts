import { readFileSync } from 'node:fs';
import { log, errText } from './log.js';
import { McpHub } from './mcp.js';
import { buildSkills, readSkillFiles, skillIndex, type Skill } from './skills.js';
import { skillTools } from './tools/skills.js';

// Hot reload of the skills directory and the persona file.
//
// Every turn begins here (Gwen.respond calls `begin`). The skill files and the
// persona file are read once, and what they hold is compared with what was
// read last. Nothing is watched and no timer runs: a change is found by the
// next turn that starts, and costs that turn one read of about 40 KB.
//
// The comparison is of content: a hash of every skill file's name and text,
// and the persona's text. On a Kubernetes ConfigMap mount the files are
// symbolic links through `..data`, which the kubelet points at a new
// directory on an update; reading through the links gives the new text
// whatever the links' own times say. A plain directory edited by hand gives
// new text the same way.
//
// What a turn gets is one `Loaded`: instructions, skill tools and the MCP hub
// behind them, made together and never changed afterwards. A run holds the
// one it began with until it ends, so a reload set off by a turn in another
// conversation changes nothing under it, and the connections of servers it
// can still call stay open until it is done.
//
// A reload that cannot be made keeps what is loaded and logs a warning, once
// per state of the files: an unreadable directory, a directory with no skill
// file (the kubelet's swap can show one for an instant), one server name with
// two addresses, an unreadable or empty persona file. One skill file that is
// not valid keeps its last good version (see buildSkills). So a reload never
// leaves a turn with fewer skills than a mistake in one file explains, and a
// chain of automatic resumes cannot lose its instructions half way.

/** Everything a turn takes from the skill files and the persona file. */
export interface Loaded {
  persona: string;
  skills: ReadonlyMap<string, Skill>;
  hub: McpHub;
  /** load_skill and skill_tool over `skills` and `hub`. Empty when there are no skills. */
  tools: ReturnType<typeof skillTools>;
  /** The persona, followed by the list of skills when there are any. */
  instructions: string;
}

export interface Turn {
  loaded: Loaded;
  /** True when this turn found changed skill files and loaded them. */
  skillsReloaded: boolean;
  /** True when this turn found a changed persona file and loaded it. */
  personaReloaded: boolean;
  /** Call when the run is over. */
  end: () => void;
}

export interface ReloadOptions {
  /** Empty means no skills. */
  skillsDir: string;
  /** Empty means the persona is never read again. */
  personaFile: string;
  /** The persona as read at start. */
  persona: string;
  /** False loads once and never looks again. */
  enabled: boolean;
  mcpCallTimeoutMs?: number;
}

const same = (a: Skill, b: Skill): boolean => JSON.stringify(a) === JSON.stringify(b);

function build(persona: string, skills: ReadonlyMap<string, Skill>, hub: McpHub): Loaded {
  return { persona, skills, hub, tools: skillTools(skills, hub), instructions: [persona, skillIndex(skills)].filter(Boolean).join('\n\n') };
}

/** A token variable a skill names that the process does not have. It cannot arrive without a restart. */
function warnUnsetTokens(skills: Iterable<Skill>): void {
  for (const skill of skills) {
    for (const ref of skill.mcp) {
      if (!ref.bearerEnv || process.env[ref.bearerEnv]?.trim()) continue;
      log.warn('skill names an environment variable that is not set', {
        skill: skill.name,
        server: ref.name,
        variable: ref.bearerEnv,
        effect: 'the skill is loaded; calls to this server fail until the variable is set and the process restarted',
      });
    }
  }
}

export class HotReload {
  private current: Loaded;
  private byFile: ReadonlyMap<string, Skill> = new Map();
  /** What the last look at the skill files and the persona file found, loaded or not. */
  private skillsSeen = '';
  private personaSeen: string;
  /** Runs in progress, by what they began with. */
  private running = new Map<Loaded, number>();

  /** Loads as Gwen always has at start: an unreadable skills directory is fatal here, and only here. */
  constructor(private opts: ReloadOptions) {
    let skills: ReadonlyMap<string, Skill> = new Map();
    if (opts.skillsDir) {
      const read = readSkillFiles(opts.skillsDir);
      const set = buildSkills(read.files);
      this.skillsSeen = read.fingerprint;
      this.byFile = set.byFile;
      skills = set.byName;
    }
    this.personaSeen = `text:${opts.persona}`;
    const hub = new McpHub([...skills.values()].flatMap((skill) => skill.mcp), opts.mcpCallTimeoutMs);
    this.current = build(opts.persona, skills, hub);
    log.info('skills loaded', { skills: [...skills.keys()], mcpServers: hub.servers, hotReload: opts.enabled });
    warnUnsetTokens(skills.values());
  }

  /** What is loaded now, without looking for changes. */
  get loaded(): Loaded {
    return this.current;
  }

  /** Start a turn: reload if the files changed, and hold what the turn runs on until `end`. */
  begin(): Turn {
    let changed = { skills: false, persona: false };
    if (this.opts.enabled) {
      try {
        changed = this.refresh();
      } catch (e) {
        // Nothing in refresh is expected to throw. If something does, the turn runs on what is loaded.
        log.warn('hot reload failed; keeping what is loaded', { error: errText(e) });
      }
    }
    const loaded = this.current;
    this.running.set(loaded, (this.running.get(loaded) ?? 0) + 1);
    let ended = false;
    return {
      loaded,
      skillsReloaded: changed.skills,
      personaReloaded: changed.persona,
      end: () => {
        if (ended) return;
        ended = true;
        const left = (this.running.get(loaded) ?? 1) - 1;
        if (left > 0) this.running.set(loaded, left);
        else this.running.delete(loaded);
        if (left <= 0 && loaded !== this.current) this.prune();
      },
    };
  }

  async close(): Promise<void> {
    await this.current.hub.close();
  }

  /** Close the connections neither the current set nor a run in progress can use. */
  private prune(): void {
    this.current.hub.prune([this.current.hub, ...[...this.running.keys()].map((loaded) => loaded.hub)]);
  }

  private refresh(): { skills: boolean; persona: boolean } {
    const before = this.current;
    const skills = this.readSkills();
    const persona = this.readPersona();
    if (!skills && persona === undefined) return { skills: false, persona: false };

    const next = build(persona ?? before.persona, skills?.byName ?? before.skills, skills?.hub ?? before.hub);
    const names = (keep: (name: string) => boolean, from: ReadonlyMap<string, Skill>) => [...from.keys()].filter(keep);
    const mcp = before.hub.diff(next.hub);
    const added = names((n) => !before.skills.has(n), next.skills);
    const altered = names((n) => before.skills.has(n) && !same(before.skills.get(n)!, next.skills.get(n)!), next.skills);
    if (skills) this.byFile = skills.byFile;
    this.current = next;
    log.info('reloaded', {
      skillsAdded: added,
      skillsRemoved: names((n) => !next.skills.has(n), before.skills),
      skillsChanged: altered,
      mcpAdded: mcp.added,
      mcpRemoved: mcp.removed,
      mcpChanged: mcp.changed,
      personaChanged: persona !== undefined,
      skills: next.skills.size,
      mcpServers: next.hub.servers,
    });
    warnUnsetTokens([...added, ...altered].map((n) => next.skills.get(n)!));
    this.prune();
    return { skills: skills !== undefined, persona: persona !== undefined };
  }

  /** The skills as the files now give them, or undefined when they give what is loaded or cannot be used. */
  private readSkills(): { byName: Map<string, Skill>; byFile: Map<string, Skill>; hub: McpHub } | undefined {
    const dir = this.opts.skillsDir;
    if (!dir) return undefined;
    const kept = { dir, kept: [...this.current.skills.keys()] };
    let read: ReturnType<typeof readSkillFiles> | undefined;
    let seen: string;
    let error = '';
    try {
      read = readSkillFiles(dir);
      seen = read.fingerprint;
    } catch (e) {
      error = errText(e);
      seen = `unreadable:${error}`;
    }
    if (seen === this.skillsSeen) return undefined;
    this.skillsSeen = seen;
    if (!read) {
      log.warn('skills not reloaded: the directory cannot be read', { ...kept, error });
      return undefined;
    }
    if (read.files.size === 0 && this.current.skills.size > 0) {
      // A mount in the middle of an update, or a mistake. Never a reason to take every skill away.
      log.warn('skills not reloaded: the directory has no skill file', kept);
      return undefined;
    }
    const set = buildSkills(read.files, this.byFile);
    let hub: McpHub;
    try {
      hub = this.current.hub.next([...set.byName.values()].flatMap((skill) => skill.mcp));
    } catch (e) {
      log.warn('skills not reloaded: their MCP servers cannot be combined', { ...kept, error: errText(e) });
      return undefined;
    }
    const changed =
      set.byName.size !== this.current.skills.size ||
      [...set.byName].some(([name, skill]) => !this.current.skills.has(name) || !same(skill, this.current.skills.get(name)!));
    if (!changed) {
      // The files differ and the skills do not: a file broke and stands at its last good version.
      this.byFile = set.byFile;
      return undefined;
    }
    return { ...set, hub };
  }

  /** The persona when the file now holds a different one that can be used. */
  private readPersona(): string | undefined {
    const file = this.opts.personaFile;
    if (!file) return undefined;
    let text = '';
    let error = '';
    try {
      text = readFileSync(file, 'utf8').trim();
    } catch (e) {
      error = errText(e);
    }
    const seen = error ? `unreadable:${error}` : `text:${text}`;
    if (seen === this.personaSeen) return undefined;
    this.personaSeen = seen;
    if (error || !text) {
      log.warn(`persona not reloaded: the file ${error ? 'cannot be read' : 'is empty'}`, { file, ...(error ? { error } : {}) });
      return undefined;
    }
    return text === this.current.persona ? undefined : text;
  }
}
