import { z } from 'zod';
import type { JevConfig } from './config.js';
import { requestJson } from './http.js';
import { OPENROUTER_API } from './openrouter.js';
import { log, errText } from './log.js';

// Jev through OpenRouter's Decisions API. Rick's standing rule is that
// decisions go through Jev, with an outage as the only permitted skip. Gwen's
// one real decision per message is how to handle it, so that is what is asked.
// The API is alpha: any failure, refusal or unexpected shape yields no route
// and the turn proceeds without one, saying so in the log.
//
// A route Jev is sure of is binding (0.18.0): the code refuses the tools the
// route rules out, refuses every tool ahead of the one the route makes the
// first step, and takes that step itself when the model does not. A route Jev
// is less sure of stays advice.

interface RouteDefinition {
  /** What Jev judges the message against. */
  criteria: string;
  /** What the front model is told when Jev picks the route. */
  hint: string;
  /** Tools the code refuses on a turn bound to the route. */
  refuses?: readonly string[] | 'all';
  /**
   * The tool that goes first on a turn bound to the route: every other tool is
   * refused until it has run, and the code runs it when the turn ends without it.
   */
  first?: string;
  /** How the front model is told what the code enforces. */
  rule: string;
}

/**
 * The ways Gwen can handle a message. Each route is defined once: what Jev
 * judges, what the model is told, and what the code enforces. Adding a route
 * means adding one entry here.
 */
export const ROUTES = {
  direct: {
    criteria:
      'Answer now in one reply: conversation, a question answerable from memory or general knowledge, a request to remember something, a fact one quick web lookup settles, or a task a few commands on her own Linux machine settle.',
    hint: 'answer directly in this reply.',
    refuses: ['start_research'],
    rule: 'start_research is refused on this turn.',
  },
  research: {
    criteria:
      'Needs background research: comparing options, surveying a topic, anything that needs several sources read and synthesised, or work the user explicitly asks to be researched or looked into in depth.',
    hint: 'background research. Call start_research with a self-contained question, then tell the user in one line that it is running.',
    first: 'start_research',
    rule: 'every other tool is refused until start_research has run, and the code starts the research itself if this turn ends without it.',
  },
  clarify: {
    criteria:
      "Too ambiguous to act on: the message could mean materially different things and guessing would waste the user's time.",
    hint: 'ambiguous. Ask one short clarifying question instead of guessing.',
    refuses: 'all',
    rule: 'every tool is refused on this turn.',
  },
} as const satisfies Record<string, RouteDefinition>;

export type Route = keyof typeof ROUTES;

/** Below this probability Jev's pick is treated as no pick. */
const MIN_CONFIDENCE = 0.6;

export interface Routing {
  /** The route to act on: Jev's pick when it was confident enough, else null. */
  route: Route | null;
  /** Whether the code enforces the route: Jev's confidence reached `bindConfidence`. */
  bound: boolean;
  /** Jev's pick whatever its confidence, kept for the turn log. */
  picked: Route | null;
  confidence: number;
  ms: number;
  error?: string;
}

const DecisionResponse = z.object({
  answers: z.object({
    route: z.object({
      type: z.literal('choice'),
      choice: z.enum(Object.keys(ROUTES) as [Route, ...Route[]]),
      probabilities: z.record(z.string(), z.number()).optional(),
      confidence: z.number().optional(),
    }),
  }),
});

export async function routeMessage(
  cfg: JevConfig,
  apiKey: string,
  message: string,
  recentConversation: string,
): Promise<Routing> {
  const started = Date.now();
  try {
    const { answers } = await requestJson({
      service: 'jev',
      url: `${OPENROUTER_API}/alpha/decisions`,
      bearer: apiKey,
      timeoutMs: cfg.timeoutMs,
      schema: DecisionResponse,
      body: {
        model: cfg.model,
        state: { message, recent_conversation: recentConversation },
        questions: {
          route: {
            type: 'choice',
            instructions: 'How should a personal concierge assistant handle `message`, given `recent_conversation`?',
            criteria: Object.fromEntries(Object.entries(ROUTES).map(([name, r]) => [name, r.criteria])),
          },
        },
      },
    });
    const { choice, probabilities, confidence: stated } = answers.route;
    const confidence = probabilities?.[choice] ?? stated ?? 0;
    const route = confidence >= MIN_CONFIDENCE ? choice : null;
    return { route, bound: route !== null && confidence >= cfg.bindConfidence, picked: choice, confidence, ms: Date.now() - started };
  } catch (e) {
    log.warn('jev unavailable', { error: errText(e) });
    return { route: null, bound: false, picked: null, confidence: 0, ms: Date.now() - started, error: errText(e) };
  }
}

/** The definition a turn is bound to, or null when the routing is advice or absent. */
function binding(routing: Routing): RouteDefinition | null {
  return routing.route && routing.bound ? ROUTES[routing.route] : null;
}

/**
 * Why `tool` may not run on this turn, as the front model is told, or null
 * when it may. `ran` is the tools that have run on the turn so far. Only a
 * bound route refuses anything.
 */
export function refusal(routing: Routing, tool: string, ran: ReadonlySet<string> = new Set()): string | null {
  const bound = binding(routing);
  if (!bound) return null;
  const aheadOfFirst = bound.first !== undefined && tool !== bound.first && !ran.has(bound.first);
  const ruledOut = bound.refuses === 'all' || bound.refuses?.includes(tool);
  if (!aheadOfFirst && !ruledOut) return null;
  return `Not run. Jev routed this message as ${routing.route} and the code enforces it: ${bound.rule} Handle the message as routed: ${bound.hint}`;
}

/** The tool that goes first on a turn bound to its route, or null. */
export function firstTool(routing: Routing): string | null {
  return binding(routing)?.first ?? null;
}

/** At or above this probability two next steps count as the same unsolved problem. */
export const SAME_PROBLEM = 0.6;

const ProgressResponse = z.object({
  answers: z.object({
    progress: z.object({
      type: z.literal('choice'),
      choice: z.enum(['same_problem', 'moved_on']),
      probabilities: z.record(z.string(), z.number()).optional(),
      confidence: z.number().optional(),
    }),
  }),
});

export interface Progress {
  /** Probability that the two steps are the same unsolved problem. 0 when Jev could not be asked. */
  same: number;
  ms: number;
  error?: string;
}

/**
 * Whether a task's next step is still the problem it was a full run ago.
 * `previous` and `next` are the first next steps of two handoff notes in a
 * row. On Gwen's own notes of 2026-11-30 a run stuck on one bug scored 0.70 to
 * 1.00 and a run moving through its work scored under 0.4. Any failure counts
 * as progress: an outage must not stop a healthy task.
 */
export async function sameProblem(cfg: JevConfig, apiKey: string, previous: string, next: string): Promise<Progress> {
  const started = Date.now();
  try {
    const { answers } = await requestJson({
      service: 'jev',
      url: `${OPENROUTER_API}/alpha/decisions`,
      bearer: apiKey,
      timeoutMs: cfg.timeoutMs,
      schema: ProgressResponse,
      body: {
        model: cfg.model,
        state: { previous_next_step: previous, new_next_step: next },
        questions: {
          progress: {
            type: 'choice',
            instructions:
              'An agent wrote `previous_next_step` as the first thing to do next, then worked a full session, then wrote `new_next_step` as the first thing to do next. Which describes the pair?',
            criteria: {
              same_problem:
                'Both steps are attempts at the same unsolved problem: the same bug, failure or blocker, possibly reworded or attacked from another angle. The earlier step was not completed.',
              moved_on:
                'The earlier step was completed or dropped, and the new step is different work: a later item in a sequence, a new part of the task, or an unrelated problem.',
            },
          },
        },
      },
    });
    const { choice, probabilities, confidence } = answers.progress;
    const same = probabilities?.same_problem ?? (choice === 'same_problem' ? (confidence ?? 1) : 1 - (confidence ?? 1));
    return { same, ms: Date.now() - started };
  } catch (e) {
    log.warn('jev unavailable', { error: errText(e) });
    return { same: 0, ms: Date.now() - started, error: errText(e) };
  }
}
