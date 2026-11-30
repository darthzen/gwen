// One JSON object per line. Never pass secrets or message bodies at info level;
// turn records carry sizes and timings, which is what the latency record needs.
type Fields = Record<string, unknown>;

function emit(level: string, msg: string, fields?: Fields): void {
  const line = JSON.stringify({ ts: new Date().toISOString(), level, msg, ...fields });
  (level === 'error' || level === 'warn' ? process.stderr : process.stdout).write(line + '\n');
}

export const log = {
  info: (msg: string, f?: Fields) => emit('info', msg, f),
  warn: (msg: string, f?: Fields) => emit('warn', msg, f),
  error: (msg: string, f?: Fields) => emit('error', msg, f),
  debug: (msg: string, f?: Fields) => {
    if (process.env.GWEN_DEBUG) emit('debug', msg, f);
  },
};

/** An error as one line. The cause is added when it says more: which limit ended a request, for one. */
export function errText(e: unknown): string {
  if (!(e instanceof Error)) return String(e);
  const cause = e.cause instanceof Error ? (e.cause.message.split('\n')[0] ?? '').slice(0, 200) : '';
  return `${e.name}: ${e.message}${cause && !e.message.includes(cause) ? ` (${cause})` : ''}`;
}
