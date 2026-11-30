import { createServer, type Server } from 'node:http';

// A model server for tests that speaks as much of the Responses API as
// llama-server does: every request is answered with a server-sent-event
// stream that ends in `response.completed`. Each test supplies a script that
// decides, per request, what the model "says" and how slowly.

export interface FakeReply {
  /** Plain text the model answers with. */
  text?: string;
  /** Tool calls the model makes instead. */
  calls?: Array<{ name: string; arguments: unknown }>;
  /** Answer with this HTTP status and no stream. */
  status?: number;
  /** Wait this long before sending anything, headers included. */
  silentMs?: number;
  /** After the headers, send this many deltas, one every `everyMs`, before the terminal event. */
  deltas?: number;
  everyMs?: number;
  /** Prompt size to report. */
  inputTokens?: number;
}

export interface FakeRequest {
  /** 0 for the first request the server received. */
  index: number;
  body: { input?: unknown; tools?: unknown[]; tool_choice?: unknown; [key: string]: unknown };
}

export interface FakeModel {
  /** The `/v1` address, for GWEN_FRONT_BASE_URL. */
  url: string;
  requests: FakeRequest[];
  close: () => Promise<void>;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export async function fakeModel(script: (request: FakeRequest) => FakeReply | Promise<FakeReply>): Promise<FakeModel> {
  const requests: FakeRequest[] = [];
  const server: Server = createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => (raw += chunk));
    req.on('end', async () => {
      const request: FakeRequest = { index: requests.length, body: JSON.parse(raw) };
      requests.push(request);
      // A script may wait: that holds this request open at the model.
      const reply = await script(request);
      if (reply.silentMs) await sleep(reply.silentMs);
      if (res.destroyed) return;
      if (reply.status) {
        res.writeHead(reply.status, { 'content-type': 'application/json' }).end(JSON.stringify({ error: { code: reply.status, message: 'fake failure' } }));
        return;
      }
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      for (let i = 0; i < (reply.deltas ?? 0); i++) {
        res.write(`data: ${JSON.stringify({ type: 'response.output_text.delta', item_id: 'msg_1', output_index: 0, content_index: 0, delta: 'x' })}\n\n`);
        await sleep(reply.everyMs ?? 0);
        if (res.destroyed) return;
      }
      const id = `${request.index}`;
      const output = reply.calls
        ? reply.calls.map((call, i) => ({
            id: `fc_${id}_${i}`,
            type: 'function_call',
            status: 'completed',
            call_id: `call_${id}_${i}`,
            name: call.name,
            arguments: JSON.stringify(call.arguments),
          }))
        : [
            {
              id: `msg_${id}`,
              type: 'message',
              role: 'assistant',
              status: 'completed',
              content: [{ type: 'output_text', text: reply.text ?? '', annotations: [] }],
            },
          ];
      const inputTokens = reply.inputTokens ?? 100;
      const response = {
        id: `resp_${id}`,
        object: 'response',
        created_at: 1795399199,
        status: 'completed',
        model: 'fake',
        output,
        usage: { input_tokens: inputTokens, output_tokens: 10, total_tokens: inputTokens + 10, input_tokens_details: { cached_tokens: 0 } },
      };
      res.end(`data: ${JSON.stringify({ type: 'response.completed', response })}\n\n`);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as { port: number };
  return {
    url: `http://127.0.0.1:${port}/v1`,
    requests,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}
