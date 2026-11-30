import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { log, errText } from './log.js';

// Skills: written procedures Gwen reads only when a job calls for one.
//
// A skill is one markdown file in GWEN_SKILLS_DIR. Its name and one-line
// description are always in her instructions (see skillIndex); its body costs
// tokens only in a turn where she calls load_skill. A skill can also name MCP
// servers. Their tools are listed to her when the skill loads and are called
// through skill_tool, so no tool definition is in her context until then.
//
// The file format is a header between two `---` lines, then the body:
//
//   ---
//   name: github
//   description: Read and change issues and pull requests on GitHub.
//   mcp: github http://github-mcp-server.ai.svc.cluster.local:8080/mcp bearer=GITHUB_MCP_TOKEN
//   mcp: docs http://docs-rag-mcp.ai.svc.cluster.local:8080/mcp tools=search,fetch
//   ---
//   The procedure, in markdown.
//
// `mcp` may repeat. Its value is a name for the server, the server's
// streamable-HTTP address, and two optional settings: `bearer=<ENV VAR>` sends
// that variable's value as a bearer token, so the token stays in the
// environment and out of the file; `tools=a,b` offers only those tools.
// Several skills may name one server (same name, same address): they share
// one connection, each skill's load_skill lists the tools on its own `tools=`
// line, and skill_tool reaches every tool any of them lists.
//
// The directory is read at start and again at the start of any turn in which
// its content has changed (see src/reload.ts), so a changed, added or removed
// file takes effect on the next turn without a restart.

const NAME = /^[a-z0-9][a-z0-9-]*$/;

export interface McpServerRef {
  /** What Gwen calls the server in skill_tool. */
  name: string;
  url: string;
  /** Environment variable that holds a bearer token. Empty for a server that wants none. */
  bearerEnv: string;
  /** Tools to offer. Empty offers every tool the server has. */
  tools: string[];
}

export interface Skill {
  name: string;
  description: string;
  mcp: McpServerRef[];
  body: string;
}

function parseMcp(value: string): McpServerRef {
  const [name, url, ...settings] = value.split(/\s+/);
  if (!name || !NAME.test(name)) throw new Error(`mcp server name must match ${NAME}; got ${JSON.stringify(name ?? '')}`);
  if (!url || !/^https?:\/\//.test(url)) throw new Error(`mcp server ${name} needs an http(s) address`);
  const ref: McpServerRef = { name, url, bearerEnv: '', tools: [] };
  for (const setting of settings) {
    const [key, rest = ''] = setting.split(/=(.*)/s);
    if (key === 'bearer' && rest) ref.bearerEnv = rest;
    else if (key === 'tools' && rest) ref.tools = rest.split(',').filter(Boolean);
    else throw new Error(`mcp server ${name}: unknown setting ${JSON.stringify(setting)}`);
  }
  return ref;
}

/** Read one skill file. Throws with the reason when the file is not a valid skill. */
export function parseSkill(source: string): Skill {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(source);
  if (!match) throw new Error('no header: the file must start with a block between two --- lines');
  const skill: Skill = { name: '', description: '', mcp: [], body: match[2]!.trim() };
  for (const line of match[1]!.split(/\r?\n/)) {
    if (!line.trim() || line.trimStart().startsWith('#')) continue;
    const [key, value = ''] = line.split(/:\s*(.*)/s).map((part) => part.trim());
    if (key === 'name') skill.name = value;
    else if (key === 'description') skill.description = value;
    else if (key === 'mcp') skill.mcp.push(parseMcp(value));
    else throw new Error(`unknown header line ${JSON.stringify(line)}`);
  }
  if (!NAME.test(skill.name)) throw new Error(`name must match ${NAME}; got ${JSON.stringify(skill.name)}`);
  if (!skill.description) throw new Error('description is required');
  if (!skill.body) throw new Error('the body is empty');
  return skill;
}

/** What a skills directory holds at one instant. */
export interface SkillFiles {
  /** A hash of every skill file's name and text. Two reads with the same one found the same skills. */
  fingerprint: string;
  /** Each `.md` file's text, or why it could not be read, in name order. */
  files: Map<string, string | Error>;
}

/**
 * Read every skill file in a directory, once. Throws when the directory
 * itself cannot be read. Files are read through symbolic links, so on a
 * Kubernetes ConfigMap mount (each file a link through `..data`) the text is
 * that of the version the mount shows now; the fingerprint is of names and
 * text and depends on nothing a file system may or may not update.
 */
export function readSkillFiles(dir: string): SkillFiles {
  const hash = createHash('sha256');
  const files = new Map<string, string | Error>();
  for (const file of readdirSync(dir).filter((f) => f.endsWith('.md')).sort()) {
    let text: string | Error;
    try {
      text = readFileSync(join(dir, file), 'utf8');
    } catch (e) {
      text = e instanceof Error ? e : new Error(String(e));
    }
    files.set(file, text);
    hash.update(`${file}\0${typeof text === 'string' ? `=${text}` : `!${(text as NodeJS.ErrnoException).code ?? text.message}`}\0`);
  }
  return { fingerprint: hash.digest('hex'), files };
}

export interface SkillSet {
  byName: Map<string, Skill>;
  /** The skill each file gave, so a file that breaks later can keep its last good version. */
  byFile: Map<string, Skill>;
  /** Files that are not valid now and stand at the version in `previous`. */
  kept: string[];
}

/**
 * The skills a set of files gives. A file that is not a valid skill, or
 * could not be read, keeps the skill the same file gave in `previous` and is
 * logged as a warning; with no earlier version it is logged and left out. One
 * bad file never takes the others with it.
 */
export function buildSkills(files: ReadonlyMap<string, string | Error>, previous: ReadonlyMap<string, Skill> = new Map()): SkillSet {
  const set: SkillSet = { byName: new Map(), byFile: new Map(), kept: [] };
  const add = (file: string, skill: Skill): void => {
    if (set.byName.has(skill.name)) throw new Error(`a skill named ${skill.name} already exists`);
    set.byName.set(skill.name, skill);
    set.byFile.set(file, skill);
  };
  const failed: Array<[file: string, error: unknown]> = [];
  for (const [file, text] of files) {
    try {
      if (typeof text !== 'string') throw text;
      add(file, parseSkill(text));
    } catch (e) {
      failed.push([file, e]);
    }
  }
  // After the valid files, so a kept version never takes a name from one.
  for (const [file, error] of failed) {
    const last = previous.get(file);
    try {
      if (!last) throw error;
      add(file, last);
      set.kept.push(file);
      log.warn('skill kept at its last good version', { file, skill: last.name, error: errText(error) });
    } catch (e) {
      log.error('skill skipped', { file, error: errText(e) });
    }
  }
  // In file order whichever way a skill got in, so the list in her instructions does not move.
  set.byName = new Map([...files.keys()].flatMap((file) => (set.byFile.has(file) ? [[set.byFile.get(file)!.name, set.byFile.get(file)!] as const] : [])));
  return set;
}

/**
 * Every valid skill in a directory, by name. A file that is not a valid skill
 * is logged and left out: one bad skill must not stop Gwen from starting.
 * An empty `dir` means skills are off.
 */
export function loadSkills(dir: string): Map<string, Skill> {
  if (!dir) return new Map();
  return buildSkills(readSkillFiles(dir).files).byName;
}

/** The part of Gwen's instructions that lists her skills. Empty when she has none. */
export function skillIndex(skills: ReadonlyMap<string, Skill>): string {
  if (skills.size === 0) return '';
  const lines = [...skills.values()].map((s) => `- ${s.name}: ${s.description}`);
  return [
    'Your skills. Each of these is a written procedure for one kind of job, kept outside this text. Before you do a job on this list, call load_skill with its name and follow what comes back. Do not work from what you remember of a skill: load it in the turn you use it.',
    ...lines,
  ].join('\n');
}
