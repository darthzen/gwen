import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Hindsight, topicTag } from '../src/memory.js';

test('a topic name and its tag form are the same topic', () => {
  assert.equal(topicTag('ADHD & Autism'), 'adhd-autism');
  assert.equal(topicTag('adhd-autism'), 'adhd-autism');
  assert.equal(topicTag('  The Body Keeps the Score!  '), 'the-body-keeps-the-score');
  assert.equal(topicTag('???'), '');
});

test('library filing sends provenance as context and extra fields as metadata', async (t) => {
  const bodies: unknown[] = [];
  const urls: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, init: { body: string }) => {
    urls.push(url);
    bodies.push(JSON.parse(init.body));
    return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
  });
  const memory = new Hindsight({
    url: 'http://hindsight.test',
    key: 'k',
    banks: { user: 'default', self: 'gwen' },
    libraryBank: 'library',
    prefetchTimeoutMs: 1000,
    prefetchMaxTokens: 100,
  });
  const tag = await memory.fileInLibrary('ADHD', 'the report', 'Research report, job r-1, topic ADHD', 'r-1', {
    question: 'how does the lab handle CI?',
    jobId: 'r-1',
  });
  assert.equal(tag, 'adhd');
  assert.match(urls[0] ?? '', /\/banks\/library\/memories$/);
  const item = (bodies[0] as { items: Record<string, unknown>[] }).items[0]!;
  assert.equal(item.context, 'Research report, job r-1, topic ADHD');
  assert.deepEqual(item.metadata, { question: 'how does the lab handle CI?', jobId: 'r-1' });
  assert.deepEqual(item.tags, ['adhd']);
  assert.equal(item.document_id, 'r-1');
});

test('library filing without metadata sends none', async (t) => {
  const bodies: unknown[] = [];
  t.mock.method(globalThis, 'fetch', async (_url: string, init: { body: string }) => {
    bodies.push(JSON.parse(init.body));
    return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
  });
  const memory = new Hindsight({
    url: 'http://hindsight.test',
    key: 'k',
    banks: { user: 'default', self: 'gwen' },
    libraryBank: 'library',
    prefetchTimeoutMs: 1000,
    prefetchMaxTokens: 100,
  });
  await memory.fileInLibrary('sleep', 'a synthesis of sleep research', 'Gwen notes on a review article');
  const item = (bodies[0] as { items: Record<string, unknown>[] }).items[0]!;
  assert.equal('metadata' in item, false);
});
