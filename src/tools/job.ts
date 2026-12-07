import { tool } from '@openrouter/agent';
import { z } from 'zod';
import type { Clockwork } from '../clockwork.js';
import { errText } from '../log.js';

/**
 * job_start / job_finish: work a Clockwork project ticket (0.15.0). While a
 * job is active in this conversation, the harness heartbeats its run and
 * posts this conversation's model usage to it instead of the chat ticket.
 * Offered only when Clockwork is configured.
 */
export function jobTools(cw: Clockwork, adapter: string, conversationId: string, model: string) {
  const jobStart = tool({
    name: 'job_start',
    description: [
      'Claim a Clockwork project ticket (e.g. TDEV-3) when Rick or Claude hands you a job by its ticket.',
      'Call it before any work on the job. It returns the ticket: its description names the brief to follow.',
      'From now until job_finish, your work in this conversation is recorded on the job and kept alive.',
      'One job per conversation at a time.',
    ].join(' '),
    inputSchema: z.object({
      ticket: z.string().min(1).max(64).describe('The ticket ref, e.g. TDEV-3.'),
    }),
    execute: async ({ ticket }) => {
      try {
        return await cw.startJob(adapter, conversationId, ticket.trim(), model);
      } catch (e) {
        return { error: errText(e) };
      }
    },
  });

  const jobFinish = tool({
    name: 'job_finish',
    description: [
      "Close this conversation's active job when the brief's work is done (outcome complete) or cannot be done (outcome fail).",
      "The summary is your job report, exactly as the brief's Report section asks: branch, head hash, test counts, problems.",
      'Claude reviews it and records the verdict; a failed review reopens the ticket for you.',
    ].join(' '),
    inputSchema: z.object({
      outcome: z.enum(['complete', 'fail']),
      summary: z.string().min(1).max(20000).describe('The report. For fail, say what blocked you.'),
    }),
    execute: async ({ outcome, summary }) => {
      try {
        return await cw.finishJob(adapter, conversationId, outcome, summary);
      } catch (e) {
        return { error: errText(e) };
      }
    },
  });

  return [jobStart, jobFinish] as const;
}
