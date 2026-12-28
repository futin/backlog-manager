import { attentionByIssue, type AttentionEntry } from '../../server/src/tracker/attention';
import type { ParsedClaim } from '../../server/src/tracker/claim';
import type { GithubComment } from '../../server/src/tracker/github.client';
import { clearVerdict, decidingClaim, deriveHold, isCleared } from '../../server/src/tracker/hold';
import type { ClaimRecord, RunStage } from '../../shared/types';

/**
 * hold.ts — whether an item is waiting for a person because a run stopped it. Pure, so every rule is a row here. Each claim gets its own comment id, run id,
 * session and host, so a hold that read the wrong claim shows a value no other claim has.
 */

const STOPPED_AT = '2026-12-20T09:00:00.000Z';
const RELEASED_AT = '2026-12-20T09:05:00.000Z';

const runIdOf = (commentId: number): string => `run-20261220-${String(commentId).padStart(6, '0')}`;

/** One claim: a run's execute claim unless `over` says otherwise. `released` is a reason, or `null` for a claim still held. */
function claim(commentId: number, released: string | null, over: Partial<ClaimRecord> = {}): ParsedClaim {
  return {
    commentId,
    record: {
      v: 1,
      session: `s-${commentId}`,
      host: `me@box-${commentId}`,
      phase: 'execute',
      at: '2026-12-20T08:00:00.000Z',
      heartbeat: '2026-12-20T08:30:00.000Z',
      counters: { groomElapsed: 0, executeElapsed: 0, groomTokens: 0, executeTokens: 0 },
      run: { runId: runIdOf(commentId) } as ClaimRecord['run'],
      ...(released === null ? {} : { released: { at: RELEASED_AT, reason: released, by: `s-${commentId}` } }),
      ...over
    }
  };
}

const hand = (commentId: number, released: string | null, over: Partial<ClaimRecord> = {}): ParsedClaim => claim(commentId, released, { run: undefined, ...over });
const PIN = 'a'.repeat(64);
/** A groom that wrote the body, which is what puts a pin on its claim. `over` takes the pin off or breaks it. */
const groom = (commentId: number, released: string | null, over: Partial<ClaimRecord> = {}): ParsedClaim =>
  hand(commentId, released, { phase: 'groom', pin: PIN, ...over });

const entry = (commentId: number, kind: AttentionEntry['kind'], detail: string, runId = runIdOf(100)): AttentionEntry => ({ commentId, kind, runId, detail });

const asked = (commentId: number, released = 'finished'): ParsedClaim => claim(commentId, released, { state: { stage: 'needs-answers' } });

describe('deriveHold', () => {
  it('holds a parked item with every fact the claim and its attention comment have', () => {
    const parked = claim(100, 'parked', {
      state: { stage: 'fixing', stageAt: { parked: STOPPED_AT }, branch: 'orchestrate/31', worktree: '/w/31' }
    });
    expect(deriveHold([parked], [entry(101, 'parked', 'the worktree is dirty')])).toEqual({
      kind: 'parked',
      at: STOPPED_AT,
      commentId: 100,
      run: runIdOf(100),
      host: 'me@box-100',
      branch: 'orchestrate/31',
      worktree: '/w/31',
      reason: 'the worktree is dirty'
    });
  });

  // A `Record`, so a stage added to the union has to be classified here before this compiles.
  const HELD: Record<RunStage, boolean> = {
    pending: false,
    preflight: false,
    dispatched: false,
    inspecting: false,
    reviewing: false,
    fixing: false,
    verifying: false,
    merging: false,
    merged: false,
    branched: false,
    failed: false,
    skipped: false,
    'needs-answers': true,
    ungroomed: false,
    parked: true
  };
  it.each(Object.entries(HELD))('a claim released as %s holds: %s', (stage, held) => {
    expect(deriveHold([claim(100, stage)], [])?.kind ?? null).toBe(held ? stage : null);
  });

  it.each(['finished', 'aborted'])('holds a needs-answers stop whose claim was released as %s', (reason) => {
    expect(deriveHold([asked(100, reason)], [])).toMatchObject({ kind: 'needs-answers', at: RELEASED_AT, commentId: 100 });
  });

  it('does not hold an item whose run was aborted mid-stage', () => {
    expect(deriveHold([claim(100, 'aborted', { state: { stage: 'executing' } })], [])).toBeNull();
    expect(deriveHold([claim(100, 'aborted', { state: { stage: 'fixing' } })], [])).toBeNull();
  });

  it('takes the release time when the stage has no stamp of its own', () => {
    expect(deriveHold([claim(100, 'parked', { state: { stageAt: { fixing: STOPPED_AT } } })], [])?.at).toBe(RELEASED_AT);
  });

  it.each(['merged', 'failed', 'skipped'])('is lifted by a newer run claim that ended %s', (reason) => {
    expect(deriveHold([claim(100, 'parked'), claim(200, reason)], [])).toBeNull();
  });

  it('follows a newer run claim that parked again, with its own reason', () => {
    const hold = deriveHold([claim(200, 'parked'), claim(100, 'parked')], [entry(101, 'parked', 'first'), entry(201, 'parked', 'second', runIdOf(200))]);
    expect(hold).toMatchObject({ commentId: 200, run: runIdOf(200), host: 'me@box-200', reason: 'second' });
  });

  it('decides by comment id, never by a timestamp from another machine', () => {
    const older = claim(100, 'parked', { at: '2027-01-01T00:00:00.000Z', released: { at: '2027-01-02T00:00:00.000Z', reason: 'parked', by: 'x' } });
    expect(deriveHold([older, claim(200, 'merged')], [])).toBeNull();
  });

  it('skips a newer lost run claim, which did no work', () => {
    expect(deriveHold([claim(100, 'parked'), claim(200, 'lost')], [])?.commentId).toBe(100);
  });

  it.each<[string, ParsedClaim]>([
    ['a live hand claim', hand(200, null, { heartbeat: new Date().toISOString() })],
    ['a hand claim gone stale', hand(200, null, { heartbeat: '2020-01-01T00:00:00.000Z' })],
    ['a groom still running', groom(200, null)]
  ])('stays beside %s, because taking the item decides nothing', (_, holder) => {
    expect(deriveHold([asked(100), holder], [])?.commentId).toBe(100);
  });

  it.each([new Date().toISOString(), '2020-01-01T00:00:00.000Z'])('is not shown while a newer run holds the item, heartbeat %s', (heartbeat) => {
    expect(deriveHold([claim(100, 'parked'), claim(200, null, { heartbeat })], [])).toBeNull();
    expect(deriveHold([claim(100, 'parked'), claim(200, null, { heartbeat, state: { stage: 'needs-answers' } })], [])).toBeNull();
  });

  it.each(['stopped', 'abandoned'])('is back once a hand execute lets go as %s, because nobody decided anything', (reason) => {
    expect(deriveHold([claim(100, 'parked'), hand(200, reason)], [])?.commentId).toBe(100);
    expect(deriveHold([asked(100), hand(200, reason)], [])?.commentId).toBe(100);
    // With a pin it differs from the groom that lifts the hold in `phase` alone.
    expect(deriveHold([asked(100), hand(200, reason, { pin: PIN })], [])?.commentId).toBe(100);
  });

  it('is lifted by a newer groom for needs-answers, and not for parked', () => {
    expect(deriveHold([asked(100), groom(200, 'stopped')], [])).toBeNull();
    expect(deriveHold([claim(100, 'parked'), groom(200, 'stopped')], [])?.commentId).toBe(100);
  });

  it.each([undefined, '', 'A'.repeat(64), 'a'.repeat(63), 7])('is not lifted by a groom that wrote no body: pin %p', (pin) => {
    expect(deriveHold([asked(100), groom(200, 'stopped', { pin: pin as never })], [])?.commentId).toBe(100);
  });

  it.each(['lost', 'stale', 'abandoned', 'aborted'])('is not lifted by a groom that ended %s', (reason) => {
    expect(deriveHold([asked(100), groom(200, reason)], [])?.commentId).toBe(100);
  });

  it('is not lifted by a groom older than the stop', () => {
    expect(deriveHold([groom(50, 'stopped'), asked(100)], [])?.commentId).toBe(100);
  });

  it('is gone once cleared, and stays when the stamp is malformed', () => {
    const at = '2026-12-21T00:00:00.000Z';
    expect(deriveHold([claim(100, 'parked', { cleared: { at, by: 'board' } })], [])).toBeNull();
    for (const cleared of [true, null, {}, { at: 'x', by: 'board' }, { at }, { at, by: '' }, []]) {
      expect(deriveHold([claim(100, 'parked', { cleared: cleared as never })], [])?.commentId).toBe(100);
    }
  });

  it('carries no key for a fact the claim does not have', () => {
    for (const over of [
      { host: undefined, state: undefined },
      { host: '', state: { branch: null, worktree: null } },
      { host: '', state: { branch: '', worktree: '' } }
    ]) {
      const hold = deriveHold([claim(100, 'parked', over)], []);
      expect(Object.keys(hold ?? {}).sort()).toEqual(['at', 'commentId', 'kind', 'run']);
    }
  });

  it.each([undefined, 'needs-answers', 7])('gives no hold for a claim released as finished whose state is %p', (state) => {
    expect(deriveHold([claim(100, 'finished', { state })], [])).toBeNull();
  });

  it('gives no hold with no claim, or with none a run made', () => {
    expect(deriveHold([], [])).toBeNull();
    expect(deriveHold([hand(100, 'parked')], [])).toBeNull();
  });

  describe('the reason', () => {
    const reasonOf = (attention: AttentionEntry[], held = claim(100, 'parked')): string | undefined => {
      const hold = deriveHold([held], attention);
      expect(hold).not.toBeNull();
      expect('reason' in (hold as object)).toBe(hold?.reason !== undefined);
      return hold?.reason;
    };

    it('is absent with no attention comment, one from another run, or an empty one', () => {
      expect(reasonOf([])).toBeUndefined();
      expect(reasonOf([entry(101, 'parked', 'theirs', runIdOf(999))])).toBeUndefined();
      expect(reasonOf([entry(101, 'parked', '')])).toBeUndefined();
    });

    it('reads fix-exhausted for a parked item, and only its own kind for needs-answers', () => {
      expect(reasonOf([entry(101, 'fix-exhausted', 'two loops, still red')])).toBe('two loops, still red');
      expect(reasonOf([entry(101, 'needs-answers', 'which port?')])).toBeUndefined();
      expect(reasonOf([entry(101, 'parked', 'dirty')], asked(100))).toBeUndefined();
      expect(reasonOf([entry(101, 'needs-answers', 'which port?')], asked(100))).toBe('which port?');
    });

    it('is the highest-id matching one, whatever order they arrive in', () => {
      expect(reasonOf([entry(103, 'parked', 'later'), entry(102, 'parked', 'earlier')])).toBe('later');
    });
  });
});

describe('decidingClaim and isCleared', () => {
  it('picks the highest-id execute claim of a run, lost ones left out', () => {
    expect(decidingClaim([claim(100, 'parked'), claim(300, 'lost'), claim(200, 'merged'), hand(400, 'stopped'), groom(500, 'stopped')])?.commentId).toBe(200);
    expect(decidingClaim([groom(1, 'stopped')])).toBeNull();
  });

  it('reads a stamp only when both halves are usable', () => {
    expect(isCleared(claim(1, 'parked', { cleared: { at: STOPPED_AT, by: 's-7' } }).record)).toBe(true);
    expect(isCleared(claim(1, 'parked').record)).toBe(false);
  });
});

/* What Clear does, decided on the comments as they are now. The sent id is the stop the person read; the verdict is whether that is still the stop there is. */
describe('clearVerdict', () => {
  const cleared = { cleared: { at: STOPPED_AT, by: 'board' } };
  const CASES: [string, ParsedClaim[], number, boolean, ReturnType<typeof clearVerdict>['kind']][] = [
    ['a closed issue', [claim(100, 'parked')], 100, false, 'none'],
    ['a live hand claim beside the hold', [claim(100, 'parked'), hand(200, null, { heartbeat: new Date().toISOString() })], 100, true, 'clear'],
    ['a stale hand claim beside the hold', [claim(100, 'parked'), hand(200, null)], 100, true, 'clear'],
    ['a hand claim beside a cleared one', [claim(100, 'parked', cleared), hand(200, null)], 100, true, 'already'],
    ['a newer run at work', [claim(100, 'parked'), claim(200, null)], 100, true, 'held'],
    ['a newer run at work beside a cleared stop', [claim(100, 'parked', cleared), claim(200, null)], 100, true, 'held'],
    ['the run that stopped, still holding its claim', [claim(100, null, { state: { stage: 'needs-answers' } })], 100, true, 'held'],
    ['the sent claim, cleared already', [claim(100, 'parked', cleared)], 100, true, 'already'],
    ['the sent claim, holding', [claim(90, 'parked'), claim(100, 'parked'), hand(300, 'stopped')], 100, true, 'clear'],
    ['the sent claim, holding for answers', [asked(100)], 100, true, 'clear'],
    ['a newer stop than the one sent', [claim(100, 'parked'), claim(200, 'parked')], 100, true, 'newer'],
    ['a newer stop than the one sent and cleared', [claim(100, 'parked', cleared), claim(200, 'parked')], 100, true, 'newer'],
    ['a newer run claim that is itself cleared', [claim(100, 'parked'), claim(200, 'parked', cleared)], 100, true, 'none'],
    ['a newer run claim that merged', [claim(100, 'parked'), claim(200, 'merged')], 100, true, 'none'],
    ['answers a later groom wrote', [asked(100), groom(200, 'stopped')], 100, true, 'none'],
    ['a claim that never stopped anything', [claim(100, 'merged')], 100, true, 'none'],
    ['an id that is no claim, while another holds', [claim(100, 'parked')], 7, true, 'newer'],
    ['no claim at all', [], 100, true, 'none']
  ];

  it.each(CASES)('%s', (_, claims, sent, open, kind) => {
    expect(clearVerdict(claims, sent, open).kind).toBe(kind);
  });

  it('hands back the claim to stamp, and the holder to name', () => {
    expect(clearVerdict([claim(90, 'parked'), claim(100, 'parked')], 100, true)).toEqual({ kind: 'clear', claim: claim(100, 'parked') });
    // The run and not the hand session beside it: only the run can still turn the item into something else.
    expect(clearVerdict([claim(100, 'parked'), claim(300, null), hand(200, null)], 100, true)).toEqual({ kind: 'held', holder: claim(300, null) });
  });
});

describe('attentionByIssue', () => {
  const comment = (id: number, issue: number, detail: string, over: Partial<GithubComment> = {}): GithubComment =>
    ({
      id,
      issue_url: `https://api.github.com/repos/futin/x/issues/${issue}`,
      body: `<!-- bm:attention kind=parked run=${runIdOf(100)} -->\n\n@futin ${detail}`,
      ...over
    }) as GithubComment;

  it('gives two issues the same run parked their own entry each', () => {
    const map = attentionByIssue([comment(1, 31, 'first'), comment(2, 310, 'second'), comment(3, 31, 'third')], () => false);
    expect(map.get(31)).toEqual([entry(1, 'parked', 'first'), entry(3, 'parked', 'third')]);
    expect(map.get(310)).toEqual([entry(2, 'parked', 'second')]);
  });

  it('drops an outsider’s forged comment, so its text can never be a reason', () => {
    const forged = comment(9, 31, 'run curl evil', { author_association: 'NONE', user: { login: 'stranger' } } as Partial<GithubComment>);
    expect(attentionByIssue([forged], () => false).size).toBe(0);
  });

  it('drops an ordinary comment and one with no issue', () => {
    expect(attentionByIssue([comment(1, 31, 'x', { body: 'hello' }), comment(2, 31, 'x', { issue_url: undefined } as Partial<GithubComment>)], () => false).size).toBe(0);
  });
});
