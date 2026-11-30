# Gwen

A personal concierge agent on the [OpenRouter Agent SDK](https://openrouter.ai/docs), with pluggable chat adapters.

One front-model turn per message. Before the model is called, long-term memory
(Hindsight) is searched and the message is routed (Jev, through OpenRouter's
Decisions API), both concurrently and both bounded by a timeout. The model's
final text is posted by the host. Research that needs several sources runs as
a background job and its report arrives later as a message of its own.

## Layout

| Path | What it holds |
|---|---|
| `src/gwen.ts` | The turn loop |
| `src/frame.ts` | Every word the model is shown about a turn (pure functions) |
| `src/tools/` | Tools the model can call: web, memory, history, library, research, sandbox, skills |
| `src/skills.ts`, `src/mcp.ts` | Skills: procedures and MCP servers she loads only when a job needs them |
| `src/sandbox.ts` | SSH to Gwen's own Linux machine |
| `src/research.ts` | Background research jobs |
| `src/transcript.ts` | The permanent chat record that `search_history` reads |
| `src/memory.ts`, `src/jev.ts` | Hindsight and Jev clients |
| `src/http.ts` | The one JSON-over-HTTP helper every client uses |
| `src/adapters/` | Chat platforms. `types.ts` is the boundary; the core knows nothing platform-specific |
| `src/config.ts` | Every setting, its environment variable and default |
| `persona/README.txt` | Where the system prompt lives (outside this repo) and how to edit it |

## Run it locally

```sh
npm install
GWEN_PERSONA_FILE=~/Developer/lab-fleet/17-buzz/gwen/SOUL.md \
  OPENROUTER_API_KEY=... GWEN_ADAPTERS=cli npm run dev   # type a message, press return
npm test
```

`HINDSIGHT_API_KEY` enables memory; without it Gwen runs without.
`GWEN_SANDBOX_HOST` and `GWEN_SANDBOX_KEY_FILE` give her the `sandbox_run`
tool, a shell on her own machine over SSH; without a host she has no such tool. The Buzz
adapter needs `GWEN_ADAPTERS=buzz`, `BUZZ_RELAY_URL`, `BUZZ_PRIVATE_KEY` and
`BUZZ_OWNER_PUBKEY`. The Telegram adapter needs `GWEN_ADAPTERS=telegram`,
`TELEGRAM_BOT_TOKEN` (from @BotFather) and `TELEGRAM_OWNER`, the one person
she answers: a username, or better a numeric user id, since a username can be
released and claimed by someone else. She answers that person in a private
chat only. Adapters can run together (`GWEN_ADAPTERS=buzz,telegram`); each
conversation keeps its own history, and her memory is shared across all of
them. No secret belongs in this repository.

## Skills

A skill is a written procedure for one kind of job, kept out of the system
prompt. Set `GWEN_SKILLS_DIR` to a directory of markdown files, one skill per
file:

```markdown
---
name: github
description: Read and change issues and pull requests on GitHub.
mcp: github http://github-mcp-server.ai.svc.cluster.local:8080/mcp bearer=GITHUB_MCP_TOKEN
---
The procedure, in markdown.
```

Only each skill's name and description are added to her instructions, one line
per skill. She reads the body with `load_skill` in a turn that needs it, so a
long procedure costs tokens only when it is used. Files are read once at
start. A file that is not a valid skill is logged (`skill skipped`) and left
out; the rest still load.

A skill can name MCP servers with `mcp:` lines (repeatable): a name for the
server, its streamable-HTTP address, and optionally `bearer=<ENV VAR>` to send
that variable's value as a bearer token and `tools=a,b` to offer only those
tools. No MCP tool is defined to the model up front. When the skill loads, the
service connects to its servers and returns their tools' names, descriptions
and argument schemas as part of the `load_skill` result; she then calls one
with `skill_tool(server, tool, arguments)`, which checks the arguments against
the schema first. The tool list of a run is fixed when the run starts, which
is why MCP tools go through this one tool instead of being added one by one.
A tool result longer than 12,000 characters is cut in the middle.

One tool call may take `GWEN_MCP_CALL_TIMEOUT_MS` (default 120000). Past it
the call fails with `<server>/<tool> timed out after N s` and the server is
told to cancel it. Set it above the longest call any of her servers makes: a
call that outlives it is still running, and still billed, when she gives up.
Before 0.9.3 the limit was 60 s whatever the code said: the MCP client's own
default ended a request first. A call that sends nothing for 300 s is ended
by Node's `fetch` whatever this is set to, so a server with calls that long
has to answer as an event stream and send progress.

Log lines `load_skill` and `skill_tool` record which skill and which tool were
used and how long a call took, never arguments or results.

## Chat history

Every message she receives and every reply she sends, on every platform, is
appended to `$GWEN_DATA_DIR/transcript/YYYY-MM.jsonl`: one JSON object per
line with the time (UTC), platform, conversation, speaker and text. It is
never trimmed, unlike the per-conversation state the model is shown, and it
stays on her volume: nothing from it goes to Hindsight or any other service.
It is plain text with no backup of its own.

The `search_history` tool reads it: words that must all appear in one
message, an optional date range and platform, results newest first with the
lines around each match. Conversations are searchable across platforms, not
merged: a Telegram turn still sees only Telegram's recent history until she
searches. `GWEN_TIMEZONE` (an IANA zone, default `UTC`) is the zone dates are
read and shown in.

On first start against a volume with no transcript, what the stored
conversation state still holds is imported once. Imported replies carry the
time of the message they answered.

```sh
grep -i 'word' data/transcript/*.jsonl | jq -r '[.t, .adapter, .speaker, .text] | @tsv'
```

## Where the models run

Every model goes to OpenRouter unless told otherwise. The front model, the
research worker, or both can instead run on a self-hosted llama.cpp
`llama-server`:

```sh
GWEN_FRONT_BASE_URL=http://llama-server.ai.svc.cluster.local:8080/v1
GWEN_FRONT_MODEL=qwen3.8-27b-uncensored   # the server's model name
GWEN_FRONT_TEMPERATURE=0.8                # optional; unset leaves the server's default
GWEN_FRONT_MAX_OUTPUT_TOKENS=8192         # optional; cap on one round, tool-call arguments included
```

`GWEN_RESEARCH_BASE_URL`, `GWEN_RESEARCH_MODEL` and `GWEN_RESEARCH_TEMPERATURE`
do the same for the research worker. To go back to OpenRouter, remove the
`*_BASE_URL` and `*_TEMPERATURE` settings and name an OpenRouter model or
preset again. `OPENROUTER_API_KEY` stays required either way: Jev routing
always goes through OpenRouter.

Reasoning effort is `GWEN_FRONT_EFFORT` and `GWEN_RESEARCH_EFFORT` (`none`,
`minimal`, `low`, `medium`, `high`, `xhigh`, `max`). A value sent in a request
wins over a preset's own reasoning setting, so for a model named as a
`@preset/...` nothing is sent unless the variable is set, and the preset
decides. A model named any other way defaults to `none` (front) or `low`
(research). Some models refuse `none`.

`src/local.ts` is the whole of the difference: llama-server's Responses API
omits fields the Agent SDK requires, and that file fills them in.

## Long tasks: handoff, clear, resume

A task that needs more than one run's budget carries itself on. The host watches each front-model run and stops it at the first limit reached:

| Limit | Setting | Default |
|---|---|---|
| Model rounds in the run | `GWEN_FRONT_MAX_STEPS` | 8 |
| Prompt tokens of the newest round | `GWEN_HANDOFF_INPUT_TOKENS` | 180000 (0 is off) |
| History items the run has added | `GWEN_HANDOFF_ITEMS` | 80 (0 is off) |

When a limit stops a run that was still calling tools, the model is asked, with tools off, for a handoff note to itself (task, done, state, next, open). A run that itself began from a note is also told that the note at the top of its conversation is from before the run and is not to be copied.

A note is checked before it is used. With the last note in front of it the model sometimes writes that note out again, and the next run then starts from a picture a whole run out of date. A note counts as copied when, with whitespace ignored, it is the same text as the note the run started from, or its `Done` and `Next` sections are both the same. The model is then asked once more, told that the note is unchanged and that `Done` must include what this run did. The second answer is used whatever it is; there is no third request.

The host then:

1. saves the note to `handoffs/<conversation>.md` (every note is also kept as `<conversation>.<time>.md`);
2. moves the conversation state to `backup/<conversation>.handoff-<time>.json`, so the next turn starts empty;
3. queues a resume turn whose input is the note.

Nothing is posted to the chat for a handoff or a resume. The reply that ends the task is posted as usual. The transcript is untouched, so `search_history` still reaches the cleared conversation.

`GWEN_MAX_RESUMES` (default 10) caps automatic resumes in a row. At the cap Gwen posts where the task stands and waits; the next message from a person gets the note and starts the count again. `GWEN_MAX_RESUMES=0` turns the whole feature off and a run that hits its step limit ends with a final answer, as before 0.9.0.

A chain of resumes also stops early on a stall. A note counts towards a stall only when both of these hold:

- **The same next step.** The first step under the note's `Next` heading is the same unsolved problem as the first step of the note before it (Jev, through the same Decisions API as routing, at 0.6 or more).
- **No new commit.** The run left the committed work on her machine as it found it. At every handoff the host reads, over the same SSH connection `sandbox_run` uses, the HEAD and local branches of every git repository under her home directory (hidden directories and `node_modules` left out) and keeps a hash of them with the note. A commit, a new branch or a new clone changes the hash.

`GWEN_STALL_NOTES` (default 2) is how many such notes in a row stop the chain; at that count Gwen posts where the task stands and waits, as at the cap, and says it stopped for a stall. One such note puts a warning in the next resume telling her to report instead of trying another variation. `GWEN_STALL_NOTES=0` turns it off.

The second condition is there because the first is the model's own account. On 2026-11-30 a build job that had made two commits was stopped as stalled: its notes were copies, so their next steps matched. Progress is therefore read from her machine by the host, not from the note. Commits are the measure, and uncommitted edits are not, because a run stuck on one bug edits files all day; a task whose runs commit as they go cannot be stopped by a stale or repeated note. The cost of that choice: a run that works a full budget without committing, and ends on the same step, still counts.

Whatever cannot be read counts as progress, so an outage does not stop a healthy task: a Jev failure, and a work state that could not be read now or at the note before. Without `GWEN_SANDBOX_HOST` there is no machine to read and the next step decides alone, as in 0.9.2.

A note that is still a copy after the second request says nothing about the work, so it neither adds to the stall count nor clears it, and Jev is not asked. A model that copies every note can therefore never be stopped as stalled; `GWEN_MAX_RESUMES` is what ends that chain.

A message from a person while a resume is queued runs first, with the note in front of it, and the resume runs after it. That turn alone has a `cancel_resume` tool, for a message that stops or changes the task. A queued resume survives a restart: it is re-queued from `handoffs/<conversation>.pending.json` at boot.

Turn log fields on the turn that handed off: `handoff`, `handoffReason` (`steps`, `tokens`, `items`), `nextResume`, `capped`, `stopped` (`resumes`, `stalled`); for the stall check `workMoved` (whether the work state changed; absent with no machine), `sameProblem` (Jev's probability; absent when a commit already settled it), `stalled`, `stallMs`, `stallError`; for a copied note `noteRetried` (the note was asked for again), `noteCopied` (the note that was kept is still a copy), `noteRetryMs`, `noteRetryError`. `kind: "resume"` is on the turn that carried on.

## Scheduling

Gwen can schedule tasks that fire on a cron schedule and send a prompt to a
conversation. The front model uses the `schedule_create`, `schedule_list`
and `schedule_delete` tools; the cron is interpreted in `GWEN_TIMEZONE`
(default `America/Chicago`).

- Minimum interval between fires is 5 minutes. A cron that fires more often
  is rejected at creation time with a clear error.
- Entries are stored as one JSON file each under
  `$GWEN_DATA_DIR/schedules/`. A corrupt file is skipped at boot with a
  warning; it does not crash the service.
- If the service was down when a scheduled fire was due, the missed run is
  logged (`schedule: missed run while down, not replayed`) but not replayed:
  the next future slot fires normally.
- When a scheduled task fires, the input is framed as
  `[Scheduled task NAME, fired LOCALTIME] PROMPT` and queued as a normal
  turn on the stored conversation. If the adapter is no longer active, the
  fire is skipped with a log line.

## Adding a chat platform

Implement `ChatAdapter` from `src/adapters/types.ts` and add one entry to
`ADAPTERS` in `src/main.ts`.
