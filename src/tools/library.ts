import { tool } from '@openrouter/agent';
import { z } from 'zod';
import type { Hindsight, RecallOptions } from '../memory.js';

// The library: shared, synthesized knowledge of subjects Gwen was asked to
// study, filed by topic and readable by other bots. Task research never goes in.
// Unlike memory it is never searched before a turn; these tools are the only
// way in. Research reports reach it through start_research's libraryTopic.

/** Reference lookups are deliberate, so they get more time and text than the per-turn recall. */
const LIBRARY_RECALL: RecallOptions = { budget: 'mid', maxTokens: 3000, timeoutMs: 20_000 };

const topic = z.string().min(2).describe('Short topic name, e.g. "adhd" or "the-body-keeps-the-score". Reuse an existing topic when one fits.');

export function libraryTools(memory: Hindsight) {
  const libraryTopics = tool({
    name: 'library_topics',
    description: 'List the topics in your library and how many facts each holds. Check this before filing under a new topic or saying the library has nothing on a subject.',
    inputSchema: z.object({}),
    execute: async () => ({ topics: await memory.libraryTopics() }),
  });

  const librarySearch = tool({
    name: 'library_search',
    description:
      'Search your library of studied reference material. Give a topic to search only that topic, or leave it out to search everything. Each result carries the source it was filed with.',
    inputSchema: z.object({ query: z.string().min(3), topic: topic.optional() }),
    execute: async ({ query, topic }) => {
      const entries = await memory.searchLibrary(query, topic, LIBRARY_RECALL);
      return { count: entries.length, entries };
    },
  });

  const libraryFile = tool({
    name: 'library_file',
    description:
      'File your own synthesis in the shared library: what a source or a body of sources establishes about a subject, never the source text itself. Other assistants read it too, so write general knowledge of the subject, not notes about Rick, his systems or a task; facts about Rick go to remember instead. Only for a subject Rick asked you to study. For research with several sources, use start_research with libraryTopic and let the report be filed for you.',
    inputSchema: z.object({
      topic,
      content: z.string().min(40).describe('Your synthesis, in full sentences that stand on their own: what is established, where sources disagree, what is unknown.'),
      source: z.string().min(4).describe('Where it came from: URL, or title and author, plus the kind of source.'),
    }),
    execute: async ({ topic, content, source }) => ({ filed: true, topic: await memory.fileInLibrary(topic, content, source) }),
  });

  return [libraryTopics, librarySearch, libraryFile] as const;
}
