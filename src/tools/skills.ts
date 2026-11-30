import { tool } from '@openrouter/agent';
import { z } from 'zod';
import { log, errText } from '../log.js';
import type { McpHub, McpToolInfo } from '../mcp.js';
import { Clip } from '../sandbox.js';
import type { Skill } from '../skills.js';

// Skills for the front model. load_skill returns a skill's procedure and, for
// a skill that names MCP servers, the list of their tools. skill_tool calls
// one of those tools. Offered only when at least one skill exists, and
// skill_tool only when at least one skill names a server.
//
// Skills may share a server. load_skill lists, for each server, the tools on
// the loaded skill's own `tools=` line (every tool the connection offers when
// the line has none), so a small skill is a small result. skill_tool is not
// held to that list: it reaches any tool some skill lists for the server,
// whether or not that skill was loaded. Every such tool was put there by the
// owner, and the arguments are checked against the tool's schema either way.

/** Characters of an MCP tool's result handed back to the model: this much of the start and of the end. */
const RESULT_HEAD_CHARS = 6_000;
const RESULT_TAIL_CHARS = 6_000;

/** A tool result as text of bounded size, so one large answer cannot fill the model's context. */
export function clipResult(result: unknown): { result: string; truncated: boolean } {
  const clip = new Clip(RESULT_HEAD_CHARS, RESULT_TAIL_CHARS);
  clip.add(typeof result === 'string' ? result : (JSON.stringify(result) ?? String(result)));
  return { result: clip.text(), truncated: clip.truncated };
}

export function skillTools(skills: ReadonlyMap<string, Skill>, hub: McpHub) {
  if (skills.size === 0) return [] as const;
  const names = [...skills.keys()];

  const loadSkill = tool({
    name: 'load_skill',
    description: `Read one of your skills: the written procedure for a job, and the tools that come with it. Call it before doing a job your skills list covers, in the same turn. Skills: ${names.join(', ')}.`,
    inputSchema: z.object({ name: z.string().describe('A skill name from your skills list.') }),
    execute: async ({ name }) => {
      const skill = skills.get(name.trim());
      // The size is logged so a load that fills the context is visible.
      const done = <T extends object>(result: T, tools?: number): T => {
        log.info('load_skill', { skill: name.trim(), found: Boolean(skill), chars: JSON.stringify(result).length, tools });
        return result;
      };
      if (!skill) return done({ error: `no skill named ${JSON.stringify(name)}; your skills are: ${names.join(', ')}` });
      if (skill.mcp.length === 0) return done({ skill: skill.name, procedure: skill.body });

      const listed = new Map<string, McpToolInfo[]>();
      const unreachable: { server: string; error: string }[] = [];
      await Promise.all(
        skill.mcp.map(async (ref) => {
          try {
            const offered = await hub.list(ref.name);
            // This skill's own list. The connection may offer more: other skills' tools.
            listed.set(ref.name, ref.tools.length ? offered.filter((t) => ref.tools.includes(t.tool)) : offered);
          } catch (e) {
            unreachable.push({ server: ref.name, error: errText(e) });
          }
        }),
      );
      // In the order the skill names its servers.
      const tools = skill.mcp.flatMap((ref) => listed.get(ref.name) ?? []);
      return done(
        {
          skill: skill.name,
          procedure: skill.body,
          howToCallTools: 'Call skill_tool with a server and tool from this list and arguments that fit the tool\'s schema.',
          tools,
          ...(unreachable.length ? { unreachable } : {}),
        },
        tools.length,
      );
    },
  });

  if (hub.servers.length === 0) return [loadSkill] as const;

  const skillTool = tool({
    name: 'skill_tool',
    description:
      'Call a tool that one of your skills listed when you loaded it. Use only a server, a tool and argument names that load_skill returned in this conversation; if you have not loaded the skill, load it first.',
    inputSchema: z.object({
      server: z.string(),
      tool: z.string(),
      arguments: z.record(z.string(), z.unknown()).default({}).describe('The arguments, as the tool\'s schema defines them.'),
    }),
    execute: async ({ server, tool: toolName, arguments: args }) => {
      const started = Date.now();
      // Names, timing and the first 300 characters of the arguments; results can hold anything and stay out.
      const argsJson = JSON.stringify(args).slice(0, 300);
      const record = { server: server.trim(), tool: toolName.trim(), args: argsJson };
      try {
        const result = clipResult(await hub.call(record.server, record.tool, args));
        log.info('skill_tool', { ...record, ms: Date.now() - started, chars: result.result.length });
        return result;
      } catch (e) {
        log.error('skill_tool', { ...record, ms: Date.now() - started, error: errText(e) });
        return { error: errText(e) };
      }
    },
  });

  return [loadSkill, skillTool] as const;
}
