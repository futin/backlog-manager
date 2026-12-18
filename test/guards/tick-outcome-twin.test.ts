import { TICK_OUTCOME_MARKER, type TickOutcomeRecord } from '../../shared/types';
import type { GithubComment } from '../../server/src/tracker/github.client';
import { parseTickOutcome } from '../../server/src/tracker/tick-outcome';
import { runMjs } from '../helpers/mjs-twin';

/**
 * #835: a tracker tick outcome is WRITTEN by one side and READ by the other. `tick-lib.mjs`'s `renderTickOutcome` is the only renderer — `tick.mjs record …
 * failed` and `forget` post what it returns — and `parseTickOutcome` (`server/src/tracker/tick-outcome.ts`) is the only parser, which is what puts
 * `tickOutcome` on every machine's item row. A skill's `tools/` imports nothing from `server/` or `shared/`, so the marker is a hand copy and the comment shape
 * is an agreement between two files; this guard renders with the tool and parses with the server, so a drift in either half fails here rather than as a parse
 * that quietly answers `null` and lets every other machine run the failed item again — the very defect the record exists to stop.
 *
 * A red case means the two halves disagree — change BOTH, never only the side this suite reads.
 */
const NO_WRITERS = () => undefined;

const FAILED = { v: 1, outcome: 'failed', kind: 'execute', hash: 'a'.repeat(64), reason: 'tests red: 2 failing', host: 'ci@box', at: '2026-12-18T09:00:00.000Z' };
const FORGOTTEN = { v: 1, outcome: 'forgotten', kind: 'groom', reason: 'forgotten by hand', host: 'ci@box', at: '2026-12-18T10:00:00.000Z' };

/** A comment as the poller caches it: the rendered body, an author `trustedAssociation` accepts on its say-so. */
const comment = (body: string): GithubComment => ({
  id: 1,
  body,
  issue_url: 'https://api.github.com/repos/futin/x/issues/12',
  html_url: 'https://github.com/futin/x/issues/12#issuecomment-1',
  user: { login: 'futin' },
  created_at: FAILED.at,
  updated_at: FAILED.at,
  author_association: 'OWNER'
});

describe("tick-lib.mjs's rendered tick outcome is what the server's parseTickOutcome reads", () => {
  const tool = runMjs<{ marker: string; failed: string; forgotten: string }>(
    { tick: 'skills/backlog-tick/tools/tick-lib.mjs' },
    'return { marker: m.tick.TICK_OUTCOME_MARKER, failed: m.tick.renderTickOutcome(input.failed), forgotten: m.tick.renderTickOutcome(input.forgotten) };',
    { failed: FAILED, forgotten: FORGOTTEN }
  );

  it('the marker is one string on both sides', () => {
    expect(tool.marker).toBe(TICK_OUTCOME_MARKER);
  });

  it('a rendered failure parses back to the same fields', () => {
    expect(parseTickOutcome(comment(tool.failed), NO_WRITERS)).toEqual<TickOutcomeRecord>(FAILED as TickOutcomeRecord);
  });

  it('a rendered forgotten record parses back with no hash key', () => {
    const parsed = parseTickOutcome(comment(tool.forgotten), NO_WRITERS);
    expect(parsed).toEqual<TickOutcomeRecord>(FORGOTTEN as TickOutcomeRecord);
    expect(parsed && 'hash' in parsed).toBe(false);
  });
});
