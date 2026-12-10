import { tool } from '@openrouter/agent';
import { z } from 'zod';
import { errText } from '../log.js';

/** `tell_rick` for an owner named Rick. */
export function ownerToolName(ownerName: string): string {
  const slug = ownerName.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');
  return `tell_${slug || 'owner'}`;
}

/**
 * tell_<owner>: message the owner in their private chat without being asked
 * there first. The shared group is for the bots and the owner keeps it muted,
 * so this is how a bot reaches them from a group turn, a job or a schedule.
 * Offered only when the turn is not already the owner's private chat, where
 * the turn's final text reaches them anyway. Nothing is copied automatically:
 * the bot decides what the owner needs to hear and words it for them.
 */
export function ownerTools(ownerName: string, post: (text: string) => Promise<void>) {
  const tell = tool({
    name: ownerToolName(ownerName),
    description: [
      `Send ${ownerName} a private message, unprompted. ${ownerName} keeps the shared group muted and does not read it, so this is the only way to reach them from there.`,
      `Use it when ${ownerName} needs to know or decide something: a result they asked for, a question only they can answer, a problem they should hear about, or a short overview of something settled in the group.`,
      `Write it for ${ownerName}, in plain words, complete on its own: they have not seen the group conversation. Do not paste a group post.`,
    ].join(' '),
    inputSchema: z.object({
      text: z.string().min(1).max(3000).describe(`The message to ${ownerName}.`),
    }),
    execute: async ({ text }) => {
      try {
        await post(text);
        return { sent: true };
      } catch (e) {
        return { error: errText(e) };
      }
    },
  });
  return [tell] as const;
}
