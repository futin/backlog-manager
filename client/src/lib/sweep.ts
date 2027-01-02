import type { GithubSweepRequest, SweepRefusal } from '../../../shared/types';
import { errorOf, postJson } from './http';
import { formatZonedClock } from './time-zone';

/**
 * The popover head's `Sync now` and a GitHub row's sync icon: one POST to the server's sweep route, folded into the three answers a button can act on.
 *
 * GitHub: `/api/github/sweep`, `{ repo }` when one repo is asked for. GitLab: `/api/gitlab/sweep`, site-wide and bodiless like Jira's. Jira: `/api/jira/sweep`, site-wide and bodiless — a Jira ROW does not come through here,
 * it keeps `/api/jira/boards/sweep`'s own callback in `JiraChip`. Both routes answer a 200 with the fresh status payload, but the caller re-reads the shell's
 * context instead of trusting it: the context's own fetch is what every other reader shares, so there is one place a cache is replaced.
 */
export type SweepService = 'github' | 'jira' | 'gitlab';

export type SweepOutcome = { ok: true } | { ok: false; status: number; message: string; retryAt: string | null };

const URLS: Record<SweepService, string> = { github: '/api/github/sweep', jira: '/api/jira/sweep', gitlab: '/api/gitlab/sweep' };
export const SERVICE_NAME: Record<SweepService, string> = { github: 'GitHub', jira: 'Jira', gitlab: 'GitLab' };

export async function postSweep(service: SweepService, target?: string): Promise<SweepOutcome> {
  try {
    const answer = await postJson(URLS[service], service === 'github' && target !== undefined ? ({ repo: target } satisfies GithubSweepRequest) : undefined);
    if (answer.ok) return { ok: true };
    // Every refusal a sweep route answers is `{ error }` — the 409 and the 429 are `SweepRefusal`s, the 400/404 the routes' own — so `errorOf` reads them all.
    const body = answer.body as Partial<Record<keyof SweepRefusal, unknown>> | null;
    const retryAt = typeof body?.retryAt === 'string' ? body.retryAt : null;
    return { ok: false, status: answer.status, message: errorOf(body, `sweep failed (${answer.status})`), retryAt };
  } catch {
    return { ok: false, status: 0, message: 'API unreachable', retryAt: null };
  }
}

/**
 * When a notice made of these refusals stops being true: the LATEST `retryAt`, and only while every one of them is a 429 that names a time. One 502 beside a
 * 429 makes the line hold a failure no clock ends, so it stays until the next ask; likewise a 429 with no readable time. `null` is "does not expire".
 */
export function refusalUntil(refusals: readonly Extract<SweepOutcome, { ok: false }>[]): string | null {
  let latest: { at: number; iso: string } | null = null;
  for (const { status, retryAt } of refusals) {
    const at = status === 429 && retryAt !== null ? Date.parse(retryAt) : NaN;
    if (retryAt === null || Number.isNaN(at)) return null;
    if (latest === null || at > latest.at) latest = { at, iso: retryAt };
  }
  return latest?.iso ?? null;
}

/** The sentence a refused sweep prints: a 429 names the clock it may be retried at, in the board's zone; anything else is the server's own words. */
export function refusalText(service: SweepService, outcome: Extract<SweepOutcome, { ok: false }>, zone: string): string {
  if (outcome.status === 429 && outcome.retryAt !== null) {
    const at = Date.parse(outcome.retryAt);
    if (!Number.isNaN(at)) return `${SERVICE_NAME[service]} asked to wait until ${formatZonedClock(at, zone)}`;
  }
  return outcome.message;
}

/**
 * The refusals of several services as one line (#1142). `refusalText` is a chip's, which is one service and need not say which; here each sentence is led by
 * its service, and equal sentences are said once under all their names, in the order they came: `GitHub, Jira, GitLab: API unreachable`. A sentence that
 * already starts with its service's name, like the 429's with a clock, gets no second one.
 */
export function refusalsLine(refused: readonly { service: SweepService; outcome: Extract<SweepOutcome, { ok: false }> }[], zone: string): string {
  const named = new Map<string, string[]>();
  for (const { service, outcome } of refused) {
    const text = refusalText(service, outcome, zone);
    const names = named.get(text) ?? [];
    named.set(text, text.startsWith(`${SERVICE_NAME[service]} `) ? names : [...names, SERVICE_NAME[service]]);
  }
  return [...named].map(([text, names]) => (names.length === 0 ? text : `${names.join(', ')}: ${text}`)).join(' · ');
}
