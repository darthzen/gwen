import { AsyncLocalStorage } from 'node:async_hooks';
import { Client } from '@modelcontextprotocol/client';
import { hasExecuteFunction, isGeneratorTool, type ToolWithExecute, type ToolWithGenerator } from '@openrouter/agent';
import { createMCPTools, type MCPToolsHandle } from '@openrouter/agent/mcp';
import { z } from 'zod';
import type { McpServerRef } from './skills.js';

// The MCP servers Gwen's skills name. A server is connected the first time a
// skill that names it is loaded, and the connection is kept. Nothing here is
// passed to the model as a tool definition: skill_tool calls through this
// class, so a server costs no context until its skill is loaded.
//
// A hub's servers never change. When the skills change (see src/reload.ts) a
// new hub is made with `next`. It shares the old one's connections: a server
// declared the same way in both keeps its connection, and a run that started
// on the old hub keeps every server that hub had until the run ends. `prune`
// then closes the connections no hub still in use names.

const CONNECT_TIMEOUT_MS = 15_000;
/** How long one tool call may take unless GWEN_MCP_CALL_TIMEOUT_MS says otherwise. */
export const DEFAULT_CALL_TIMEOUT_MS = 120_000;
/** How long past the call limit the hub waits for the MCP client to give up by itself. */
const CALL_SLACK_MS = 5_000;

// The MCP client ends any request after 60 s unless the request says
// otherwise, and the Agent SDK's tool wrapper passes no limit and offers no
// setting for one. So a call made through the hub carries the hub's limit
// here, on its way into the client. The client is the one that has to know:
// on a timeout it tells the server to cancel the call.
const callLimit = new AsyncLocalStorage<number>();
const callTool = Client.prototype.callTool;
Client.prototype.callTool = function (this: Client, params, options) {
  const timeout = callLimit.getStore();
  return callTool.call(this, params, timeout === undefined ? options : { timeout, ...options });
} as typeof callTool;

export interface McpToolInfo {
  server: string;
  tool: string;
  description: string;
  /** JSON Schema of the tool's arguments. */
  arguments: unknown;
}

/** A tool's argument schema as JSON Schema, without the line that only names the dialect. */
function schemaOf(schema: z.core.$ZodType): unknown {
  const { $schema: _dialect, ...rest } = z.toJSONSchema(schema, { unrepresentable: 'any' });
  return rest;
}

function withTimeout<T>(work: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: NodeJS.Timeout;
  const limit = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${what} timed out after ${ms / 1000} s`)), ms);
  });
  return Promise.race([work, limit]).finally(() => clearTimeout(timer));
}

/**
 * Run a tool to its result. A tool that reports progress is a generator: its
 * result is what it returns, or its last yield when it returns nothing.
 */
async function run(tool: ToolWithExecute | ToolWithGenerator, args: unknown): Promise<unknown> {
  if (!isGeneratorTool(tool)) return tool.function.execute(args as never);
  const steps = tool.function.execute(args as never);
  let last: unknown;
  for (;;) {
    const step = await steps.next();
    if (step.done) return step.value ?? last;
    last = step.value;
  }
}

type Connections = Map<string, Promise<MCPToolsHandle>>;

/** One server as declared: a connection made for one declaration serves no other. */
const keyOf = (ref: McpServerRef): string => JSON.stringify([ref.name, ref.url, ref.bearerEnv, [...ref.tools].sort()]);

export class McpHub {
  private refs = new Map<string, McpServerRef>();

  /**
   * Make the servers known. Two skills may name the same server only with the
   * same address; a second address under one name is refused, because
   * skill_tool addresses a server by name alone.
   */
  constructor(
    refs: Iterable<McpServerRef>,
    private callTimeoutMs = DEFAULT_CALL_TIMEOUT_MS,
    private version = '0',
    /** Open connections by declaration, shared with the hubs made from this one. */
    private handles: Connections = new Map(),
  ) {
    for (const ref of refs) {
      const known = this.refs.get(ref.name);
      if (known && known.url !== ref.url) {
        throw new Error(`mcp server name ${ref.name} is used for both ${known.url} and ${ref.url}`);
      }
      // Tool lists from two skills add up; an empty list (everything) wins.
      const tools = known ? (known.tools.length && ref.tools.length ? [...new Set([...known.tools, ...ref.tools])] : []) : ref.tools;
      this.refs.set(ref.name, { ...ref, bearerEnv: known?.bearerEnv || ref.bearerEnv, tools });
    }
  }

  /**
   * A hub for a new set of servers that shares this one's connections. Throws,
   * as the constructor does, when one name is given two addresses.
   */
  next(refs: Iterable<McpServerRef>): McpHub {
    return new McpHub(refs, this.callTimeoutMs, this.version, this.handles);
  }

  /** What `next` has that this hub lacks, no longer has, or declares differently. */
  diff(next: McpHub): { added: string[]; removed: string[]; changed: string[] } {
    const changed = this.servers.filter((name) => next.refs.has(name) && keyOf(next.refs.get(name)!) !== keyOf(this.refs.get(name)!));
    return {
      added: next.servers.filter((name) => !this.refs.has(name)),
      removed: this.servers.filter((name) => !next.refs.has(name)),
      changed,
    };
  }

  /** Close every connection none of `inUse` declares. Call on the newest hub when an older one is done with. */
  prune(inUse: Iterable<McpHub>): void {
    const wanted = new Set<string>();
    for (const hub of inUse) for (const ref of hub.refs.values()) wanted.add(keyOf(ref));
    for (const [key, handle] of this.handles) {
      if (wanted.has(key)) continue;
      this.handles.delete(key);
      handle.then((h) => h.close()).catch(() => {});
    }
  }

  get servers(): string[] {
    return [...this.refs.keys()];
  }

  private connect(name: string): Promise<MCPToolsHandle> {
    const ref = this.refs.get(name);
    if (!ref) {
      const known = this.servers.join(', ') || 'none';
      return Promise.reject(new Error(`no MCP server named ${JSON.stringify(name)}; servers your skills name: ${known}`));
    }
    const key = keyOf(ref);
    let handle = this.handles.get(key);
    if (!handle) {
      const token = ref.bearerEnv ? process.env[ref.bearerEnv]?.trim() : '';
      if (ref.bearerEnv && !token) {
        return Promise.reject(new Error(`mcp server ${name}: environment variable ${ref.bearerEnv} is not set`));
      }
      handle = withTimeout(
        createMCPTools({
          url: ref.url,
          transport: 'streamableHttp',
          clientInfo: { name: 'gwen', version: this.version },
          ...(token ? { auth: { kind: 'bearer' as const, token } } : {}),
          ...(ref.tools.length ? { includeTools: ref.tools } : {}),
        }),
        CONNECT_TIMEOUT_MS,
        `connecting to mcp server ${name}`,
      );
      this.handles.set(key, handle);
      // A failed connection is not kept: the next use tries again.
      handle.catch(() => this.drop(name, handle));
    }
    return handle;
  }

  private drop(name: string, handle: Promise<MCPToolsHandle> | undefined): void {
    const ref = this.refs.get(name);
    if (!ref || this.handles.get(keyOf(ref)) !== handle) return;
    this.handles.delete(keyOf(ref));
    handle?.then((h) => h.close()).catch(() => {});
  }

  /** The tools one server offers. Connects if needed; rejects when the server cannot be reached. */
  async list(server: string): Promise<McpToolInfo[]> {
    const handle = await this.connect(server);
    return handle.tools.filter(hasExecuteFunction).map((t) => ({
      server,
      tool: t.function.name,
      description: t.function.description ?? '',
      arguments: schemaOf(t.function.inputSchema),
    }));
  }

  /**
   * Call one tool. Rejects with a message written for the model: an unknown
   * tool lists the real ones, bad arguments say which field is wrong.
   */
  async call(server: string, tool: string, args: Record<string, unknown>): Promise<unknown> {
    const connection = this.connect(server);
    const handle = await connection;
    const found = handle.tools.filter(hasExecuteFunction).find((t) => t.function.name === tool);
    if (!found) {
      const names = handle.tools.filter(hasExecuteFunction).map((t) => t.function.name).join(', ');
      throw new Error(`mcp server ${server} has no tool ${JSON.stringify(tool)}; it has: ${names}`);
    }
    const parsed = z.safeParse(found.function.inputSchema, args);
    if (!parsed.success) {
      throw new Error(`arguments for ${server}/${tool} are not valid: ${z.prettifyError(parsed.error)}`);
    }
    try {
      // The client's own limit ends the call first and cancels it on the
      // server. The outer one is for a client that never answers.
      const limit = this.callTimeoutMs;
      return await withTimeout(
        callLimit.run(limit, () => run(found, parsed.data)),
        limit + CALL_SLACK_MS,
        `${server}/${tool}`,
      ).catch((e: unknown) => {
        if (e instanceof Error && e.message === 'Request timed out') throw new Error(`${server}/${tool} timed out after ${limit / 1000} s`);
        throw e;
      });
    } catch (e) {
      // The connection may be the cause (a restarted server forgets the
      // session), so the next call starts from a new one.
      this.drop(server, connection);
      throw e;
    }
  }

  /** Close every connection, those of the hubs this one shares with included. */
  async close(): Promise<void> {
    const open = [...this.handles.values()];
    this.handles.clear();
    await Promise.allSettled(open.map((h) => h.then((handle) => handle.close())));
  }
}
