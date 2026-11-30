import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, readdirSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  Budget,
  Handoffs,
  callsMade,
  copied,
  copiedNoteDirective,
  countStall,
  frameCapped,
  frameInterrupted,
  frameResume,
  handoffDirective,
  hostNote,
  itemsAdded,
  nextStep,
  section,
  settleNote,
  type StallCheck,
} from '../src/handoff.js';
import { Store } from '../src/store.js';

const round = (inputTokens = 1000, calls = 1) => ({
  text: '',
  toolCalls: Array(calls).fill({}),
  toolResults: Array(calls).fill({}),
  usage: { inputTokens },
});
const limits = { maxSteps: 5, inputTokens: 100_000, items: 80 };
const target = { adapter: 'cli', conversationId: 'cli:local', replyRef: null };
const dataDir = () => mkdtempSync(join(tmpdir(), 'gwen-handoff-'));

test('a run inside every limit is not stopped', () => {
  const budget = new Budget(limits);
  assert.equal(budget.stopWhen({ steps: [round(), round()] }), false);
  assert.equal(budget.reason, undefined);
  assert.equal(budget.handedOff(3), false);
});

test('the step limit stops the run', () => {
  const budget = new Budget(limits);
  assert.equal(budget.stopWhen({ steps: Array(5).fill(round()) }), true);
  assert.equal(budget.reason, 'steps');
});

test('the token limit reads the newest round, not the sum', () => {
  const summed = new Budget(limits);
  assert.equal(summed.stopWhen({ steps: [round(60_000), round(60_000)] }), false);
  const full = new Budget(limits);
  assert.equal(full.stopWhen({ steps: [round(1000), round(100_000)] }), true);
  assert.equal(full.reason, 'tokens');
});

test('the item limit counts what this run added', () => {
  // 1 input + 4 rounds of 10 calls and 10 results = 81 items.
  const steps = Array(4).fill(round(1000, 10));
  assert.equal(itemsAdded(steps), 81);
  const budget = new Budget(limits);
  assert.equal(budget.stopWhen({ steps }), true);
  assert.equal(budget.reason, 'items');
});

test('a limit of 0 is off', () => {
  const budget = new Budget({ maxSteps: 50, inputTokens: 0, items: 0 });
  assert.equal(budget.stopWhen({ steps: Array(10).fill(round(250_000, 10)) }), false);
});

test('only the forced final request counts as a handoff', () => {
  const budget = new Budget(limits);
  budget.stopWhen({ steps: Array(5).fill(round()) });
  // 5 tool rounds, then a plain-text answer: the task finished at the limit.
  assert.equal(budget.handedOff(6), false);
  // 5 tool rounds, a 6th response still calling tools, then the forced note.
  assert.equal(budget.handedOff(7), true);
});

test('a note is saved for reading, kept in history, and left pending', () => {
  const dir = dataDir();
  const handoffs = new Handoffs(dir, { maxResumes: 2, stallNotes: 2, inputTokens: 0, items: 0 });
  const pending = handoffs.save(target, 'Task: write the spec', 'steps', 0, new Date('2026-11-24T22:00:00Z'));
  assert.equal(pending.resume, 1);
  assert.equal(pending.capped, false);
  assert.equal(readFileSync(join(dir, 'handoffs', 'cli_local.md'), 'utf8'), 'Task: write the spec\n');
  assert.ok(existsSync(join(dir, 'handoffs', 'cli_local.20261124T220000Z.md')));
  assert.deepEqual(handoffs.pending('cli:local'), pending);
  assert.deepEqual(handoffs.all(), [pending]);
  handoffs.clear('cli:local');
  assert.equal(handoffs.pending('cli:local'), undefined);
  assert.deepEqual(handoffs.all(), []);
});

test('the resume limit caps the chain, and a person starts the count again', () => {
  const handoffs = new Handoffs(dataDir(), { maxResumes: 2, stallNotes: 2, inputTokens: 0, items: 0 });
  assert.equal(handoffs.save(target, 'n', 'steps', 1).capped, false);
  assert.equal(handoffs.save(target, 'n', 'steps', 2).capped, true);
  const second = handoffs.save(target, 'n', 'tokens', 1);
  assert.equal(second.resume, 2);
  handoffs.restart('cli:local');
  assert.equal(handoffs.pending('cli:local')?.resume, 1);
  assert.equal(handoffs.pending('cli:local')?.id, second.id);
});

test('maxResumes 0 turns handoff off', () => {
  assert.equal(new Handoffs(dataDir(), { maxResumes: 0, stallNotes: 2, inputTokens: 0, items: 0 }).enabled, false);
});

test('framing carries the note and says what happens next', () => {
  const handoffs = new Handoffs(dataDir(), { maxResumes: 1, stallNotes: 2, inputTokens: 0, items: 0 });
  const live = handoffs.save(target, 'NOTE BODY', 'steps', 0);
  const capped = handoffs.save(target, 'NOTE BODY', 'steps', 1);
  assert.match(frameResume(live, 1, 'Rick'), /^\[Automatic resume 1 of 1\..*\]\n\nNOTE BODY$/s);
  assert.match(frameInterrupted(live), /cancel_resume/);
  assert.doesNotMatch(frameInterrupted(capped), /cancel_resume/);
  assert.match(frameCapped(capped, 1), /after 1 automatic resumes.*NOTE BODY/s);
  assert.match(handoffDirective('Rick'), /what Rick asked for/);
});

test('retiring a conversation moves its state to backup', () => {
  const dir = dataDir();
  const store = new Store(dir);
  assert.equal(store.retire('cli:local', 'handoff-x'), undefined);
  mkdirSync(join(dir, 'conversations'), { recursive: true });
  writeFileSync(join(dir, 'conversations', 'cli_local.json'), '{}');
  const to = store.retire('cli:local', 'handoff-x');
  assert.equal(to, join(dir, 'backup', 'cli_local.handoff-x.json'));
  assert.deepEqual(readdirSync(join(dir, 'conversations')), []);
  assert.ok(existsSync(to!));
});

const NOTE = [
  'Task: Rick: "finish the spec".',
  'Done (verified):',
  '- sections 1 to 4 committed.',
  'State:',
  '- ~/src/ticketing on main.',
  'Next:',
  '1. FIX check_refs in ~/src/doc-kit/check.sh.',
  '2. Run test.sh.',
  'Open: none.',
].join('\n');

test('nextStep is the first item under Next', () => {
  assert.equal(nextStep(NOTE), 'FIX check_refs in ~/src/doc-kit/check.sh.');
  assert.equal(nextStep('**Next**\n- write section 5\n- commit'), 'write section 5');
  assert.equal(nextStep('Next:\nwrite section 5, then commit.'), 'write section 5, then commit.');
  assert.equal(nextStep('Task: x\nDone: y'), '');
});

test('a stall stops the chain before the resume limit', () => {
  const handoffs = new Handoffs(dataDir(), { maxResumes: 10, stallNotes: 2, inputTokens: 0, items: 0 });
  const once = handoffs.save(target, NOTE, 'steps', 2, new Date(), 1);
  assert.equal(once.capped, false);
  assert.equal(once.stopped, undefined);
  assert.match(frameResume(once, 10, 'Rick'), /same unsolved problem.*reply to Rick now/s);
  const twice = handoffs.save(target, NOTE, 'steps', 3, new Date(), 2);
  assert.equal(twice.capped, true);
  assert.equal(twice.stopped, 'stalled');
  assert.match(frameCapped(twice, 10), /3 runs in a row ended on the same unsolved problem.*FIX check_refs/s);
});

test('a chain that keeps moving is stopped only by the resume limit', () => {
  const handoffs = new Handoffs(dataDir(), { maxResumes: 2, stallNotes: 2, inputTokens: 0, items: 0 });
  const moving = handoffs.save(target, NOTE, 'steps', 1);
  assert.equal(moving.stalled, 0);
  assert.doesNotMatch(frameResume(moving, 2, 'Rick'), /same unsolved problem/);
  assert.equal(handoffs.save(target, NOTE, 'steps', 2).stopped, 'resumes');
});

test('stallNotes 0 turns stall stopping off', () => {
  const handoffs = new Handoffs(dataDir(), { maxResumes: 10, stallNotes: 0, inputTokens: 0, items: 0 });
  assert.equal(handoffs.save(target, NOTE, 'steps', 3, new Date(), 5).capped, false);
});

test('a person speaking clears the stall count', () => {
  const handoffs = new Handoffs(dataDir(), { maxResumes: 10, stallNotes: 2, inputTokens: 0, items: 0 });
  handoffs.save(target, NOTE, 'steps', 0, new Date(), 1);
  handoffs.restart(target.conversationId);
  assert.equal(handoffs.pending(target.conversationId)?.stalled, 0);
});

const MOVED = NOTE.replace('- sections 1 to 4 committed.', '- sections 1 to 5 committed.').replace('1. FIX check_refs in ~/src/doc-kit/check.sh.\n', '');

test('section reads one heading of a note, whatever the spacing', () => {
  assert.equal(section(NOTE, 'Done'), 'Done (verified): - sections 1 to 4 committed.');
  assert.equal(section(NOTE, 'Open'), 'Open: none.');
  assert.equal(section('## Done\n\n-  a\n## Next\n- b', 'Done'), '## Done - a');
  assert.equal(section('Task: x', 'Done'), '');
});

test('a copied note is the same text, or the same Done and Next', () => {
  assert.equal(copied(NOTE, NOTE), true);
  assert.equal(copied(NOTE, `  ${NOTE.replaceAll('\n', '\n\n')} \n`), true);
  // Reworded around the edges, with nothing new done and nothing new next.
  assert.equal(copied(NOTE, NOTE.replace('Open: none.', 'Open: nothing.').replace('on main.', 'on main (clean).')), true);
  assert.equal(copied(NOTE, MOVED), false);
  assert.equal(copied(NOTE, NOTE.replace('sections 1 to 4', 'sections 1 to 5')), false);
  assert.equal(copied(NOTE, NOTE.replace('1. FIX check_refs', '1. Rewrite check_refs')), false);
  // Two notes without the headings are compared as whole texts only.
  assert.equal(copied('still working', 'still working on it'), false);
});

test('a note that is not a copy is kept without asking again', async () => {
  let asked = 0;
  const ask = async () => (asked++, 'unused');
  assert.deepEqual(await settleNote(NOTE, MOVED, ask), { note: MOVED, retried: false, copied: false });
  // A first run did not start from a note, so there is nothing to copy.
  assert.deepEqual(await settleNote(undefined, NOTE, ask), { note: NOTE, retried: false, copied: false });
  assert.equal(asked, 0);
});

test('a copied note is asked for once more, and the new one is kept', async () => {
  const directives: string[] = [];
  const settled = await settleNote(NOTE, NOTE, async (directive) => (directives.push(directive), `${MOVED}\n`));
  assert.deepEqual(settled, { note: MOVED, retried: true, copied: false });
  assert.deepEqual(directives, [copiedNoteDirective()]);
  assert.match(directives[0]!, /unchanged from the note this turn started with/);
  assert.match(directives[0]!, /"Done" must include what this turn did/);
  assert.match(directives[0]!, /"Next" must start with the first thing that is not yet done/);
});

test('a second copy is kept and marked, with no third request', async () => {
  let asked = 0;
  const settled = await settleNote(NOTE, NOTE, async () => (asked++, NOTE));
  assert.deepEqual(settled, { note: NOTE, retried: true, copied: true });
  assert.equal(asked, 1);
});

test('a failed or empty second request keeps the first note', async () => {
  assert.deepEqual(await settleNote(NOTE, NOTE, async () => '  '), { note: NOTE, retried: true, copied: true, error: 'empty' });
  const failed = await settleNote(NOTE, NOTE, async () => Promise.reject(new Error('503')));
  assert.deepEqual(failed, { note: NOTE, retried: true, copied: true, error: '503' });
});

test('the directive warns against copying only on a run that began from a note', () => {
  const first = handoffDirective('Rick');
  const resumed = handoffDirective('Rick', true);
  assert.equal(handoffDirective('Rick', false), first);
  assert.doesNotMatch(first, /Do not copy it/);
  assert.match(resumed, /note at the top of this conversation was written before this turn started.*Do not copy it\. Write what is true now/s);
  // The same directive with one paragraph added before the last.
  const added = resumed.split('\n\n').filter((paragraph) => !first.includes(paragraph));
  assert.equal(added.length, 1);
  assert.equal(resumed.replace(`${added[0]}\n\n`, ''), first);
  assert.ok(resumed.endsWith('Write only the note. Keep it under 600 words.'));
});

const STEP = 'FIX check_refs in ~/src/doc-kit/check.sh.';
const judged = (same: number, error?: string) => {
  const calls: Array<[string, string]> = [];
  const judge: StallCheck['judge'] = async (previous, next) => (calls.push([previous, next]), { same, ms: 1, ...(error ? { error } : {}) });
  return { calls, judge };
};
const check = (over: Partial<StallCheck>): StallCheck => ({
  before: { step: STEP, stalled: 0, work: 'aaa' },
  step: STEP,
  copied: false,
  probed: true,
  work: 'aaa',
  threshold: 0.6,
  judge: judged(0.98).judge,
  ...over,
});

test('the same step with no new commit counts towards a stall', async () => {
  const { calls, judge } = judged(0.98);
  const { stalled, fields } = await countStall(check({ judge }));
  assert.equal(stalled, 1);
  assert.deepEqual(calls, [[STEP, STEP]]);
  assert.deepEqual(fields, { workMoved: false, sameProblem: 0.98, stalled: 1, stallMs: 1, stallError: undefined });
  assert.equal((await countStall(check({ before: { step: STEP, stalled: 1, work: 'aaa' } }))).stalled, 2);
});

test('the same step with a new commit is progress, and Jev is not asked', async () => {
  const { calls, judge } = judged(0.99);
  const { stalled, fields } = await countStall(check({ before: { step: STEP, stalled: 1, work: 'aaa' }, work: 'bbb', judge }));
  assert.equal(stalled, 0);
  assert.deepEqual(fields, { workMoved: true, stalled: 0 });
  assert.deepEqual(calls, []);
});

test('a step that moved on is progress whatever the work state', async () => {
  assert.equal((await countStall(check({ before: { step: STEP, stalled: 1, work: 'aaa' }, judge: judged(0.2).judge }))).stalled, 0);
});

test('a Jev failure counts as progress', async () => {
  // sameProblem reports a failure as probability 0 with the error.
  const { stalled, fields } = await countStall(check({ before: { step: STEP, stalled: 1, work: 'aaa' }, judge: judged(0, 'timeout').judge }));
  assert.equal(stalled, 0);
  assert.equal(fields.stallError, 'timeout');
});

test('a work state that could not be read counts as progress', async () => {
  assert.equal((await countStall(check({ work: undefined }))).stalled, 0);
  assert.equal((await countStall(check({ before: { step: STEP, stalled: 1 } }))).stalled, 0);
});

test('with no machine the next step decides alone', async () => {
  const { stalled, fields } = await countStall(check({ before: { step: STEP, stalled: 1 }, probed: false, work: undefined }));
  assert.equal(stalled, 2);
  assert.equal(fields.workMoved, undefined);
});

test('a copied note leaves the stall count where it was, and Jev is not asked', async () => {
  const { calls, judge } = judged(0.99);
  assert.deepEqual(await countStall(check({ before: { step: STEP, stalled: 1, work: 'aaa' }, copied: true, judge })), { stalled: 1, fields: { stalled: 1 } });
  assert.equal((await countStall(check({ copied: true, judge }))).stalled, 0);
  assert.deepEqual(calls, []);
});

test('the first note of a chain, or one with no next step, never counts', async () => {
  assert.deepEqual(await countStall(check({ before: undefined })), { stalled: 0, fields: {} });
  assert.equal((await countStall(check({ step: '' }))).stalled, 0);
  assert.equal((await countStall(check({ before: { step: '', stalled: 1, work: 'aaa' } }))).stalled, 0);
});

test('the work state is saved with the note', () => {
  const handoffs = new Handoffs(dataDir(), { maxResumes: 10, stallNotes: 2, inputTokens: 0, items: 0 });
  assert.equal(handoffs.save(target, NOTE, 'steps', 0, new Date(), 0, 'aaa').work, 'aaa');
  assert.equal(handoffs.pending(target.conversationId)?.work, 'aaa');
  assert.equal('work' in handoffs.save(target, NOTE, 'steps', 0), false);
});

// A run that ended on a failed model request.

const runState = [
  { role: 'user', content: 'earlier question' },
  { type: 'function_call', callId: 'old', name: 'web_search', arguments: '{"query":"old"}' },
  { type: 'function_call_output', callId: 'old', output: '{}' },
  { role: 'assistant', type: 'message', content: 'earlier answer' },
  { role: 'user', content: 'build it' },
  { type: 'function_call', callId: 'a', name: 'sandbox_run', arguments: '{"command":"git clone x"}' },
  { type: 'function_call_output', callId: 'a', output: '{"exitCode":0}' },
  { type: 'function_call', callId: 'b', name: 'sandbox_run', arguments: '{"command":"make"}' },
];

test('the calls a run made are the answered ones after its own input', () => {
  assert.deepEqual(callsMade(runState, 'build it'), [{ name: 'sandbox_run', arguments: '{"command":"git clone x"}' }]);
});

test('a run whose input never reached the state has made no calls', () => {
  // The first request failed: the state still ends with the turn before.
  assert.deepEqual(callsMade(runState.slice(0, 4), 'build it'), []);
  assert.deepEqual(callsMade(undefined, 'build it'), []);
});

test('the note request after an error says the step was lost, under the same headings', () => {
  const directive = handoffDirective('Rick', false, true);
  assert.match(directive, /^Your last step in this turn was lost to an error/);
  assert.doesNotMatch(directive, /resource limit/);
  for (const heading of ['Task:', 'Done:', 'State:', 'Next:', 'Open:']) assert.ok(directive.includes(heading));
  assert.match(handoffDirective('Rick'), /^You have reached a resource limit/);
});

test('the host’s note for a first run has the task, the calls and a next step', () => {
  const calls = [{ name: 'sandbox_run', arguments: `{"command":"${'x'.repeat(1000)}"}` }];
  const note = hostNote({ from: undefined, input: 'Build the image.', calls, error: 'RequestTimeoutError: Request timed out', owner: 'Rick' });
  assert.match(note, /^\[The host wrote this note, not you\. Your last run made 1 tool call and then a model request failed \(RequestTimeoutError: Request timed out\)/);
  assert.match(note, /Task: what this run was given:\nBuild the image\./);
  assert.match(note, /- sandbox_run \{"command":"x{288} \[\.\.\. 714 more characters\]/);
  assert.equal(nextStep(note), 'Check what the tool calls listed in this note left behind (files, branches, commits, running jobs) before you repeat any of them.');
  assert.ok(note.length < 2000);
});

test('the host’s note for a resumed run carries the note it started from, whole', () => {
  const calls = Array.from({ length: 40 }, (_, i) => ({ name: 'sandbox_run', arguments: `{"command":"step ${i}"}` }));
  const note = hostNote({ from: NOTE, input: 'ignored', calls, error: 'boom', owner: 'Rick' });
  assert.ok(note.includes(NOTE));
  assert.match(note, /\(10 earlier calls not shown\)\n- sandbox_run \{"command":"step 10"\}/);
  assert.ok(note.endsWith('- sandbox_run {"command":"step 39"}'));
  assert.doesNotMatch(note, /ignored/);
  // The next step is still the one the carried note names.
  assert.equal(nextStep(note), nextStep(NOTE));
});

test('a parked note waits for a person and is not resumed', () => {
  const dir = dataDir();
  const handoffs = new Handoffs(dir, { maxResumes: 5, stallNotes: 2, inputTokens: 0, items: 0 });
  const pending = handoffs.save(target, NOTE, 'error', 0);
  assert.equal(pending.capped, false);
  handoffs.clear(target.conversationId);
  const parked = handoffs.park(pending);
  assert.equal(parked.id, pending.id);
  const waiting = handoffs.pending(target.conversationId)!;
  assert.equal(waiting.capped, true);
  assert.equal(waiting.stopped, 'error');
  assert.equal(waiting.reason, 'error');
  assert.match(frameInterrupted(waiting), /A model error then stopped the task before it could carry on\. Answer the message below\./);
});
