/**
 * @jest-environment jsdom
 */
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import '@testing-library/jest-dom';

import { GitlabSyncGroup } from '../../client/src/components/jira/GitlabSyncGroup';
import { GitlabProvider, useGitlabContext } from '../../client/src/hooks/GitlabContext';
import { bandDelivery, deliveryIndex, deliveryLook, deliveryNext, deliveryShown, deliveryTargets, mrRepo, ticketDelivery } from '../../client/src/lib/delivery';
import { ignoreHolds } from '../../client/src/lib/ignored-steps';
import { changesPhrase, reviewChangesBlock, reviewRowText } from '../../client/src/lib/review-copy';
import { gitlabLines, gitlabTone } from '../../client/src/lib/service-status';
import { pollAge } from '../../client/src/lib/tracker';
import { daysAgoStamp } from '../helpers/dates';
import type { GitlabMr, GitlabPayload, GitlabProjectView, GitlabStatus, JiraIssue } from '../../shared/types';

/**
 * The shell's GitLab reader: a 200 reaches a consumer, a failed read leaves `data: null` and sets `error` WITHOUT taking down a sibling that reads something
 * else (spec Review Focus 4), and the context throws outside its provider so a bare render cannot pass for "GitLab is not configured".
 */
const STATUS: GitlabStatus = {
  state: 'connected',
  site: 'gitlab.example.test',
  malformedSite: false,
  user: { username: 'ada', name: 'Ada' },
  httpStatus: null,
  reason: null,
  armed: true,
  retryAt: null,
  mappedRepos: 1,
  foundHosts: [],
  problems: [],
  interval: '1m'
};
const PAYLOAD: GitlabPayload = { status: STATUS, jiraProjects: {}, mrs: [] };

function Probe() {
  const { data, error } = useGitlabContext();
  return <p data-testid="probe">{`${data === null ? 'null' : 'data'}|${error ?? 'none'}`}</p>;
}

const tree = () => (
  <GitlabProvider>
    <Probe />
    <p>sibling content</p>
  </GitlabProvider>
);

const realFetch = global.fetch;
afterEach(() => {
  global.fetch = realFetch;
});

it('hands a 200 payload to a consumer', async () => {
  global.fetch = jest.fn(() => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(PAYLOAD) } as Response)) as unknown as typeof fetch;
  render(tree());
  await waitFor(() => expect(screen.getByTestId('probe')).toHaveTextContent('data|none'));
});

it('a 500 leaves data null, sets error, and the sibling still renders', async () => {
  global.fetch = jest.fn(() => Promise.resolve({ ok: false, status: 500, json: () => Promise.resolve({ error: 'boom' }) } as Response)) as unknown as typeof fetch;
  render(tree());
  await waitFor(() => expect(screen.getByTestId('probe')).toHaveTextContent('null|boom'));
  expect(screen.getByText('sibling content')).toBeInTheDocument();
});

it('a network error leaves data null, sets error, and the sibling still renders', async () => {
  global.fetch = jest.fn(() => Promise.reject(new Error('network down'))) as unknown as typeof fetch;
  render(tree());
  await waitFor(() => expect(screen.getByTestId('probe')).toHaveTextContent('null|network down'));
  expect(screen.getByText('sibling content')).toBeInTheDocument();
});

it('throws outside the provider', () => {
  const spy = jest.spyOn(console, 'error').mockImplementation(() => {});
  expect(() => render(<Probe />)).toThrow('useGitlabContext must be used inside <GitlabProvider>');
  spy.mockRestore();
});

/**
 * An API one release older than the client (a rebuilt client against a stack not yet rebuilt, or the reverse mid-`docker:sync`) sends no `review` on an
 * MR and no `repos` on a project view. Every review reader types `review` as `GitlabReview | null`, and `reviewState` dereferences it, so a missing one must
 * land as `null`, or one MR chip throws and takes the whole Jira section with it (/ui-verify, 2026-11-13). `repos` lands as `[]`: no candidates, no button.
 */
it('normalises an MR without `review` to null and a project view without `repos` to []', async () => {
  const old = {
    status: STATUS,
    jiraProjects: { PAY: [{ path: 'g/p', repo: 'p', polledAt: null, capped: false, failed: false }] },
    mrs: [{ project: 'g/p', iid: 1, state: 'opened', keys: ['PAY-1'] }]
  };
  global.fetch = jest.fn(() => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(old) } as Response)) as unknown as typeof fetch;
  let seen: GitlabPayload | null = null;
  function Grab() {
    seen = useGitlabContext().data;
    return null;
  }
  render(
    <GitlabProvider>
      <Grab />
    </GitlabProvider>
  );
  await waitFor(() => expect(seen).not.toBeNull());
  const got = seen as unknown as GitlabPayload;
  expect(got.mrs[0].review).toBeNull();
  expect(got.jiraProjects.PAY[0].repos).toEqual([]);
});

/**
 * The interval card over the real provider (#1025, `useTrackers.saveInterval`'s #884 rule): a status re-read that fails keeps the payload held, so without the
 * confirmed value in it the pill showed the interval from before the save, and picking that one again was dropped as "no change" while the server ran the new.
 */
describe('the GitLab interval when the re-read after a save fails', () => {
  type Reply = Response | Promise<Response>;
  const reply = (status: number, body: unknown): Response => ({ ok: status < 400, status, json: () => Promise.resolve(body) }) as Response;
  const stored = (interval: GitlabStatus['interval']): Response => reply(200, { ...PAYLOAD, status: { ...STATUS, interval } });
  let reads: (() => Reply)[];
  let write: () => Reply;
  let posted: string[];

  beforeEach(() => {
    reads = [];
    posted = [];
    write = () => reply(200, {});
    // Each status read takes the next answer in line; with none left the server is down.
    global.fetch = jest.fn((url: string, init?: RequestInit) => {
      if (url === '/api/gitlab/sync') {
        posted.push((JSON.parse(String(init?.body)) as { interval: string }).interval);
        return Promise.resolve().then(write);
      }
      return Promise.resolve().then(reads.shift() ?? (() => reply(503, { error: 'down' })));
    }) as unknown as typeof fetch;
  });

  const option = (name: string): HTMLElement => within(screen.getByRole('group', { name: 'Sync interval' })).getByRole('button', { name });
  async function open(): Promise<void> {
    reads.unshift(() => stored('1m'));
    render(
      <GitlabProvider>
        <GitlabSyncGroup />
      </GitlabProvider>
    );
    await screen.findByRole('group', { name: 'Sync interval' });
  }
  async function pick(name: string): Promise<void> {
    await userEvent.click(option(name));
    await waitFor(() => expect(option(name)).toBeEnabled());
  }

  it('draws the interval the server confirmed, and the old one can be picked again', async () => {
    await open();
    await pick('5m');
    expect(option('5m')).toHaveAttribute('aria-pressed', 'true');
    await pick('1m');
    expect(posted).toEqual(['5m', '1m']);
    expect(option('1m')).toHaveAttribute('aria-pressed', 'true');
  });

  it('is not undone by a read that was asked before the save and lands after it', async () => {
    await open();
    let land: (r: Response) => void = () => undefined;
    reads.push(() => new Promise<Response>((resolve) => (land = resolve)));
    await act(async () => {
      window.dispatchEvent(new Event('focus'));
    });
    await userEvent.click(option('5m'));
    await act(async () => land(stored('1m')));
    await waitFor(() => expect(option('5m')).toBeEnabled());
    expect(option('5m')).toHaveAttribute('aria-pressed', 'true');
  });

  it('a later answer still wins over the confirmed value', async () => {
    await open();
    reads.push(() => stored('15s'));
    await pick('5m');
    expect(option('15s')).toHaveAttribute('aria-pressed', 'true');
  });

  it('after a write with no answer, a pick of the drawn value is sent: the write may have landed', async () => {
    write = () => Promise.reject(new Error('Failed to fetch'));
    await open();
    await pick('5m');
    expect(await screen.findByText('could not save — Failed to fetch')).toBeInTheDocument();
    expect(option('1m')).toHaveAttribute('aria-pressed', 'true');
    write = () => reply(200, {});
    await pick('1m');
    expect(posted).toEqual(['5m', '1m']);
    expect(screen.queryByText('could not save — Failed to fetch')).toBeNull();
    // Nothing is wrong any more, so the drawn value is "no change" again.
    await userEvent.click(option('1m'));
    expect(posted).toHaveLength(2);
  });
});

/**
 * The entrance's field tables (#885). Each starts from a complete object typed as the payload, removes one field, and reads the rest through the real provider
 * and then through every derivation the Jira surfaces and the Sources row draw from it. The answer is one of three, and never a throw from a reader: the value
 * a field added after the route shipped is given (an older API leaves it out, and the value already means "not read yet"), `malformed` for a field the route
 * always had and a reader dereferences, or the reason its absence is harmless. `Record<keyof …>` over the type is the guard: a field added to `GitlabMr`,
 * `GitlabProjectView` or `GitlabStatus` does not compile here until it has an answer, which is the step `changes` skipped (#660 added it, the defaults did not
 * learn it, and `changesPhrase(undefined)` threw in the Delivery pane).
 */
describe('a payload one field short', () => {
  type Answer = 'malformed' | { value: unknown } | { reads: string };
  const now = Date.now();

  const MR: GitlabMr = {
    project: 'g/p',
    iid: 7,
    title: 'PAY-1 | refunds',
    webUrl: 'https://gitlab.example.test/g/p/-/merge_requests/7',
    state: 'opened',
    draft: false,
    sourceBranch: 'pay-1-refunds',
    targetBranch: 'develop',
    createdAt: daysAgoStamp(3),
    updatedAt: daysAgoStamp(1),
    mergedAt: null,
    headSha: 'abc123',
    pipeline: 'success',
    keys: ['PAY-1'],
    review: {
      open: 2,
      resolved: 1,
      worst: null,
      bySeverity: { critical: 0, major: 0, minor: 0, trivial: 0, other: 2 },
      triggeredAt: daysAgoStamp(2),
      landedAt: daysAgoStamp(2),
      commitsSince: 0,
      capped: false,
      readAt: daysAgoStamp(0),
      failed: false
    },
    changes: { files: 3, capped: false }
  };
  const VIEW: GitlabProjectView = { path: 'g/p', repo: 'p', polledAt: daysAgoStamp(0), capped: false, failed: false, repos: ['/r/p'] };
  const ISSUE: JiraIssue = {
    key: 'PAY-1',
    id: '1',
    url: 'https://acme.atlassian.net/browse/PAY-1',
    summary: 'Refunds',
    project: { key: 'PAY', name: 'Payments' },
    type: { name: 'Task', level: 0, subtask: false },
    status: { name: 'Done', category: 'done' },
    priority: null,
    assignee: null,
    reporter: null,
    parent: null,
    subtasks: 0,
    labels: [],
    sprint: null,
    created: daysAgoStamp(9),
    updated: daysAgoStamp(1),
    resolved: null
  };

  /** The payload as a consumer of the shell's provider holds it: the data, or the read's error. */
  async function read(body: unknown): Promise<{ data: GitlabPayload | null; error: string | null }> {
    global.fetch = jest.fn(() => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(body) } as Response)) as unknown as typeof fetch;
    let seen: { data: GitlabPayload | null; error: string | null } = { data: null, error: null };
    function Grab() {
      const { data, error } = useGitlabContext();
      seen = { data, error };
      return null;
    }
    const view = render(
      <GitlabProvider>
        <Grab />
      </GitlabProvider>
    );
    await waitFor(() => expect(seen.data ?? seen.error).not.toBeNull());
    view.unmount();
    return seen;
  }

  /**
   * The exported derivations the surfaces draw from the payload, run for their throw alone: what each one says is pinned by its own suite. `pollAge` stands for
   * the Delivery pane's own `stepWords`, which is private and hands it the created and merged stamps.
   */
  function draw(payload: GitlabPayload): void {
    const index = deliveryIndex(payload);
    deliveryShown(payload);
    ticketDelivery(ISSUE, index);
    bandDelivery([ISSUE], index, now);
    deliveryTargets(payload.mrs);
    gitlabTone(payload.status, now);
    // Mapped by the Sources row, one element per line, so "no answer" is a throw there.
    expect(gitlabLines(payload.status, now)).toEqual(expect.any(Array));
    for (const mr of payload.mrs) {
      mrRepo(mr, index);
      pollAge(mr.createdAt, now);
      if (mr.mergedAt !== null) pollAge(mr.mergedAt, now);
      deliveryLook(mr, now);
      deliveryNext(mr, now, undefined);
      reviewRowText(mr.review, now);
      reviewChangesBlock(mr);
      changesPhrase(mr.changes);
      ignoreHolds({ pipeline: { status: 'failed', sha: 'abc123', updatedAt: MR.updatedAt } }, mr, now);
    }
  }

  const without = (whole: object, key: string): Record<string, unknown> => Object.fromEntries(Object.entries(whole).filter(([k]) => k !== key));

  async function check(body: unknown, expected: Answer, field: (p: GitlabPayload) => unknown): Promise<void> {
    const { data, error } = await read(body);
    if (expected === 'malformed') {
      expect(data).toBeNull();
      expect(error).toBe('unexpected /api/gitlab response');
      return;
    }
    expect(error).toBeNull();
    const got = data as GitlabPayload;
    expect(() => draw(got)).not.toThrow();
    if ('value' in expected) expect(field(got)).toEqual(expected.value);
    else expect(field(got)).toBeUndefined();
  }

  it('a complete payload is handed on as it was sent, and draws', async () => {
    const whole: GitlabPayload = { status: STATUS, jiraProjects: { PAY: [VIEW] }, mrs: [MR] };
    const { data } = await read(whole);
    expect(data).toEqual(whole);
    expect(() => draw(whole)).not.toThrow();
  });

  const MR_WITHOUT: Record<keyof GitlabMr, Answer> = {
    project: 'malformed',
    iid: { reads: 'printed, never dereferenced' },
    title: { reads: 'printed, never dereferenced' },
    webUrl: { reads: 'an href, and an absent one is a link that goes nowhere' },
    state: { reads: 'compared; an unknown state draws as open' },
    draft: { reads: 'read as a truth value' },
    sourceBranch: { reads: 'compared and printed, never dereferenced' },
    targetBranch: { reads: 'a grouping key and a printed word' },
    createdAt: { reads: 'parsed; an unparseable stamp draws no age under Pushed and MR open (`stepWords`)' },
    updatedAt: { reads: 'parsed; an unparseable stamp sorts last and draws no age' },
    mergedAt: { reads: 'parsed; an unparseable stamp draws no age under Merged (`stepWords`)' },
    headSha: { value: null },
    pipeline: { reads: 'a switch whose default is "open, no pipeline"' },
    keys: 'malformed',
    review: { value: null },
    changes: { value: null }
  };
  it.each(Object.entries(MR_WITHOUT))('an MR without `%s`', async (key, expected) => {
    const body = { status: STATUS, jiraProjects: { PAY: [VIEW] }, mrs: [without(MR, key)] };
    await check(body, expected, (p) => p.mrs[0][key as keyof GitlabMr]);
  });

  const VIEW_WITHOUT: Record<keyof GitlabProjectView, Answer> = {
    path: { reads: 'a map key; the MR then names its repo by its own project path' },
    repo: { reads: 'printed, and `mrRepo` falls back to the project path' },
    polledAt: { reads: 'parsed; an unparseable stamp draws `not polled yet`' },
    capped: { reads: 'read as a truth value' },
    failed: { reads: 'read as a truth value' },
    repos: { value: [] }
  };
  it.each(Object.entries(VIEW_WITHOUT))('a project view without `%s`', async (key, expected) => {
    const body = { status: STATUS, jiraProjects: { PAY: [without(VIEW, key)] }, mrs: [MR] };
    await check(body, expected, (p) => p.jiraProjects.PAY[0][key as keyof GitlabProjectView]);
  });

  const STATUS_WITHOUT: Record<keyof GitlabStatus, Answer> = {
    state: 'malformed',
    site: { reads: 'read as `site ?? ""`' },
    malformedSite: { reads: 'no surface reads it' },
    user: 'malformed',
    httpStatus: { reads: 'read as `httpStatus ?? "?"`' },
    reason: { reads: 'read as a truth value' },
    armed: { reads: 'read as a truth value' },
    retryAt: { reads: 'parsed; an unparseable stamp is no rate-limit window' },
    mappedRepos: { reads: 'printed, never dereferenced' },
    foundHosts: 'malformed',
    problems: 'malformed',
    interval: { reads: 'an absent one draws no sync card (`GitlabSyncGroup`)' }
  };
  it.each(Object.entries(STATUS_WITHOUT))('a status without `%s`', async (key, expected) => {
    const body = { status: without(STATUS, key), jiraProjects: { PAY: [VIEW] }, mrs: [MR] };
    await check(body, expected, (p) => p.status[key as keyof GitlabStatus]);
  });

  it('an ignored pipeline still holds on an MR an older API sent without `headSha`, judged by `updatedAt`', async () => {
    const { data } = await read({ status: STATUS, jiraProjects: {}, mrs: [without({ ...MR, pipeline: 'failed' }, 'headSha')] });
    const entry = { pipeline: { status: 'failed' as const, sha: 'abc123', updatedAt: MR.updatedAt } };
    expect(ignoreHolds(entry, (data as GitlabPayload).mrs[0], now).pipeline).toBe(true);
  });
});
