import { TICK_OUTCOME_MARKER } from '../../../shared/types';
import type { TickOutcomeRecord } from '../../../shared/types';
import { trustedAssociation, type WriterLookup } from './claim';
import type { GithubComment } from './github.client';

/**
 * tick-outcome.ts — the readable half of a published tick outcome (#835), modelled on `claim.ts` and pure for the same reason: every function here works
 * over values it is handed, so the rules are tested row by row against fixture comments.
 *
 * ## Why a tick outcome is published at all
 *
 * A tick remembers a failed unit in `~/.backlog-manager/tick/<project>/state.json` and skips the item while its bytes are unchanged. That file is one
 * machine's. On a tracker project two machines tick ONE queue — the issues — so a failure recorded on machine A was invisible to machine B, which ran the
 * same unchanged body again and failed the same way (2026-12-18: futin/audit-manager #172–#174, re-run hourly on a second machine). The fix is to put the
 * failure where the queue is: `tick.mjs record … failed` posts a comment through the existing `POST /api/items/comment` route, this file parses it, and
 * `mapIssue` puts the newest one on the row `tick.mjs decide` reads.
 *
 * The WRITING half lives in the tool (`renderTickOutcome`, `skills/backlog-tick/tools/tick-lib.mjs`), because the tool is the only writer and a skill's
 * `tools/` imports nothing from `server/` — `test/guards/tick-outcome-twin.test.ts` holds the two together.
 */

/** The fenced JSON block inside the body — the first one, as in `claim.ts`'s `FENCE`. */
const FENCE = /```json\s*\n([\s\S]*?)\n```/;

/** A sha256 hex digest as `contentHash` writes it: 64 lowercase hex characters. `PIN_SHAPE`'s rule for the same kind of value. */
const HASH_SHAPE = /^[0-9a-f]{64}$/;

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const isText = (v: unknown): v is string => typeof v === 'string' && v !== '';

/**
 * One comment → the tick outcome inside it, or `null` ("not a tick outcome", the answer an ordinary comment gets).
 *
 * TRUST comes first in importance, not in order: on a public repository anyone may comment, and a forged `failed` that parsed would take an item off the
 * queue on EVERY machine — a denial of service by comment. So the author has to pass `trustedAssociation`, the one trust rule `parseClaim` applies too
 * (`OWNER` or absent on their say-so, `MEMBER`/`COLLABORATOR` only once `writers` confirmed write access). The tick posts as the server's token, which is a
 * repo writer, so every genuine record passes.
 *
 * SHAPE next: a version this build knows, the two enums, a 64-hex `hash` when present, a non-empty `host` and `at`, a string `reason`. A record that fails is
 * dropped, never repaired — a half-read record could park an item on a hash nobody wrote.
 */
export function parseTickOutcome(comment: GithubComment, writers: WriterLookup): TickOutcomeRecord | null {
  const body = comment.body ?? '';
  if (!body.includes(TICK_OUTCOME_MARKER)) return null;
  const fenced = FENCE.exec(body);
  if (fenced === null) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(fenced[1]);
  } catch {
    return null;
  }
  if (!isObject(parsed) || parsed.v !== 1) return null;
  if (!trustedAssociation(comment.author_association, comment.user?.login, writers)) return null;
  if (parsed.outcome !== 'failed' && parsed.outcome !== 'forgotten') return null;
  if (parsed.kind !== 'execute' && parsed.kind !== 'groom') return null;
  if (parsed.hash !== undefined && !(typeof parsed.hash === 'string' && HASH_SHAPE.test(parsed.hash))) return null;
  if (typeof parsed.reason !== 'string' || !isText(parsed.host) || !isText(parsed.at)) return null;
  return {
    v: 1,
    outcome: parsed.outcome,
    kind: parsed.kind,
    ...(parsed.hash === undefined ? {} : { hash: parsed.hash as string }),
    reason: parsed.reason,
    host: parsed.host,
    at: parsed.at
  };
}

/** `…/issues/31` at the end of a comment's `issue_url` — `claim.ts`'s suffix rule, so `/issues/310` is never `#31`. */
const ISSUE_TAIL = /\/issues\/(\d+)$/;

/**
 * Every issue's NEWEST tick outcome, in one pass over a repo's comments — `claimsByIssue`'s shape, for the same arithmetic (`list` maps every issue on every
 * render). Newest is the HIGHEST comment id, GitHub's monotonic order: a `forgotten` posted after a `failed` clears it, and a later `failed` on new bytes
 * replaces an older one. Only parsed records compete, so an outsider's comment or a mangled one can never hide the record before it.
 */
export function tickOutcomesByIssue(comments: Iterable<GithubComment>, writers: WriterLookup): Map<number, TickOutcomeRecord> {
  const newest = new Map<number, { id: number; record: TickOutcomeRecord }>();
  for (const comment of comments) {
    if (typeof comment.issue_url !== 'string') continue;
    const tail = ISSUE_TAIL.exec(comment.issue_url);
    if (tail === null) continue;
    const record = parseTickOutcome(comment, writers);
    if (record === null) continue;
    const number = Number(tail[1]);
    const held = newest.get(number);
    if (held === undefined || comment.id > held.id) newest.set(number, { id: comment.id, record });
  }
  return new Map([...newest].map(([number, { record }]) => [number, record]));
}
