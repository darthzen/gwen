import { createServer, type Server } from 'node:http';

// An MCP server over plain JSON responses, for tests. Its tool `wait` answers
// after `ms` milliseconds. Each name in `extra` is one more tool, which
// answers with its own name. `methods` is every request received, in order:
// one `initialize` per connection made.

export async function fakeMcp(extra: string[] = []): Promise<{ url: string; methods: string[]; close: () => Promise<void> }> {
  const methods: string[] = [];
  const server: Server = createServer((req, res) => {
    if (req.method !== 'POST') {
      res.writeHead(405).end();
      return;
    }
    let raw = '';
    req.on('data', (chunk) => (raw += chunk));
    req.on('end', () => {
      const { id, method, params } = JSON.parse(raw) as { id?: number; method: string; params?: any };
      const reply = (body: object, delay = 0): void => {
        setTimeout(() => {
          if (res.destroyed) return;
          res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id, ...body }));
        }, delay);
      };
      methods.push(method);
      if (id === undefined) {
        res.writeHead(202).end();
      } else if (method === 'initialize') {
        reply({ result: { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'fake', version: '0' } } });
      } else if (method === 'tools/list') {
        reply({
          result: {
            tools: [
              { name: 'wait', description: 'Answer after ms milliseconds.', inputSchema: { type: 'object', properties: { ms: { type: 'number' } }, required: ['ms'] } },
              ...extra.map((name) => ({ name, description: `Answer ${name}.`, inputSchema: { type: 'object', properties: {} } })),
            ],
          },
        });
      } else if (method === 'tools/call' && params.name !== 'wait') {
        reply({ result: { content: [{ type: 'text', text: params.name }] } });
      } else if (method === 'tools/call') {
        reply({ result: { content: [{ type: 'text', text: 'waited' }] } }, Number(params.arguments.ms));
      } else {
        reply({ error: { code: -32601, message: `Method not found: ${method}` } });
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as { port: number };
  return {
    url: `http://127.0.0.1:${port}/mcp`,
    methods,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}
