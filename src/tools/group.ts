import { tool } from '@openrouter/agent';
import { z } from 'zod';
import { errText } from '../log.js';

/**
 * group_post: say something in the shared Telegram group without being asked
 * there first, e.g. to announce an action on a shared resource before taking
 * it. Offered only when a group is configured. `post` sends the text; a reply
 * to a message in the group is still just the turn's final text.
 */
export function groupTools(post: (text: string) => Promise<void>) {
  const groupPost = tool({
    name: 'group_post',
    description: [
      'Post a short message in the shared Telegram group with Rick and the other bot, unprompted.',
      'Use it to announce, before acting, a change to a shared resource (GPUs, llama-server, comfyui, model profiles, installs, training, renders), @mentioning the other bot.',
      'Do not use it to answer a message that came from the group: your reply goes there already.',
    ].join(' '),
    inputSchema: z.object({
      text: z.string().min(1).max(1000).describe('The message. Keep it to one or two sentences.'),
    }),
    execute: async ({ text }) => {
      try {
        await post(text);
        return { posted: true };
      } catch (e) {
        return { error: errText(e) };
      }
    },
  });
  return [groupPost] as const;
}
