import type { RunAttention } from '../../../shared/types';
import type { GithubComment } from './github.client';
import { readMarked } from './marker.util';
import type { WriterLookup } from './trust.util';

/**
 * The start of `ATTENTION_LINE`, as a plain string: what the tracker poller keeps a cached comment's body for (`keepsBody`, #712), so an attention entry's
 * text survives the cache dropping every other conversation comment's. A test pins `ATTENTION_LINE` to begin with it.
 */
export const ATTENTION_PREFIX = '<!-- bm:attention';

/**
 * The attention marker, line 1 of an attention comment:
 * `<!-- bm:attention kind=<kind> run=<runId> -->`.
 *
 * Written by `orchestrate.mjs attention` (its `ATTENTION_MARKER`), which cannot
 * import this file — a plugin skill's `tools/` stands alone — so the two agree
 * through a SOURCE-READING guard (`test/runs/remote-runs.test.ts`, G-1), the way
 * `labels.ts` and `connect`'s issue forms do, and never through an import.
 *
 * Strict on purpose: the kinds are `RunAttention['kind']`'s three and nothing
 * else, and the run id is `init`'s `run-YYYYMMDD-HHMMSS` shape. A comment that
 * merely mentions the marker, or carries a kind this build does not know, is an
 * ordinary comment — the same "not a claim" posture `parseClaim` takes.
 */
export const ATTENTION_LINE = /^<!-- bm:attention kind=(needs-answers|parked|fix-exhausted) run=(run-\d{8}-\d{6}) -->$/;

export interface ParsedAttention {
  kind: RunAttention['kind'];
  runId: string;
  detail: string;
}

/**
 * One comment → the attention entry in it, or `null`.
 *
 * The marker must be LINE 1 — a quote of it further down a conversation
 * comment is not an attention entry. That check and the author's are both
 * `readMarked`'s, shared with the two JSON records (#914). The detail is
 * everything after it with the leading `@login ` mention removed: the mention exists to make a phone
 * buzz, and the Runs page already knows who it is talking to.
 *
 * Its author must pass `trustedAssociation`, the rule `parseClaim` applies (#266) — over the author's login and `writers` since #595, so a read-only org member
 * is as outside as a stranger: `attention` posts through a token of ours, so a marker in an outsider's
 * comment is an imitation — on a public tracker repo anyone can comment, and without this one forged line would hang a "needs answers" banner with text of
 * the outsider's choosing on a real remote run.
 */
export function parseAttention(comment: Pick<GithubComment, 'body' | 'author_association' | 'user'>, writers: WriterLookup): ParsedAttention | null {
  const marked = readMarked(comment, writers, ATTENTION_LINE);
  if (marked === null) return null;
  const { match, rest } = marked;
  const detail = rest.trim().replace(/^@[A-Za-z0-9-]+\s*/, '');
  return { kind: match[1] as RunAttention['kind'], runId: match[2], detail };
}
