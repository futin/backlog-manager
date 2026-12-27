import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { JIRA_LIVE_TTL_MS, JiraLiveService } from '../../server/src/jira/live.service';
import type { JiraPollerService, JiraResult } from '../../server/src/jira/poller.service';
import { fakeLinksStore } from '../helpers/jira-links-fake';
import type { FakeLinksStore } from '../helpers/jira-links-fake';
import { RUN_META } from '../helpers/jira';
import { fakeJiraConfig, type FakeJiraConfig } from '../helpers/jira-config';
import { dashboardSessionRows, dashboardSessions } from '../../server/src/agents/dashboard-sessions.util';
import { readAgentsConfig } from '../../server/src/agents/config.util';
import { mainCheckoutOf, sessionFolders } from '../../server/src/jira/worktree-main.util';
import type { JiraIssue } from '../../shared/types';
import {
  JIRA_DETECT_RETRY_MS,
  JIRA_LIVE_GRACE_MS,
  JIRA_QUIET_MS,
  JIRA_RECONCILE_FAST_MS,
  JIRA_RECONCILE_MS,
  JiraLiveReconciler
} from '../../server/src/agents/jira-live.service';

/**
 * Jira phase 5, Task 6, reworked by Jira sessions Task 2 — the link reconciler (spec §5 Detach, Arming and rate; §6): every 60 s (15 s while a Jira page is
 * open), while a link is live or Setup maps a repo, one `GET /api/sessions?limit=50&lookback=168` and a verdict per live entry. A session that is not
 * `working`/`question` is Quiet, and ends only once its `quietSince` AND its `startedAt` are both 120 s old; an ended one whose row is active again re-attaches
 * (C5). Cases drive `tick()` directly, so the verdicts need no timer; the ones about the TIMER use jest's fake clock and count the fetches the chain makes. The
 * link store reads `Date.now()`, so `setSystemTime` moves ages.
 */

const T0 = Date.UTC(2026, 9, 19, 9, 0, 0);
const REPO = '/work/repo';
const KEYS = ['BM_AGENTS', 'BM_AGENTS_URL', 'BM_AGENTS_TOKEN'] as const;

let saved: Record<string, string | undefined>;
let live: JiraLiveService;
let store: FakeLinksStore;
let reconciler: JiraLiveReconciler;
let cfg: FakeJiraConfig;
let reads: string[];
let issueAnswers: Map<string, JiraResult<JiraIssue>>;
let poller: Pick<JiraPollerService, 'issueSummary'>;
let urls: string[];
let sessions: { status: number; body: unknown } | 'reject';
const realFetch = global.fetch;

beforeAll(() => {
  saved = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));
});

afterAll(() => {
  for (const k of KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
});

beforeEach(() => {
  jest.useFakeTimers();
  jest.setSystemTime(T0);
  process.env.BM_AGENTS = 'on';
  process.env.BM_AGENTS_URL = 'http://dash.test:4173';
  process.env.BM_AGENTS_TOKEN = 's3cret';
  store = fakeLinksStore();
  live = store.make();
  cfg = fakeJiraConfig();
  freshPoller();
  reconciler = new JiraLiveReconciler(live, poller as JiraPollerService, cfg.repo);
  urls = [];
  sessions = { status: 200, body: { sessions: [] } };
  global.fetch = jest.fn((input: RequestInfo | URL) => {
    urls.push(String(input));
    const answer = sessions;
    if (answer === 'reject') return Promise.reject(new TypeError('fetch failed'));
    return Promise.resolve({ ok: answer.status < 400, status: answer.status, json: () => Promise.resolve(answer.body) } as Response);
  }) as jest.Mock;
});

afterEach(() => {
  reconciler.onApplicationShutdown();
  jest.useRealTimers();
  global.fetch = realFetch;
});

/** A confirmed entry that is `ageMs` old now: reserved in the past, with the clock then moved to the present. */
function seed(key: string, sessionId: string, ageMs: number): void {
  const now = Date.now();
  jest.setSystemTime(now - ageMs);
  expect(live.reserve(key, REPO)).toBe(true);
  live.confirm(key, sessionId, RUN_META);
  jest.setSystemTime(now);
}

const list = (...entries: { id: string; status?: string; stopState?: string }[]) => {
  sessions = { status: 200, body: { sessions: entries } };
};
const OLD = JIRA_LIVE_GRACE_MS + 1;
const iso = (ms: number) => new Date(ms).toISOString();
const at = (ms: number) => jest.setSystemTime(ms);
/** The one link on `key`/`sessionId`, as the store holds it now. */
const entryOf = (key: string, sessionId: string) => live.links().find((l) => l.key === key && l.sessionId === sessionId);
/** A `branch` link as `addLink` takes it, started `ageMs` ago. */
const branchLink = (key: string, sessionId: string, ageMs: number) => ({
  key,
  sessionId,
  how: 'branch' as const,
  action: null,
  name: `session ${sessionId}`,
  repo: REPO,
  branch: `${key}-work`,
  surface: null,
  model: null,
  effort: null,
  snapshot: { summary: 'A ticket', type: 'Task', parentKey: null },
  startedAt: iso(Date.now() - ageMs)
});
/** A poller double: `issueSummary` answers from `issueAnswers`, else an ok issue for the key, and records each read in `reads`. */
function freshPoller(): void {
  reads = [];
  issueAnswers = new Map();
  poller = {
    issueSummary: jest.fn((key: string) => {
      reads.push(key);
      return Promise.resolve(issueAnswers.get(key) ?? { ok: true as const, value: issueFor(key) });
    })
  };
}
function issueFor(key: string): JiraIssue {
  return {
    key,
    id: '1',
    url: `https://acme.atlassian.net/browse/${key}`,
    summary: `Summary of ${key}`,
    project: { key: key.split('-')[0], name: 'P' },
    type: { name: 'Bug', level: 0, subtask: false },
    status: { name: 'In Progress', category: 'indeterminate' },
    priority: null,
    assignee: null,
    reporter: null,
    parent: { key: 'PAY-1', summary: 'Epic', type: null, status: null },
    subtasks: 0,
    labels: [],
    sprint: null,
    created: iso(T0),
    updated: iso(T0),
    resolved: null
  };
}
const failure = (status: number): JiraResult<JiraIssue> => ({ ok: false, response: { status, data: null, message: null, retryAfter: null } });

/** Maps `PAY` to one repo in the settings double, so Setup "maps a repo", and lets the reconciler see it (its map is a cache the settings read refreshes). */
async function mapRepo(): Promise<void> {
  cfg.set({ repos: { PAY: [REPO] } });
  await reconciler.refreshMapped();
}

describe('tick — which entries stay', () => {
  /* Rewritten from "drops an entry whose session is idle": an idle row no longer ends the entry on the spot. It starts the Quiet clock (spec §5 Detach), and the
     entry ends only once that clock is 120 s old. */
  it('an idle row starts the quiet clock and the entry stays live — no immediate drop', async () => {
    seed('PAY-1', 'sess-1', OLD);
    list({ id: 'sess-1', status: 'idle' });
    await reconciler.tick();
    expect(live.get('PAY-1')?.sessionId).toBe('sess-1');
    expect(entryOf('PAY-1', 'sess-1')?.quietSince).toBe(iso(T0));
  });

  /* Rewritten from "drops an entry whose session is missing from the list": absence from a list SHORTER than the cap is quiet with reason `gone`, on the same
     two clocks, so the end comes 120 s after the first tick that missed it. */
  it('absent from a short list ends gone, once the quiet clock is 120 s old', async () => {
    seed('PAY-1', 'sess-1', OLD);
    list({ id: 'someone-else', status: 'working' });
    await reconciler.tick();
    expect(entryOf('PAY-1', 'sess-1')).toMatchObject({ endedAt: null, quietSince: iso(T0) });
    at(T0 + JIRA_QUIET_MS - 1);
    await reconciler.tick();
    expect(entryOf('PAY-1', 'sess-1')?.endedAt).toBeNull();
    at(T0 + JIRA_QUIET_MS);
    await reconciler.tick();
    expect(entryOf('PAY-1', 'sess-1')).toMatchObject({ endReason: 'gone', endedAt: iso(T0 + JIRA_QUIET_MS) });
    expect(live.get('PAY-1')).toBeNull();
  });

  /* The list's cap is why absence proves nothing: a full answer may simply not have reached this session. It stays live and the 8-hour backstop ends it. */
  it('absent from a full list of 50 stays live — nothing marks it quiet either', async () => {
    seed('PAY-1', 'sess-1', OLD);
    sessions = { status: 200, body: { sessions: Array.from({ length: 50 }, (_, i) => ({ id: `other-${i}`, status: 'working' })) } };
    await reconciler.tick();
    at(T0 + 10 * JIRA_QUIET_MS);
    await reconciler.tick();
    expect(entryOf('PAY-1', 'sess-1')).toMatchObject({ endedAt: null, quietSince: null });
  });

  /* Rewritten from "drops an entry whose session has no status string": only working and question are active, so a row with none is Quiet like any other. */
  it('a row with no status string is not active: it goes quiet, never dropped on the spot', async () => {
    seed('PAY-1', 'sess-1', OLD);
    list({ id: 'sess-1' });
    await reconciler.tick();
    expect(entryOf('PAY-1', 'sess-1')).toMatchObject({ endedAt: null, quietSince: iso(T0) });
    at(T0 + JIRA_QUIET_MS);
    await reconciler.tick();
    expect(entryOf('PAY-1', 'sess-1')).toMatchObject({ endReason: 'idle' });
  });

  it.each(['working', 'question'])('keeps an entry whose session is %s', async (status) => {
    seed('PAY-1', 'sess-1', OLD);
    list({ id: 'sess-1', status });
    await reconciler.tick();
    expect(live.get('PAY-1')?.sessionId).toBe('sess-1');
  });

  /* Rewritten from the version that asserted one tick drops the idle and the absent entry: each is judged on its own session, but each now needs its quiet clock. */
  it('judges each entry on its own session', async () => {
    seed('PAY-1', 'sess-1', OLD);
    seed('PAY-2', 'sess-2', OLD);
    seed('PAY-3', 'sess-3', OLD);
    list({ id: 'sess-1', status: 'working' }, { id: 'sess-2', status: 'idle' });
    await reconciler.tick();
    expect(Object.keys(live.snapshot())).toEqual(['PAY-1', 'PAY-2', 'PAY-3']);
    expect(entryOf('PAY-1', 'sess-1')?.quietSince).toBeNull();
    expect(entryOf('PAY-2', 'sess-2')?.quietSince).toBe(iso(T0));
    expect(entryOf('PAY-3', 'sess-3')?.quietSince).toBe(iso(T0));
    at(T0 + JIRA_QUIET_MS);
    await reconciler.tick();
    expect(Object.keys(live.snapshot())).toEqual(['PAY-1']);
    expect(entryOf('PAY-2', 'sess-2')?.endReason).toBe('idle');
    expect(entryOf('PAY-3', 'sess-3')?.endReason).toBe('gone');
  });

  /* Rewritten from the exact-URL assertion: the read now carries the caps (the dashboard's own SCAN_CAPS maxima), still one per tick whatever the entry count. */
  it('asks the dashboard once per tick, with its token and the caps, however many entries there are', async () => {
    seed('PAY-1', 'sess-1', OLD);
    seed('PAY-2', 'sess-2', OLD);
    await reconciler.tick();
    expect(urls).toEqual(['http://dash.test:4173/api/sessions?limit=50&lookback=168']);
    expect((global.fetch as jest.Mock).mock.calls[0][1].headers).toEqual({ authorization: 'Bearer s3cret' });
  });
});

describe('tick — the quiet clock', () => {
  it.each(['incomplete', 'idle'])('%s for 120 s after a turn ends with idle: live at +119 s, ended at +120 s', async (status) => {
    seed('PAY-1', 'sess-1', 10 * 60_000);
    list({ id: 'sess-1', status });
    await reconciler.tick();
    expect(entryOf('PAY-1', 'sess-1')).toMatchObject({ endedAt: null, quietSince: iso(T0) });
    at(T0 + 119_000);
    await reconciler.tick();
    expect(entryOf('PAY-1', 'sess-1')).toMatchObject({ endedAt: null, quietSince: iso(T0) }); // a later quiet tick does not restart the clock
    at(T0 + 120_000);
    await reconciler.tick();
    expect(entryOf('PAY-1', 'sess-1')).toMatchObject({ endReason: 'idle', endedAt: iso(T0 + 120_000), quietSince: null });
  });

  it('working inside the quiet window clears it, and the next quiet spell is a new clock', async () => {
    seed('PAY-1', 'sess-1', 10 * 60_000);
    list({ id: 'sess-1', status: 'incomplete' });
    await reconciler.tick();
    expect(entryOf('PAY-1', 'sess-1')?.quietSince).toBe(iso(T0));
    at(T0 + 60_000);
    list({ id: 'sess-1', status: 'working' });
    await reconciler.tick();
    expect(entryOf('PAY-1', 'sess-1')?.quietSince).toBeNull();
    at(T0 + 180_000);
    list({ id: 'sess-1', status: 'incomplete' });
    await reconciler.tick();
    expect(entryOf('PAY-1', 'sess-1')).toMatchObject({ endedAt: null, quietSince: iso(T0 + 180_000) });
  });

  it('a branch link is judged like a run link', async () => {
    live.addLink(branchLink('PAY-1', 'b1', 10 * 60_000));
    list({ id: 'b1', status: 'idle' });
    await reconciler.tick();
    at(T0 + JIRA_QUIET_MS);
    await reconciler.tick();
    expect(entryOf('PAY-1', 'b1')?.endReason).toBe('idle');
  });
});

describe('tick — re-attach (C5)', () => {
  it('an ended session whose row is working again is live on its own entry, beside the other live session on the ticket', async () => {
    seed('PAY-1', 's1', 10 * 60_000);
    expect(live.end('PAY-1', 's1', 'idle')).toBe(true);
    seed('PAY-1', 's2', 10 * 60_000); // a second live Run, allowed now the first has ended
    const before = live.links().length;
    at(T0 + 1000); // the rows are read after the end, which is what makes them evidence that the session works again
    list({ id: 's1', status: 'working' }, { id: 's2', status: 'working' });
    await reconciler.tick();
    expect(entryOf('PAY-1', 's1')).toMatchObject({ endedAt: null, endReason: null, reattachedAt: iso(T0 + 1000) });
    expect(entryOf('PAY-1', 's2')).toMatchObject({ endedAt: null, reattachedAt: null });
    expect(live.links()).toHaveLength(before);
    expect(live.liveLinks()).toHaveLength(2);
  });

  it('a question row re-attaches too; an idle or absent one does not', async () => {
    for (const [key, id] of [['PAY-1', 'q'], ['PAY-2', 'i'], ['PAY-3', 'a']] as const) {
      seed(key, id, 10 * 60_000);
      live.end(key, id, 'idle');
    }
    seed('PAY-9', 'keep', 10 * 60_000); // something live, so the tick reads the list at all
    at(T0 + 1000);
    list({ id: 'q', status: 'question' }, { id: 'i', status: 'idle' }, { id: 'keep', status: 'working' });
    await reconciler.tick();
    expect(entryOf('PAY-1', 'q')?.endedAt).toBeNull();
    expect(entryOf('PAY-2', 'i')?.endedAt).not.toBeNull();
    expect(entryOf('PAY-3', 'a')?.endedAt).not.toBeNull();
  });

  it('a re-attached run is judged afresh: quiet again for 120 s before it ends, however old its startedAt', async () => {
    await mapRepo(); // nothing else is live, so only a mapped repo makes the tick read the list at all
    seed('PAY-1', 's1', 10 * 60_000);
    live.end('PAY-1', 's1', 'idle');
    at(T0 + 1000);
    list({ id: 's1', status: 'working' });
    await reconciler.tick();
    at(T0 + 2000);
    list({ id: 's1', status: 'incomplete' });
    await reconciler.tick();
    expect(entryOf('PAY-1', 's1')).toMatchObject({ endedAt: null, quietSince: iso(T0 + 2000) });
  });

  /* #863: the list is read across an await, so a Stop can land after the dashboard wrote its answer and before the tick judges it. */
  describe('after a Stop', () => {
    /** One tick at T0 whose list still shows `s1` working, with the Stop on it landing `afterMs` into the read. */
    async function stopDuringTheRead(afterMs: number): Promise<void> {
      await mapRepo(); // the Stop leaves nothing live, so only a mapped repo keeps the later ticks reading
      seed('PAY-1', 's1', 10 * 60_000);
      list({ id: 's1', status: 'working' });
      const answer = global.fetch as jest.Mock;
      const plain = answer.getMockImplementation() as (input: string) => Promise<Response>;
      answer.mockImplementationOnce((input: string) => {
        at(T0 + afterMs);
        expect(live.end('PAY-1', 's1', 'stopped')).toBe(true);
        // The answer lands later still, so the start of the read, the end and the tick's own `now` are three times: a rule that compared the end with the
        // read's COMPLETION would pass a clock that stood still here and undo every real Stop.
        at(T0 + afterMs + 500);
        return plain(input);
      });
      await reconciler.tick();
    }
    const stoppedAt = (ms: number) => ({ endedAt: iso(ms), endReason: 'stopped', reattachedAt: null });

    it('a Stop during the list read keeps endReason stopped: the working row is older than the end', async () => {
      await stopDuringTheRead(500);
      expect(entryOf('PAY-1', 's1')).toMatchObject(stoppedAt(T0 + 500));
    });

    it('a Stop in the same millisecond as the start of the read is not older than it either', async () => {
      await stopDuringTheRead(0);
      expect(entryOf('PAY-1', 's1')).toMatchObject(stoppedAt(T0));
    });

    it('a new Run on the key is accepted between the Stop and the next tick', async () => {
      await stopDuringTheRead(500);
      expect(live.reserve('PAY-1', REPO)).toBe(true);
    });

    it('a stopping row stays ended on the next tick, though it still reads working', async () => {
      await stopDuringTheRead(500);
      at(T0 + 15_000);
      list({ id: 's1', status: 'working', stopState: 'stopping' });
      await reconciler.tick();
      expect(entryOf('PAY-1', 's1')).toMatchObject(stoppedAt(T0 + 500));
    });

    it('a resumed session comes back: working again on a later tick, without stopState', async () => {
      await stopDuringTheRead(500);
      at(T0 + 15_000);
      list({ id: 's1', status: 'working', stopState: 'stopping' });
      await reconciler.tick();
      at(T0 + 30_000);
      list({ id: 's1', status: 'working' });
      await reconciler.tick();
      expect(entryOf('PAY-1', 's1')).toMatchObject({ endedAt: null, endReason: null, reattachedAt: iso(T0 + 30_000) });
    });

    it('a session the Stop did not reach comes back on the first read made after the end, not before; a stop that is only possible (ready) holds nothing back', async () => {
      await stopDuringTheRead(500);
      expect(entryOf('PAY-1', 's1')?.endedAt).not.toBeNull();
      at(T0 + 15_000);
      list({ id: 's1', status: 'working', stopState: 'ready' });
      await reconciler.tick();
      expect(entryOf('PAY-1', 's1')).toMatchObject({ endedAt: null, reattachedAt: iso(T0 + 15_000) });
    });
  });

  /* The backstop is applied lazily, so it fires inside the tick itself. It is a verdict on the link's age and none on the session, so a busy session's link must
     not stay ended — and its Run gate open — for a whole tick because of it. */
  it('a working session whose link reaches the 8-hour backstop during the tick is live again in that same tick', async () => {
    await mapRepo();
    seed('PAY-1', 's1', JIRA_LIVE_TTL_MS + 1);
    list({ id: 's1', status: 'working' });
    await reconciler.tick();
    expect(entryOf('PAY-1', 's1')).toMatchObject({ endedAt: null, endReason: null, reattachedAt: iso(T0) });
  });
});

describe('tick — what it leaves alone', () => {
  /* A just-spawned session has no transcript yet, so the dashboard's list does not carry it: absent, for the first minutes, means "not yet", not "gone". */
  it('an entry younger than the grace is untouched, even when its session is absent', async () => {
    seed('PAY-1', 'sess-1', 90_000);
    await reconciler.tick();
    expect(live.get('PAY-1')?.sessionId).toBe('sess-1');
    expect(entryOf('PAY-1', 'sess-1')?.quietSince).toBeNull();
  });

  /* Rewritten from "one millisecond short is kept, the full 2 minutes is judged": judged no longer means dropped. The young entry gets no quiet clock at all; the
     one exactly at the grace starts its clock, and is still live. */
  it('the grace on absence is exact: a link with no row one millisecond short is not judged, the full 2 minutes is — and starts its quiet clock', async () => {
    seed('PAY-1', 'sess-1', JIRA_LIVE_GRACE_MS - 1);
    seed('PAY-2', 'sess-2', JIRA_LIVE_GRACE_MS);
    await reconciler.tick();
    expect(Object.keys(live.snapshot())).toEqual(['PAY-1', 'PAY-2']);
    expect(entryOf('PAY-1', 'sess-1')?.quietSince).toBeNull();
    expect(entryOf('PAY-2', 'sess-2')?.quietSince).toBe(iso(T0));
  });

  /* The grace covers absence only. A young entry whose row the list DOES carry, reading idle, is quiet now: a Run that finished its turn inside its first two
     minutes showed `Quiet` on the Agent tab (the row) while Run ▾, the board and the list still held it as running until the grace ran out, because the gate's
     `quietSince` was never stamped before then (2026-11-27, TIMIFY-28671). */
  it('a young entry whose row reads idle starts its quiet clock at once, and the next Run on the key may start', async () => {
    seed('PAY-1', 'sess-1', 30_000);
    list({ id: 'sess-1', status: 'idle' });
    await reconciler.tick();
    expect(entryOf('PAY-1', 'sess-1')).toMatchObject({ endedAt: null, quietSince: iso(T0) });
    expect(live.reserve('PAY-1', REPO, 'run', true)).toBe(true);
  });

  it('a young entry whose row reads working gets no quiet clock, and still holds the key', async () => {
    seed('PAY-1', 'sess-1', 30_000);
    list({ id: 'sess-1', status: 'working' });
    await reconciler.tick();
    expect(entryOf('PAY-1', 'sess-1')?.quietSince).toBeNull();
    expect(live.reserve('PAY-1', REPO, 'run', true)).toBe(false);
  });

  it('a young entry quiet from its first tick still ends only once its quiet clock is 120 s old', async () => {
    seed('PAY-1', 'sess-1', 30_000);
    list({ id: 'sess-1', status: 'idle' });
    await reconciler.tick();
    at(T0 + JIRA_QUIET_MS - 1);
    await reconciler.tick();
    expect(entryOf('PAY-1', 'sess-1')?.endedAt).toBeNull();
    at(T0 + JIRA_QUIET_MS);
    await reconciler.tick();
    expect(entryOf('PAY-1', 'sess-1')).toMatchObject({ endedAt: iso(T0 + JIRA_QUIET_MS), endReason: 'idle' });
  });

  it('a starting entry is never reconciled, however old', async () => {
    jest.setSystemTime(T0 - OLD);
    expect(live.reserve('PAY-1', REPO)).toBe(true);
    jest.setSystemTime(T0);
    await reconciler.tick();
    expect(live.get('PAY-1')?.sessionId).toBeNull();
  });

  it('does not ask the dashboard when there is nothing live to judge and no repo is mapped', async () => {
    expect(live.reserve('PAY-1', REPO)).toBe(true);
    await reconciler.tick();
    expect(urls).toEqual([]);
  });

  it('asks once for an empty store when Setup maps a repo — the rows are what detection will read', async () => {
    await mapRepo();
    await reconciler.tick();
    expect(urls).toHaveLength(1);
  });

  it('an unreadable list leaves the map untouched', async () => {
    seed('PAY-1', 'sess-1', OLD);
    sessions = { status: 500, body: { error: 'boom' } };
    await reconciler.tick();
    expect(live.get('PAY-1')?.sessionId).toBe('sess-1');
  });

  it('a dashboard that cannot be reached leaves the map untouched, and the tick does not throw', async () => {
    seed('PAY-1', 'sess-1', OLD);
    sessions = 'reject';
    await expect(reconciler.tick()).resolves.toBeUndefined();
    expect(live.get('PAY-1')?.sessionId).toBe('sess-1');
  });

  /* Lost contact (spec §6) is only the dashboard not answering: ten ticks of it end nothing, and the first good answer clears the flag. */
  it('unreachable dashboard ends nothing: ten failing ticks leave every entry live and reachable() false; the next good tick is reachable again', async () => {
    seed('PAY-1', 'sess-1', 10 * 60_000);
    live.markQuiet('PAY-1', 'sess-1', iso(T0 - 10 * 60_000)); // quiet far past the clock — only the missing answer protects it
    seed('PAY-2', 'sess-2', 10 * 60_000);
    sessions = 'reject';
    for (let i = 0; i < 10; i++) {
      at(T0 + i * JIRA_RECONCILE_MS);
      await reconciler.tick();
    }
    expect(live.liveLinks()).toHaveLength(2);
    expect(live.reachable()).toBe(false);
    list({ id: 'sess-1', status: 'working' }, { id: 'sess-2', status: 'working' });
    at(T0 + 11 * JIRA_RECONCILE_MS);
    await reconciler.tick();
    expect(live.reachable()).toBe(true);
    expect(live.rowsAt()).toBe(iso(T0 + 11 * JIRA_RECONCILE_MS));
    expect(live.rowFor('sess-1')?.status).toBe('working');
  });

  it('agents off leaves the map untouched and asks nothing', async () => {
    seed('PAY-1', 'sess-1', OLD);
    process.env.BM_AGENTS = 'off';
    await reconciler.tick();
    expect(urls).toEqual([]);
    expect(live.get('PAY-1')?.sessionId).toBe('sess-1');
  });

  /* The list is read across an await: a Stop followed by a fresh Start on the same key can land inside it. The new entry holds a different session id, and
     the verdict about the old one must not take it down. */
  it('does not drop an entry that was replaced while the list was being read', async () => {
    seed('PAY-1', 'sess-1', OLD);
    live.markQuiet('PAY-1', 'sess-1', iso(T0 - JIRA_QUIET_MS)); // sess-1 is due to end the moment the list says it is not active
    (global.fetch as jest.Mock).mockImplementationOnce(() => {
      live.end('PAY-1', 'sess-1', 'stopped');
      expect(live.reserve('PAY-1', REPO)).toBe(true);
      live.confirm('PAY-1', 'sess-2', RUN_META);
      return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ sessions: [] }) } as Response);
    });
    await reconciler.tick();
    expect(live.get('PAY-1')?.sessionId).toBe('sess-2');
    expect(entryOf('PAY-1', 'sess-1')?.endReason).toBe('stopped'); // Stop's end stands; the verdict did not rewrite it
  });
});

describe('after a restart', () => {
  const persisted = (key: string, sessionId: string, startedAt: number, quietSince: number | null) => ({
    ...branchLink(key, sessionId, 0),
    how: 'run',
    action: 'execute',
    startedAt: iso(startedAt),
    endedAt: null,
    endReason: null,
    quietSince: quietSince === null ? null : iso(quietSince),
    reattachedAt: null
  });
  const restart = (links: unknown[]) => {
    // The old file was overwritten by the restart's own: a store of its own, holding only these links.
    store = fakeLinksStore();
    store.seed(links);
    live = store.make();
    reconciler = new JiraLiveReconciler(live, poller as JiraPollerService, cfg.repo);
  };

  it('a persisted live run is not ended on load; the quiet clock starts at the first tick and ends it 120 s after', async () => {
    expect(live.reserve('PAY-2', REPO)).toBe(true); // a Start that was in flight when the server went down
    restart([persisted('PAY-1', 's1', T0 - 3600_000, null)]);
    expect(live.get('PAY-2')).toBeNull();
    expect(entryOf('PAY-1', 's1')).toMatchObject({ endedAt: null, quietSince: null });
    list({ id: 's1', status: 'idle' });
    await reconciler.tick();
    expect(entryOf('PAY-1', 's1')).toMatchObject({ endedAt: null, quietSince: iso(T0) });
    at(T0 + 120_000);
    await reconciler.tick();
    expect(entryOf('PAY-1', 's1')).toMatchObject({ endReason: 'idle', endedAt: iso(T0 + 120_000) });
  });

  it('a persisted review link round-trips through the store as the review action', () => {
    restart([{ ...persisted('PAY-4', 's3', T0 - 60_000, null), action: 'review' }]);
    expect(entryOf('PAY-4', 's3')?.action).toBe('review');
  });

  /* Spec §12: "ends at the first reconcile, not on load" — a session that ended while the server was down. */
  it('a session that went quiet 10 minutes before the restart is live after load and ended idle at the first tick', async () => {
    restart([persisted('PAY-3', 's2', T0 - 3600_000, T0 - 10 * 60_000)]);
    expect(entryOf('PAY-3', 's2')?.endedAt).toBeNull();
    list({ id: 's2', status: 'idle' });
    await reconciler.tick();
    expect(entryOf('PAY-3', 's2')).toMatchObject({ endReason: 'idle', endedAt: iso(T0) });
  });
});

describe('the dashboard read', () => {
  const fixture = {
    sessions: [
      { id: 'a', status: 'working', surface: 'dashboard', stopState: 'ready', remotePlan: true, projectPath: '/p', gitBranch: 'PAY-1-x', sessionName: 'n', model: 'opus', effort: 'high', contextPct: 12 },
      { id: 'b', status: 'idle', surface: 'local', desktopOwned: true, processLive: true },
      { id: 'c' },
      { id: 'a', status: 'idle' },
      { status: 'working' },
      'junk'
    ]
  };

  it('dashboardSessions output unchanged: the same fixture reads as the same id → status map, over the bare URL', async () => {
    sessions = { status: 200, body: fixture };
    const map = await dashboardSessions(readAgentsConfig());
    expect([...map]).toEqual([['a', 'working'], ['b', 'idle'], ['c', 'unknown']]);
    expect(urls).toEqual(['http://dash.test:4173/api/sessions']); // the three existing readers keep the dashboard's own caps, not this one's
  });

  it('asks with the caps, and carries each row field the spec lists — absent flags stay absent', async () => {
    sessions = { status: 200, body: fixture };
    const { rows, full } = await dashboardSessionRows(readAgentsConfig());
    expect(urls[0]).toContain('limit=50');
    expect(urls[0]).toContain('lookback=168');
    expect(full).toBe(false);
    expect(rows.map((r) => r.id)).toEqual(['a', 'b', 'c']);
    expect(rows[0]).toMatchObject({
      status: 'working',
      surface: 'dashboard',
      stopState: 'ready',
      remotePlan: true,
      projectPath: '/p',
      gitBranch: 'PAY-1-x',
      sessionName: 'n',
      model: 'opus',
      effort: 'high',
      contextPct: 12
    });
    expect(rows[1]).toMatchObject({ desktopOwned: true, processLive: true });
    expect('stopState' in rows[1]).toBe(false);
    expect('desktopOwned' in rows[0]).toBe(false);
    expect(rows[2].status).toBe('unknown');
  });

  it('full is true at 50 rows and false at 49', async () => {
    const many = (n: number) => ({ sessions: Array.from({ length: n }, (_, i) => ({ id: `s${i}`, status: 'idle' })) });
    sessions = { status: 200, body: many(49) };
    expect((await dashboardSessionRows(readAgentsConfig())).full).toBe(false);
    sessions = { status: 200, body: many(50) };
    expect((await dashboardSessionRows(readAgentsConfig())).full).toBe(true);
  });
});

describe('the timer — armed while a link is live or a repo is mapped', () => {
  it('arm() twice makes one chain: one fetch per interval, not two', async () => {
    seed('PAY-1', 'sess-1', 0);
    list({ id: 'sess-1', status: 'working' });
    reconciler.arm();
    reconciler.arm();
    expect(jest.getTimerCount()).toBe(1);
    await jest.advanceTimersByTimeAsync(JIRA_RECONCILE_MS);
    expect(urls).toHaveLength(1);
    await jest.advanceTimersByTimeAsync(JIRA_RECONCILE_MS);
    expect(urls).toHaveLength(2);
  });

  it('makes no request before its first interval, and none at all while never armed', async () => {
    seed('PAY-1', 'sess-1', OLD);
    await jest.advanceTimersByTimeAsync(10 * JIRA_RECONCILE_MS);
    expect(urls).toEqual([]);
    reconciler.arm();
    await jest.advanceTimersByTimeAsync(JIRA_RECONCILE_MS - 1);
    expect(urls).toEqual([]);
  });

  /* Rewritten from "disarms once a tick leaves nothing confirmed": the first tick that sees the session quiet no longer ends it, so the chain runs on until the
     tick that does — three 60 s ticks — and only then, with nothing live and no repo mapped, stands down. */
  it('disarms once a tick leaves nothing live and no repo is mapped: no further fetch, no timer left', async () => {
    seed('PAY-1', 'sess-1', OLD);
    list({ id: 'sess-1', status: 'idle' });
    reconciler.arm();
    await jest.advanceTimersByTimeAsync(2 * JIRA_RECONCILE_MS);
    expect(urls).toHaveLength(2);
    expect(live.hasLive()).toBe(true);
    expect(jest.getTimerCount()).toBe(1);
    await jest.advanceTimersByTimeAsync(JIRA_RECONCILE_MS);
    expect(urls).toHaveLength(3);
    expect(live.hasLive()).toBe(false);
    expect(jest.getTimerCount()).toBe(0);
    await jest.advanceTimersByTimeAsync(2 * JIRA_LIVE_GRACE_MS);
    expect(urls).toHaveLength(3);
  });

  /* Rewritten from "disarms when nothing is confirmed" for the other half of the new rule: a mapped repo keeps the chain going on an empty store, because
     detection has something to find there. */
  it('stays armed on an empty store while a repo is mapped', async () => {
    await mapRepo();
    reconciler.arm();
    await jest.advanceTimersByTimeAsync(3 * JIRA_RECONCILE_MS);
    expect(urls).toHaveLength(3);
    expect(jest.getTimerCount()).toBe(1);
  });

  it('stays armed through an unreadable list and a dashboard that is off — the next interval asks again', async () => {
    seed('PAY-1', 'sess-1', OLD);
    sessions = { status: 500, body: {} };
    reconciler.arm();
    await jest.advanceTimersByTimeAsync(JIRA_RECONCILE_MS);
    process.env.BM_AGENTS = 'off';
    await jest.advanceTimersByTimeAsync(JIRA_RECONCILE_MS);
    process.env.BM_AGENTS = 'on';
    list({ id: 'sess-1', status: 'working' });
    await jest.advanceTimersByTimeAsync(JIRA_RECONCILE_MS);
    expect(urls).toHaveLength(2);
    expect(live.get('PAY-1')?.sessionId).toBe('sess-1');
    expect(jest.getTimerCount()).toBe(1);
  });

  it('arm() can start a chain again after it disarmed', async () => {
    seed('PAY-1', 'sess-1', OLD);
    reconciler.arm();
    await jest.advanceTimersByTimeAsync(3 * JIRA_RECONCILE_MS);
    expect(live.hasLive()).toBe(false);
    expect(jest.getTimerCount()).toBe(0);
    seed('PAY-2', 'sess-2', 0);
    list({ id: 'sess-2', status: 'working' });
    reconciler.arm();
    await jest.advanceTimersByTimeAsync(JIRA_RECONCILE_MS);
    expect(urls).toHaveLength(4);
  });

  it('shutdown clears the timer and nothing re-arms it', async () => {
    seed('PAY-1', 'sess-1', 0);
    reconciler.arm();
    reconciler.onApplicationShutdown();
    expect(jest.getTimerCount()).toBe(0);
    reconciler.arm();
    expect(jest.getTimerCount()).toBe(0);
    await jest.advanceTimersByTimeAsync(2 * JIRA_RECONCILE_MS);
    expect(urls).toEqual([]);
  });

  describe('on boot', () => {
    it('arms with an empty store when a repo is mapped', async () => {
      cfg.set({ repos: { PAY: [REPO] } });
      reconciler.onApplicationBootstrap();
      await jest.advanceTimersByTimeAsync(0); // the boot reads the settings after their import settles, then arms
      expect(jest.getTimerCount()).toBe(1);
    });

    it('arms for a live link with no repo mapped', () => {
      seed('PAY-1', 'sess-1', OLD);
      reconciler.onApplicationBootstrap();
      expect(jest.getTimerCount()).toBe(1);
    });

    it('arms for a live link with no repo mapped once the link store loads AFTER the boot — a restart whose links import late', async () => {
      seed('PAY-1', 'sess-1', OLD);
      await live.settled();
      // Restart: the new service's link store has not loaded (memory empty, not ready) when the boot runs, and the Jira settings map no repo.
      reconciler.onApplicationShutdown();
      const again = store.make({ loaded: false });
      reconciler = new JiraLiveReconciler(again, poller as JiraPollerService, cfg.repo);
      reconciler.onApplicationBootstrap();
      await jest.advanceTimersByTimeAsync(0);
      expect(again.hasLive()).toBe(false);

      store.load();
      expect(again.hasLive()).toBe(true);
      await jest.advanceTimersByTimeAsync(0); // the boot's wait on the link store settles, then arms
      list({ id: 'sess-1', status: 'working' });
      await jest.advanceTimersByTimeAsync(JIRA_RECONCILE_MS);
      expect(urls).toHaveLength(1);
    });

    it('does not arm with no repos and nothing live — an ended entry and a starting one are not live', () => {
      seed('PAY-1', 'sess-1', OLD);
      live.end('PAY-1', 'sess-1', 'idle');
      expect(live.reserve('PAY-2', REPO)).toBe(true);
      reconciler.onApplicationBootstrap();
      expect(jest.getTimerCount()).toBe(0);
    });
  });

  describe('the period follows whether a Jira page is open', () => {
    it('15 s while a page is open: the next tick is scheduled at 15 s, and 60 s once a read is more than 30 s old', async () => {
      seed('PAY-1', 'sess-1', 0);
      list({ id: 'sess-1', status: 'working' });
      live.notePageRead(Date.now());
      reconciler.arm();
      await jest.advanceTimersByTimeAsync(JIRA_RECONCILE_FAST_MS - 1);
      expect(urls).toHaveLength(0);
      await jest.advanceTimersByTimeAsync(1);
      expect(urls).toHaveLength(1);
      await jest.advanceTimersByTimeAsync(JIRA_RECONCILE_FAST_MS); // re-armed at 15 s with the read 15 s old: still fast
      expect(urls).toHaveLength(2);
      await jest.advanceTimersByTimeAsync(JIRA_RECONCILE_FAST_MS); // re-armed at 30 s with the read exactly 30 s old: still open
      expect(urls).toHaveLength(3);
      // The read is now 45 s old at the re-arm: the chain falls back to 60 s.
      await jest.advanceTimersByTimeAsync(JIRA_RECONCILE_MS - 1);
      expect(urls).toHaveLength(3);
      await jest.advanceTimersByTimeAsync(1);
      expect(urls).toHaveLength(4);
    });

    it('a read that opens the page replaces the pending 60 s timer with a 15 s one, and a read while it is already open re-arms nothing', async () => {
      seed('PAY-1', 'sess-1', 0);
      list({ id: 'sess-1', status: 'working' });
      // The page is closed (no read yet), so the link is scheduled at the slow period.
      reconciler.arm();
      expect(jest.getTimerCount()).toBe(1);
      await jest.advanceTimersByTimeAsync(10_000);
      expect(urls).toHaveLength(0);

      // The read opens the page: the slow timer is dropped and a fast one takes its place, counted from now (T0 + 10 s).
      const setTimeoutSpy = jest.spyOn(global, 'setTimeout');
      live.notePageRead(Date.now());
      expect(jest.getTimerCount()).toBe(1);
      expect(setTimeoutSpy).toHaveBeenCalledTimes(1);
      await jest.advanceTimersByTimeAsync(JIRA_RECONCILE_FAST_MS - 1);
      expect(urls).toHaveLength(0);
      await jest.advanceTimersByTimeAsync(1);
      expect(urls).toHaveLength(1);

      // The chain is re-armed fast (the read is 15 s old). A second read while the page is open schedules nothing and clears nothing: the poll's own reads
      // every 15 s must not keep pushing the reconciler's next tick out.
      setTimeoutSpy.mockClear();
      const clearSpy = jest.spyOn(global, 'clearTimeout');
      live.notePageRead(Date.now());
      expect(setTimeoutSpy).not.toHaveBeenCalled();
      expect(clearSpy).not.toHaveBeenCalled();
      expect(jest.getTimerCount()).toBe(1);
      await jest.advanceTimersByTimeAsync(JIRA_RECONCILE_FAST_MS);
      expect(urls).toHaveLength(2);
      setTimeoutSpy.mockRestore();
      clearSpy.mockRestore();
    });

    it('a read that opens the page leaves a disarmed reconciler disarmed', () => {
      expect(jest.getTimerCount()).toBe(0);
      live.notePageRead(Date.now());
      expect(jest.getTimerCount()).toBe(0);
    });

    it('31 s without a read arms at 60 s', async () => {
      seed('PAY-1', 'sess-1', 0);
      live.notePageRead(Date.now());
      jest.setSystemTime(T0 + 31_000);
      expect(live.pageOpen(Date.now())).toBe(false);
      reconciler.arm();
      await jest.advanceTimersByTimeAsync(JIRA_RECONCILE_FAST_MS);
      expect(urls).toHaveLength(0);
      await jest.advanceTimersByTimeAsync(JIRA_RECONCILE_MS - JIRA_RECONCILE_FAST_MS);
      expect(urls).toHaveLength(1);
    });
  });
});

describe('mainCheckoutOf', () => {
  let root: string;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'bm-main-checkout-'));
  });

  it('a directory .git is a main checkout: the path itself', () => {
    mkdirSync(join(root, '.git'));
    expect(mainCheckoutOf(root)).toBe(root);
  });

  it('a gitdir: file under <x>/.git/worktrees/<name> resolves to <x>', () => {
    writeFileSync(join(root, '.git'), 'gitdir: /r/.git/worktrees/w\n');
    expect(mainCheckoutOf(root)).toBe('/r');
  });

  it('a relative gitdir resolves against the path', () => {
    const wt = join(root, 'repo', '.worktrees', 'w');
    mkdirSync(wt, { recursive: true });
    writeFileSync(join(wt, '.git'), 'gitdir: ../../.git/worktrees/w\n');
    expect(mainCheckoutOf(wt)).toBe(join(root, 'repo'));
  });

  it('missing, garbage, and a gitdir outside .git/worktrees all say null', () => {
    expect(mainCheckoutOf(join(root, 'nope'))).toBeNull();
    expect(mainCheckoutOf(root)).toBeNull();
    writeFileSync(join(root, '.git'), 'not a pointer');
    expect(mainCheckoutOf(root)).toBeNull();
    writeFileSync(join(root, '.git'), 'gitdir: /r/.git/modules/sub\n');
    expect(mainCheckoutOf(root)).toBeNull();
  });
});

// #936: a session's folder is wherever `claude` was started, and a mapped path is wherever a person typed it; the gate compares the two.
describe('sessionFolders', () => {
  const HOME = '/home/ada';
  let base: string;
  let main: string;
  const dir = (...parts: string[]): string => {
    const path = join(base, ...parts);
    mkdirSync(path, { recursive: true });
    return path;
  };
  /** A linked worktree at `wt` of the repository whose shared git dir is `gitDir`, laid out as `git worktree add` does. */
  const link = (wt: string, gitDir: string): string => {
    const own = join(gitDir, 'worktrees', 'x');
    mkdirSync(own, { recursive: true });
    mkdirSync(wt, { recursive: true });
    writeFileSync(join(wt, '.git'), `gitdir: ${own}\n`);
    return wt;
  };
  /** A checkout at `at` whose git dir is elsewhere: a submodule, or a `--separate-git-dir` clone. */
  const separate = (at: string, gitDir: string): string => {
    mkdirSync(gitDir, { recursive: true });
    writeFileSync(join(gitDir, 'config'), '');
    mkdirSync(at, { recursive: true });
    writeFileSync(join(at, '.git'), `gitdir: ${gitDir}\n`);
    return at;
  };
  beforeEach(() => {
    base = realpathSync(mkdtempSync(join(tmpdir(), 'bm-session-folders-')));
    main = dir('pay');
    dir('pay', '.git');
  });
  afterEach(() => rmSync(base, { recursive: true, force: true }));

  it('lists a subfolder of a main checkout and every folder up to the checkout, so a mapped subfolder counts too, and nothing above it', () => {
    expect(sessionFolders(main, HOME)).toEqual([main]);
    expect(sessionFolders(dir('pay', 'packages', 'api', 'src'), HOME)).toEqual([
      join(main, 'packages', 'api', 'src'),
      join(main, 'packages', 'api'),
      join(main, 'packages'),
      main
    ]);
  });

  it('lists a linked worktree’s own top and its main checkout, inside the repo’s folder or beside it', () => {
    for (const wt of [join(main, '.worktrees', 'x'), join(base, 'pay-x')]) {
      link(wt, join(main, '.git'));
      mkdirSync(join(wt, 'client'));
      const folders = sessionFolders(join(wt, 'client'), HOME);
      expect(folders.slice(0, 2)).toEqual([join(wt, 'client'), wt]);
      expect(folders).toContain(main);
      expect(folders).not.toContain(base);
    }
  });

  it('lists the worktree a second worktree sits inside', () => {
    const outer = link(join(main, '.worktrees', 'a'), join(main, '.git'));
    const inner = link(join(outer, '.worktrees', 'b'), join(main, '.git'));
    expect(sessionFolders(inner, HOME)).toEqual(expect.arrayContaining([inner, outer, main]));
  });

  it('finds the checkout around a worktree whose git dir is not `<repo>/.git`: a submodule, a separate git dir, a bare repo', () => {
    const cases: [string, string][] = [
      [join(main, 'lib'), join(main, '.git', 'modules', 'lib')],
      // The name git gives a submodule at this path puts its shared dir in a folder called `worktrees` too.
      [join(main, 'worktrees', 'lib'), join(main, '.git', 'modules', 'worktrees', 'lib')],
      [join(base, 'clone'), join(base, 'git-dirs', 'clone.git')]
    ];
    for (const [at, gitDir] of cases) {
      separate(at, gitDir);
      const folders = sessionFolders(link(join(at, '.worktrees', 'PAY-1'), gitDir), HOME);
      expect(folders).toContain(at);
      expect(folders).not.toContain(main);
    }
    const bare = dir('bare.git');
    writeFileSync(join(bare, 'config'), '');
    expect(sessionFolders(link(join(bare, 'wt'), bare), HOME)).toEqual([join(bare, 'wt'), bare]);
  });

  it('keeps the spelling the path came in when the repo is reached through a symlink, beside the real one', () => {
    const alias = join(base, 'alias');
    symlinkSync(main, alias);
    link(join(main, '.worktrees', 'x'), join(main, '.git'));
    expect(sessionFolders(join(alias, '.worktrees', 'x'), HOME)).toEqual(expect.arrayContaining([alias, main]));
  });

  it('stops at a nested repo’s or a submodule’s own `.git`, never at the repo around it', () => {
    const nested = dir('pay', 'vendor', 'lib');
    dir('pay', 'vendor', 'lib', '.git');
    const sub = separate(join(main, 'vendor', 'sub'), join(main, '.git', 'modules', 'sub'));
    for (const repo of [nested, sub]) {
      expect(sessionFolders(repo, HOME)).toEqual([repo]);
      expect(sessionFolders(dir('pay', 'vendor', repo === sub ? 'sub' : 'lib', 'src'), HOME)).toEqual([join(repo, 'src'), repo]);
    }
  });

  it('reads through a `.git` that points nowhere or says nothing: it is no evidence of another repo', () => {
    const wt = dir('pay', '.worktrees', 'x');
    for (const text of ['gitdir: /nowhere/pay/.git/worktrees/x\n', 'gitdir: C:/pay/.git/worktrees/x\n', 'not a pointer']) {
      writeFileSync(join(wt, '.git'), text);
      expect(sessionFolders(wt, HOME)).toEqual([wt, join(main, '.worktrees'), main]);
    }
  });

  it('lists every folder above where none holds a `.git`, and normalises an absolute path; a path with no stored spelling is no folder', () => {
    const above = ['/work/pay/client', '/work/pay', '/work', '/'];
    for (const path of ['/work/pay/client', '/work/pay/client/', '/work//pay/./client']) expect(sessionFolders(path, HOME)).toEqual(above);
    expect(sessionFolders('~/pay', '/work')).toEqual(['/work/pay', '/work', '/']);
    for (const path of ['pay', '~bob/pay', '', null, undefined]) expect(sessionFolders(path, HOME)).toEqual([]);
  });
});

describe('branch detection (Jira sessions §5)', () => {
  let main: string;
  let other: string;
  const mapped = (project = 'PAY', repo = main): void => cfg.set({ repos: { [project]: [repo] } });
  /** A linked worktree of `repo` at `<repo>/.worktrees/<name>`, with the `.git` file git writes. */
  const worktreeOf = (repo: string, name: string): string => {
    const wt = join(repo, '.worktrees', name);
    mkdirSync(wt, { recursive: true });
    writeFileSync(join(wt, '.git'), `gitdir: ${repo}/.git/worktrees/${name}\n`);
    return wt;
  };
  const row = (id: string, branch: string, projectPath: string, status = 'working', surface = 'dashboard') => ({ id, status, gitBranch: branch, projectPath, surface });
  const rows = (...r: ReturnType<typeof row>[]) => {
    sessions = { status: 200, body: { sessions: r } };
  };
  const linkOf = (key: string, id: string) => live.links().find((l) => l.key === key && l.sessionId === id);

  beforeEach(() => {
    main = mkdtempSync(join(tmpdir(), 'bm-detect-main-'));
    mkdirSync(join(main, '.git'));
    other = mkdtempSync(join(tmpdir(), 'bm-detect-other-'));
    mkdirSync(join(other, '.git'));
    mapped();
  });

  it('links a working session whose branch carries a key in a mapped repo, with the issue snapshot, on an empty store', async () => {
    rows(row('s1', 'PAY-151-currency-rounding', main));
    await reconciler.tick();
    expect(reads).toEqual(['PAY-151']);
    expect(linkOf('PAY-151', 's1')).toMatchObject({
      how: 'branch',
      action: null,
      repo: main,
      branch: 'PAY-151-currency-rounding',
      surface: 'dashboard',
      startedAt: iso(T0),
      endedAt: null,
      snapshot: { summary: 'Summary of PAY-151', type: 'Bug', parentKey: 'PAY-1' }
    });
  });

  it('a question row is detected too; a non-dashboard surface records null', async () => {
    rows(row('s1', 'feature/PAY-151', main, 'question', 'local'));
    await reconciler.tick();
    expect(linkOf('PAY-151', 's1')).toMatchObject({ surface: null });
  });

  it('a key in an unmapped repo, or of an unmapped project, never links and costs no read', async () => {
    rows(row('s1', 'PAY-151-x', other), row('s2', 'OPS-3-x', main));
    await reconciler.tick();
    expect(reads).toEqual([]);
    expect(live.links()).toEqual([]);
  });

  it('a session in <mapped>/.worktrees/PAY-151-x links; one in a worktree of an unmapped repo does not', async () => {
    rows(row('s1', 'PAY-151-x', worktreeOf(main, 'PAY-151-x')), row('s2', 'PAY-152-x', worktreeOf(other, 'PAY-152-x')));
    await reconciler.tick();
    expect(reads).toEqual(['PAY-151']);
    expect(linkOf('PAY-151', 's1')).toMatchObject({ repo: main });
    expect(linkOf('PAY-152', 's2')).toBeUndefined();
  });

  it('a trailing slash on the row path, and an underscore before the key, still match', async () => {
    rows(row('s1', 'release_PAY-151', `${main}/`));
    await reconciler.tick();
    expect(linkOf('PAY-151', 's1')).toMatchObject({ repo: main });
  });

  it('idle and incomplete rows are never detected', async () => {
    rows(row('s1', 'PAY-151-x', main, 'idle'), row('s2', 'PAY-152-x', main, 'incomplete'));
    await reconciler.tick();
    expect(reads).toEqual([]);
  });

  it('a row with no branch or no project path is skipped', async () => {
    sessions = { status: 200, body: { sessions: [{ id: 's1', status: 'working', projectPath: main }, { id: 's2', status: 'working', gitBranch: 'PAY-1-x' }] } };
    await reconciler.tick();
    expect(reads).toEqual([]);
  });

  it('two keys on one branch link both', async () => {
    rows(row('s1', 'PAY-1-and-PAY-2', main));
    await reconciler.tick();
    expect(linkOf('PAY-1', 's1')).toBeDefined();
    expect(linkOf('PAY-2', 's1')).toBeDefined();
  });

  it('a session that moves from PAY-151-x to PAY-160-y keeps PAY-151 and gains PAY-160, and the known pair costs no second read', async () => {
    rows(row('s1', 'PAY-151-x', main));
    await reconciler.tick();
    rows(row('s1', 'PAY-160-y', main));
    await reconciler.tick();
    expect(linkOf('PAY-151', 's1')).toMatchObject({ endedAt: null });
    expect(linkOf('PAY-160', 's1')).toBeDefined();
    expect(reads).toEqual(['PAY-151', 'PAY-160']);
    await reconciler.tick();
    expect(reads).toEqual(['PAY-151', 'PAY-160']);
  });

  it('a Jira 404 is never linked and not re-read next tick', async () => {
    issueAnswers.set('PAY-151', failure(404));
    rows(row('s1', 'PAY-151-x', main));
    await reconciler.tick();
    expect(live.links()).toEqual([]);
    expect(live.isNeverLink('PAY-151', 's1')).toBe(true);
    await reconciler.tick();
    expect(reads).toEqual(['PAY-151']);
  });

  it('a 429 (or any other failure) leaves nothing, is not re-read inside JIRA_DETECT_RETRY_MS, then is read again and links', async () => {
    issueAnswers.set('PAY-151', failure(429));
    rows(row('s1', 'PAY-151-x', main));
    await reconciler.tick();
    expect(live.links()).toEqual([]);
    expect(live.isNeverLink('PAY-151', 's1')).toBe(false);
    issueAnswers.delete('PAY-151');
    jest.setSystemTime(T0 + JIRA_DETECT_RETRY_MS - 1);
    await reconciler.tick();
    expect(reads).toEqual(['PAY-151']);
    jest.setSystemTime(T0 + JIRA_DETECT_RETRY_MS);
    await reconciler.tick();
    expect(reads).toEqual(['PAY-151', 'PAY-151']);
    expect(linkOf('PAY-151', 's1')).toBeDefined();
  });

  it('five pairs failing with 500 do not starve the sixth: the next tick reads it without re-reading the five (#586)', async () => {
    for (const n of [1, 2, 3, 4, 5]) issueAnswers.set(`PAY-${100 + n}`, failure(500));
    rows(...[1, 2, 3, 4, 5, 6].map((n) => row(`s${n}`, `PAY-${100 + n}-x`, main)));
    await reconciler.tick();
    expect(reads).toEqual(['PAY-101', 'PAY-102', 'PAY-103', 'PAY-104', 'PAY-105']);
    expect(live.links()).toEqual([]);
    await reconciler.tick();
    expect(reads.slice(5)).toEqual(['PAY-106']);
    expect(linkOf('PAY-106', 's6')).toMatchObject({ how: 'branch' });
    for (const n of [1, 2, 3, 4, 5]) expect(live.isNeverLink(`PAY-${100 + n}`, `s${n}`)).toBe(false);
  });

  it('a person-unlinked (suppressed) pair is not read, and an ended pair is left to re-attach', async () => {
    expect(live.addLink({ ...branchLink('PAY-151', 's1', 1000) })).toBe('added');
    live.unlink('PAY-151', 's1');
    rows(row('s1', 'PAY-151-x', main));
    await reconciler.tick();
    expect(reads).toEqual([]);
    expect(live.links()).toEqual([]);
  });

  it('at most 5 reads per tick; the other 2 wait for the next', async () => {
    rows(...[1, 2, 3, 4, 5, 6, 7].map((n) => row(`s${n}`, `PAY-${100 + n}-x`, main)));
    await reconciler.tick();
    expect(reads).toHaveLength(5);
    expect(live.links()).toHaveLength(5);
    await reconciler.tick();
    expect(reads).toHaveLength(7);
    expect(reads.slice(5)).toEqual(['PAY-106', 'PAY-107']);
    expect(live.links()).toHaveLength(7);
  });

  it('a detected session beside a live Run on the ticket: both live, and reserve is still refused; a branch link alone leaves reserve open', async () => {
    seed('PAY-151', 'run-1', OLD);
    rows(row('run-1', 'PAY-151-x', main), row('s2', 'PAY-151-y', main));
    await reconciler.tick();
    expect(live.liveLinks().filter((l) => l.key === 'PAY-151').map((l) => l.how).sort()).toEqual(['branch', 'run']);
    expect(live.reserve('PAY-151', main)).toBe(false);
    // …and a ticket that holds only a branch link can be Run.
    rows(row('s3', 'PAY-200-x', main));
    await reconciler.tick();
    expect(linkOf('PAY-200', 's3')).toMatchObject({ how: 'branch' });
    expect(live.reserve('PAY-200', main)).toBe(true);
  });

  /* A Run of PAY-200 launched in a checkout still on another ticket's branch (`PAY-151-x`, left by an earlier session) is PAY-200's session, not
     PAY-151's: the person named its ticket, and the branch only says what the checkout held. 2026-11-04, TIMIFY-28021 run on a TIMIFY-26150 branch. */
  it('a session holding a run link is never branch-detected: no read, no second link', async () => {
    seed('PAY-200', 's1', OLD);
    rows(row('s1', 'PAY-151-x', main));
    await reconciler.tick();
    expect(reads).toEqual([]);
    expect(linkOf('PAY-151', 's1')).toBeUndefined();
  });

  it('a manual link stops detection for its session too, and an ended one still does; another session on the branch is detected', async () => {
    expect(live.addLink({ ...branchLink('PAY-200', 's1', 1000), how: 'manual' })).toBe('added');
    seed('PAY-300', 's2', OLD);
    live.end('PAY-300', 's2', 'idle', Date.now());
    rows(row('s1', 'PAY-151-x', main), row('s2', 'PAY-151-x', main), row('s3', 'PAY-151-x', main));
    await reconciler.tick();
    expect(reads).toEqual(['PAY-151']);
    expect(linkOf('PAY-151', 's1')).toBeUndefined();
    expect(linkOf('PAY-151', 's2')).toBeUndefined();
    expect(linkOf('PAY-151', 's3')).toMatchObject({ how: 'branch' });
  });

  it('with no repo mapped nothing is detected and nothing is asked of Jira', async () => {
    cfg.set({});
    rows(row('s1', 'PAY-151-x', main));
    await reconciler.tick();
    expect(reads).toEqual([]);
  });
});

describe('arming when Setup maps a repo while the server runs', () => {
  it('an empty store with no mapped repo is not ticking; a repos save arms the reconciler', async () => {
    cfg.set({});
    reconciler.arm();
    expect(jest.getTimerCount()).toBe(0);
    cfg.set({ repos: { PAY: [REPO] } });
    live.reposChanged();
    await jest.advanceTimersByTimeAsync(0); // the listener re-reads the settings, then arms
    expect(jest.getTimerCount()).toBe(1);
    await jest.advanceTimersByTimeAsync(JIRA_RECONCILE_MS);
    expect(urls).toHaveLength(1);
  });

  it('a save that maps nothing arms nothing', async () => {
    cfg.set({});
    live.reposChanged();
    await jest.advanceTimersByTimeAsync(0);
    expect(jest.getTimerCount()).toBe(0);
  });
});
