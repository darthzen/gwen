import { HTTPClient } from '@openrouter/sdk';
import { Agent } from 'undici';

// A self-hosted model server in place of OpenRouter. llama.cpp's llama-server
// speaks the same Responses API the Agent SDK calls, with one gap: its
// streamed events leave out fields the SDK's schema requires, so the SDK
// discards the terminal event and reports "Stream ended without completion
// event". This fills those fields in.
//
// It also repairs what Gwen sends. A reply cut off at the output limit can
// leave a tool call whose arguments are half a JSON document. The SDK answers
// that call with an error and keeps both in the history, and llama-server
// then rejects every later request that replays them with a 500. The call's
// arguments are replaced with an empty object on the way out, so the model
// sees its failed call and the error, and can try again.
//
// It also drops reasoning that llama-server cannot replay. A history kept
// while Gwen ran on a hosted model holds that model's reasoning items, with
// a summary and encrypted content but no `content` list. llama-server
// rejects any request carrying one with a 400 ("item['content'] is not an
// array"), so one turn on a hosted thinking model breaks every later local
// turn in that conversation. Another model's reasoning is no use to the
// local one, so those items are left out of what is sent; the stored
// history keeps them.
//
// The reply is read whole before it is handed on. Gwen posts a finished reply
// and never streams to the user, so nothing is lost by that.
//
// Two limits end a request. The SDK's own (the client's timeoutMs) covers the
// whole of it, from sending to the last byte. The idle limit here ends it when
// the server has sent nothing for that long. A long generation that is still
// arriving is healthy and only the first applies to it; a server that has
// gone quiet is caught by the second. llama-server sends nothing at all while
// it processes the prompt, so the idle limit has to cover the longest prompt
// processed from cold.
//
// Node's fetch has limits of its own, 300 s to the response headers and 300 s
// between two chunks of the body, which would end a request the two above
// still allow. They are turned off for this client, so the limits Gwen is
// configured with are the ones that apply.

/** Response fields the SDK requires and llama-server omits, with neutral values. */
const RESPONSE_DEFAULTS = {
  completed_at: null,
  error: null,
  frequency_penalty: 0,
  incomplete_details: null,
  instructions: null,
  metadata: null,
  parallel_tool_calls: true,
  presence_penalty: 0,
  temperature: 1,
  tool_choice: 'auto',
  tools: [],
  top_p: 1,
};

const TERMINAL_EVENT = /^response\.(completed|incomplete|failed)$/;

/**
 * Complete the events of one server-sent-event body. Lines that are not JSON
 * `data:` lines pass through as they are.
 */
export function completeEvents(body: string): string {
  let sequence = 0;
  return body
    .split('\n')
    .map((line) => {
      if (!line.startsWith('data: {')) return line;
      let event: Record<string, any>;
      try {
        event = JSON.parse(line.slice(6));
      } catch {
        return line;
      }
      event.sequence_number ??= sequence++;
      if (event.response && TERMINAL_EVENT.test(event.type)) {
        const response = { ...RESPONSE_DEFAULTS, ...event.response };
        response.completed_at ??= response.created_at ?? null;
        if (response.usage) {
          response.usage.input_tokens_details ??= { cached_tokens: 0 };
          response.usage.output_tokens_details ??= { reasoning_tokens: 0 };
        }
        event.response = response;
      }
      return `data: ${JSON.stringify(event)}`;
    })
    .join('\n');
}

const CUT_OFF_HINT =
  ' The arguments were probably cut off at the output limit. Send less in one call: write a long file as several smaller appends.';

function parses(json: unknown): boolean {
  if (typeof json !== 'string') return true;
  try {
    JSON.parse(json);
    return true;
  } catch {
    return false;
  }
}

/** A reasoning item with no non-empty `content` list, which llama-server rejects. */
function unreplayableReasoning(item: Record<string, unknown>): boolean {
  return item?.type === 'reasoning' && !(Array.isArray(item.content) && item.content.length > 0);
}

/**
 * Make every item in a request body one the server can replay: reasoning it
 * cannot read is dropped and every tool call is made to parse. Returns
 * the body unchanged when there is nothing to repair or it is not a request
 * with an `input` list.
 */
export function repairToolCalls(body: string): string {
  let request: { input?: unknown };
  try {
    request = JSON.parse(body);
  } catch {
    return body;
  }
  if (!Array.isArray(request?.input)) return body;
  const all = request.input as Array<Record<string, unknown>>;
  const items = all.filter((item) => !unreplayableReasoning(item));
  const dropped = items.length !== all.length;
  request.input = items;
  const broken = new Set<unknown>();
  for (const item of items) {
    if (item?.type === 'function_call' && !parses(item.arguments)) {
      item.arguments = '{}';
      broken.add(item.call_id);
    }
  }
  if (broken.size === 0) return dropped ? JSON.stringify(request) : body;
  for (const item of items) {
    if (item?.type === 'function_call_output' && broken.has(item.call_id) && typeof item.output === 'string') {
      item.output += CUT_OFF_HINT;
    }
  }
  return JSON.stringify(request);
}

async function repaired(input: RequestInfo | URL, init?: RequestInit): Promise<[RequestInfo | URL, RequestInit?]> {
  if (!(input instanceof Request) || input.method !== 'POST') return [input, init];
  const body = await input.clone().text();
  const fixed = repairToolCalls(body);
  if (fixed === body) return [input, init];
  const headers = new Headers(input.headers);
  headers.delete('content-length');
  return [new Request(input.url, { method: 'POST', headers, body: fixed, signal: input.signal }), init];
}

/** Ends a request when nothing has arrived for `idleMs`. 0 never does. */
class Watchdog {
  private controller = new AbortController();
  private timer: NodeJS.Timeout | undefined;

  constructor(private idleMs: number) {
    this.touch();
  }

  get signal(): AbortSignal {
    return this.controller.signal;
  }

  /** Something arrived: start waiting again. */
  touch(): void {
    if (this.idleMs <= 0) return;
    clearTimeout(this.timer);
    this.timer = setTimeout(
      // Named as a timeout so the SDK reports it as one.
      () => this.controller.abort(new DOMException(`the model server sent nothing for ${this.idleMs} ms`, 'TimeoutError')),
      this.idleMs,
    );
  }

  stop(): void {
    clearTimeout(this.timer);
  }
}

/**
 * An HTTP client for the SDK that completes a local server's event streams.
 * `idleMs` is how long the server may send nothing before the request is
 * ended; 0 is no such limit.
 */
export function localHttpClient(idleMs = 0): HTTPClient {
  // No limits of fetch's own: see the top of this file.
  const dispatcher = new Agent({ headersTimeout: 0, bodyTimeout: 0 });
  return new HTTPClient({
    fetcher: async (rawInput, rawInit) => {
      const [input, init] = await repaired(rawInput, rawInit);
      const watchdog = new Watchdog(idleMs);
      const callerSignal = init?.signal ?? (input instanceof Request ? input.signal : undefined);
      const signal = callerSignal ? AbortSignal.any([callerSignal, watchdog.signal]) : watchdog.signal;
      try {
        // `dispatcher` is undici's, which Node's fetch is; the DOM types do not know it.
        const res = await fetch(input, { ...init, signal, dispatcher } as RequestInit);
        if (!res.body || !(res.headers.get('content-type') ?? '').includes('text/event-stream')) {
          const body = await res.arrayBuffer();
          return new Response(res.status === 204 || res.status === 304 ? null : body, { status: res.status, headers: res.headers });
        }
        const decoder = new TextDecoder();
        let body = '';
        for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
          watchdog.touch();
          body += decoder.decode(chunk, { stream: true });
        }
        body += decoder.decode();
        return new Response(completeEvents(body), { status: res.status, headers: res.headers });
      } finally {
        watchdog.stop();
      }
    },
  });
}
