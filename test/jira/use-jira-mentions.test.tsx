/**
 * @jest-environment jsdom
 */
import { act, render, screen } from '@testing-library/react';
import '@testing-library/jest-dom';

import { JiraContext } from '../../client/src/hooks/JiraContext';
import { JIRA_STATUS_FLOOR_MS } from '../../client/src/hooks/useJira';
import { JIRA_MENTIONS_DISMISS_MAX, JIRA_MENTIONS_POLL_MS } from '../../shared/types';
import { JIRA_REPLY_REREAD_MS, useJiraMentions } from '../../client/src/hooks/useJiraMentions';
import { TRACKER_FETCH_SLACK_MS } from '../../client/src/hooks/useTrackers';
import { doubtfulWrite, POLL_FETCH_TIMEOUT_MS, UNANSWERED_WRITE } from '../../client/src/lib/http';
import { JIRA_NO_ANSWER } from '../../client/src/lib/jira-config';
import { UNANSWERED_REPLY } from '../../client/src/lib/jira-mentions';
import type { JiraMentionIssue, JiraMentionsPayload, JiraStatusPayload } from '../../shared/types';

/** `useJiraMentions` on the server's clock: one timer at polledAt + the poll + slack, floored; focus refetch; newest read wins; no timer unconfigured. */

const iso = (agoMs: number): string => new Date(Date.now() - agoMs).toISOString();

function payload(over: Partial<Extract<JiraMentionsPayload, { configured: true }>> = {}): JiraMentionsPayload {
  return { configured: true, polledAt: iso(10_000), detail: null, truncated: false, retryAt: null, window: 30, me: 'Ada', issues: [], dismissed: [], ...over };
}

const res = (body: unknown, status = 200) => Promise.resolve({ ok: status < 400, status, json: () => Promise.resolve(body) } as Response);

function deferred() {
  let resolve!: (r: Response) => void;
  const promise = new Promise<Response>((r) => (resolve = r));
  return { promise, resolve };
}

/** A GET that never answers until its `signal` aborts — what a fetch does on a dropped link, given the poll's deadline (#758). */
function hungUntilAborted(_url: string, init?: RequestInit): Promise<Response> {
  return new Promise((_, reject) => {
    init?.signal?.addEventListener('abort', () => reject(init.signal?.reason));
  });
}

let fetchMock: jest.Mock;
let last: ReturnType<typeof useJiraMentions>;
let access: JiraStatusPayload['access'] = 'ok';
let statusReload: jest.Mock;
let enabled = true;
// The status payload's `mentions.polledAt` (the shell's view of the same cache); null = no mentions slice.
let statusPolled: string | null = null;

function Probe() {
  last = useJiraMentions({ enabled });
  const d = last.data;
  return <span data-testid="p">{`${d === null ? 'none' : d.configured ? `ok:${d.me}` : 'off'}|${last.checking}|${last.error?.message ?? ''}`}</span>;
}

const tree = () => (
  <JiraContext.Provider value={{
      data: { access, mentions: statusPolled === null ? null : { polledAt: statusPolled, count: 0, detail: null } } as unknown as JiraStatusPayload,
      loading: false,
      error: false,
      reload: statusReload
    }}>
    <Probe />
  </JiraContext.Provider>
);

async function flush(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}
async function advance(ms: number): Promise<void> {
  await act(async () => {
    jest.advanceTimersByTime(ms);
  });
  await flush();
}
const posts = (): [string, { body: string }][] => fetchMock.mock.calls.filter(([, init]) => init?.method !== undefined);
const calls = (): number => fetchMock.mock.calls.filter(([u, init]) => u === '/api/jira/mentions' && init?.method === undefined).length;

beforeEach(() => {
  // `queueMicrotask` stays real: React 19 schedules its own work through it, and a faked one is counted by `jest.getTimerCount()` beside the hook's timers.
  jest.useFakeTimers({ doNotFake: ['queueMicrotask'] });
  access = 'ok';
  enabled = true;
  statusPolled = null;
  statusReload = jest.fn();
  fetchMock = jest.fn(() => res(payload()));
  global.fetch = fetchMock as unknown as typeof fetch;
});
afterEach(() => jest.useRealTimers());

describe('useJiraMentions', () => {
  it('aborts a read with no answer in POLL_FETCH_TIMEOUT_MS, raises error, and reads again at the floor (#758)', async () => {
    fetchMock.mockImplementation(hungUntilAborted);
    render(tree());
    await flush();
    expect(calls()).toBe(1);
    // Before #758 the timer was set only once a read settled, so this read hanging was the end of the poll — and of the 15 s draft re-read with it.
    await advance(POLL_FETCH_TIMEOUT_MS - 1);
    expect(last.error).toBeNull();
    await advance(1);
    expect((fetchMock.mock.calls[0][1] as RequestInit).signal?.aborted).toBe(true);
    expect(last.error).not.toBeNull();
    fetchMock.mockImplementation(() => res(payload()));
    await advance(JIRA_STATUS_FLOOR_MS - 1);
    expect(calls()).toBe(1);
    await advance(1);
    expect(calls()).toBe(2);
    expect(last.error).toBeNull();
    expect(screen.getByTestId('p')).toHaveTextContent('ok:Ada');
  });

  it('reads once on mount and aims the next read at polledAt + the poll + the slack', async () => {
    render(tree());
    await flush();
    expect(calls()).toBe(1);
    // polled 10 s ago: 170 s to go, then the slack.
    const due = 170_000 + TRACKER_FETCH_SLACK_MS;
    await advance(due - 1);
    expect(calls()).toBe(1);
    await advance(1);
    expect(calls()).toBe(2);
  });

  it('arms no timer while unconfigured', async () => {
    fetchMock.mockImplementation(() => res({ configured: false, detail: null }));
    render(tree());
    await flush();
    expect(screen.getByTestId('p')).toHaveTextContent('off');
    expect(jest.getTimerCount()).toBe(0);
  });

  it('floors a near deadline at JIRA_STATUS_FLOOR_MS, not at the slack', async () => {
    fetchMock.mockImplementation(() => res(payload({ polledAt: iso(179_000) })));
    render(tree());
    await flush();
    await advance(TRACKER_FETCH_SLACK_MS + 1_000);
    expect(calls()).toBe(1);
    await advance(JIRA_STATUS_FLOOR_MS - TRACKER_FETCH_SLACK_MS - 1_000);
    expect(calls()).toBe(2);
  });

  it('refetches on focus and keeps one timer', async () => {
    render(tree());
    await flush();
    await act(async () => {
      window.dispatchEvent(new Event('focus'));
    });
    await flush();
    expect(calls()).toBe(2);
    expect(jest.getTimerCount()).toBe(1);
  });

  it('lets a slower first read answer after a faster second without overwriting it', async () => {
    const first = deferred();
    const second = deferred();
    fetchMock.mockReset();
    fetchMock.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    render(tree());
    await act(async () => {
      window.dispatchEvent(new Event('focus'));
    });
    await act(async () => {
      second.resolve({ ok: true, status: 200, json: () => Promise.resolve(payload({ me: 'new' })) } as Response);
    });
    await flush();
    await act(async () => {
      first.resolve({ ok: true, status: 200, json: () => Promise.resolve(payload({ me: 'old' })) } as Response);
    });
    await flush();
    expect(screen.getByTestId('p')).toHaveTextContent('ok:new');
    expect(jest.getTimerCount()).toBe(1);
  });

  it('reads the floor for a cache that was never stamped', async () => {
    fetchMock.mockImplementation(() => res(payload({ polledAt: null })));
    render(tree());
    await flush();
    await advance(JIRA_STATUS_FLOOR_MS - 1);
    expect(calls()).toBe(1);
    await advance(1);
    expect(calls()).toBe(2);
  });

  // The header's other half of "newest read wins": a POST's answer takes a sequence number, so a GET that was already out when the write was sent cannot
  // land over the write's newer answer when it finally settles.
  it('lets a write that settles first retire a read that was in flight before it', async () => {
    render(tree());
    await flush();
    const stale = deferred();
    fetchMock.mockImplementation((u: string, init?: RequestInit) =>
      init?.method === undefined ? stale.promise : u === '/api/jira/mentions/dismiss' ? res(payload({ me: 'dismissed' })) : res(payload())
    );
    await act(async () => {
      window.dispatchEvent(new Event('focus'));
    });
    expect(calls()).toBe(2);
    await act(async () => {
      await last.dismiss('PAY-1', ['10']);
    });
    expect(screen.getByTestId('p')).toHaveTextContent('ok:dismissed');
    await act(async () => {
      stale.resolve({ ok: true, status: 200, json: () => Promise.resolve(payload({ me: 'stale' })) } as Response);
    });
    await flush();
    expect(screen.getByTestId('p')).toHaveTextContent('ok:dismissed');
    expect(jest.getTimerCount()).toBe(1);
  });

  it('keeps the last answer on a failed read, raises error and retries at the floor', async () => {
    render(tree());
    await flush();
    fetchMock.mockImplementation(() => res({ error: 'x' }, 500));
    await act(async () => {
      window.dispatchEvent(new Event('focus'));
    });
    await flush();
    expect(screen.getByTestId('p')).toHaveTextContent('ok:Ada');
    expect(last.error).not.toBeNull();
    await advance(JIRA_STATUS_FLOOR_MS);
    expect(calls()).toBe(3);
  });

  it('checking is true before the first stamp and false once blocked by access or retryAt', async () => {
    fetchMock.mockImplementation(() => res(payload({ polledAt: null })));
    const { rerender } = render(tree());
    await flush();
    expect(last.checking).toBe(true);
    access = 'unauthorized';
    rerender(tree());
    expect(last.checking).toBe(false);
    access = 'ok';
    fetchMock.mockImplementation(() => res(payload({ polledAt: null, retryAt: iso(-60_000) })));
    await act(async () => {
      window.dispatchEvent(new Event('focus'));
    });
    await flush();
    expect(last.checking).toBe(false);
  });

  it('sweep posts, is checking meanwhile, and replaces data with the answer', async () => {
    render(tree());
    await flush();
    const d = deferred();
    fetchMock.mockImplementation((u: string) => (u === '/api/jira/mentions/sweep' ? d.promise : res(payload())));
    let p!: Promise<void>;
    await act(async () => {
      p = last.sweep();
    });
    expect(last.checking).toBe(true);
    await act(async () => {
      d.resolve({ ok: true, status: 200, json: () => Promise.resolve(payload({ me: 'swept' })) } as Response);
      await p;
    });
    expect(last.checking).toBe(false);
    expect(screen.getByTestId('p')).toHaveTextContent('ok:swept');
    const post = fetchMock.mock.calls.find(([u]) => u === '/api/jira/mentions/sweep');
    expect(post?.[1]).toMatchObject({ method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
  });

  it('a 429 sweep surfaces its message and retryAt through error and keeps data', async () => {
    render(tree());
    await flush();
    const until = iso(-60_000);
    fetchMock.mockImplementation(() => res({ error: 'rate limited', retryAt: until }, 429));
    await act(async () => {
      await last.sweep();
    });
    expect(last.error).toEqual({ message: 'rate limited', retryAt: until, status: 429 });
    expect(screen.getByTestId('p')).toHaveTextContent('ok:Ada');
  });

  it('a 409 sweep surfaces its message', async () => {
    render(tree());
    await flush();
    fetchMock.mockImplementation(() => res({ error: 'Jira is not being polled' }, 409));
    await act(async () => {
      await last.sweep();
    });
    expect(last.error?.message).toBe('Jira is not being polled');
    expect(last.error?.retryAt).toBeNull();
  });

  it('dismiss and restore post their bodies and replace data with the answer; a refusal reads its error sentence', async () => {
    render(tree());
    await flush();
    fetchMock.mockImplementation(() => res(payload({ me: 'dismissed' })));
    await act(async () => {
      await last.dismiss('PAY-1', ['10', '11']);
    });
    expect(JSON.parse(fetchMock.mock.calls.at(-1)?.[1].body)).toEqual({ key: 'PAY-1', commentIds: ['10', '11'] });
    expect(fetchMock.mock.calls.at(-1)?.[0]).toBe('/api/jira/mentions/dismiss');
    expect(screen.getByTestId('p')).toHaveTextContent('ok:dismissed');
    fetchMock.mockImplementation(() => res(payload({ me: 'restored' })));
    await act(async () => {
      await last.restore('PAY-1');
    });
    expect(JSON.parse(fetchMock.mock.calls.at(-1)?.[1].body)).toEqual({ key: 'PAY-1' });
    expect(screen.getByTestId('p')).toHaveTextContent('ok:restored');
    fetchMock.mockImplementation(() => res({ error: 'could not save — nothing changed' }, 500));
    await act(async () => {
      await last.restore('PAY-1');
    });
    expect(last.error?.message).toBe('could not save — nothing changed');
  });

  describe('dismiss in groups the server accepts (#881)', () => {
    const ids = (n: number): string[] => Array.from({ length: n }, (_, i) => String(i + 1));
    const bodies = (): { key: string; commentIds: string[] }[] =>
      fetchMock.mock.calls.filter(([u]) => u === '/api/jira/mentions/dismiss').map(([, init]) => JSON.parse(init.body));

    it.each([
      [50, [50]],
      [51, [50, 1]]
    ])('%i ids go out as requests of %j, every id once and in order', async (n, sizes) => {
      render(tree());
      await flush();
      let outcome: unknown;
      await act(async () => {
        outcome = await last.dismiss('PAY-1', ids(n));
      });
      expect(outcome).toEqual({ ok: true });
      expect(bodies().map((b) => b.commentIds.length)).toEqual(sizes);
      expect(bodies().flatMap((b) => b.commentIds)).toEqual(ids(n));
      expect(bodies().every((b) => b.key === 'PAY-1')).toBe(true);
    });

    it('waits for one group before the next, and a second dismiss meanwhile sends nothing', async () => {
      render(tree());
      await flush();
      const d = deferred();
      fetchMock.mockImplementation(() => d.promise);
      let first!: Promise<unknown>;
      let second!: Promise<unknown>;
      await act(async () => {
        first = last.dismiss('PAY-1', ids(51));
        second = last.dismiss('PAY-1', ids(51));
      });
      expect(bodies()).toHaveLength(1);
      await act(async () => {
        d.resolve((await res(payload())) as unknown as Response);
        await first;
        await second;
      });
      expect(bodies()).toHaveLength(2);
    });

    it('a refused second group of three stops the third, returns the refusal and keeps the first group’s answer on screen', async () => {
      render(tree());
      await flush();
      let n = 0;
      fetchMock.mockImplementation(() => (++n === 2 ? res({ error: 'not an open mention' }, 400) : res(payload({ me: `group ${n}` }))));
      let outcome: unknown;
      await act(async () => {
        outcome = await last.dismiss('PAY-1', ids(2 * JIRA_MENTIONS_DISMISS_MAX + 1));
      });
      expect(outcome).toEqual({ ok: false, message: 'not an open mention' });
      expect(bodies()).toHaveLength(2);
      expect(screen.getByTestId('p')).toHaveTextContent('ok:group 1');
      expect(last.error?.message).toBe('not an open mention');
    });
  });

  it('a successful write re-reads the shell status, so the rail and popover counts follow the page; a refused one does not', async () => {
    render(tree());
    await flush();
    expect(statusReload).not.toHaveBeenCalled();
    fetchMock.mockImplementation(() => res(payload({ me: 'dismissed' })));
    await act(async () => {
      await last.dismiss('PAY-1', ['10']);
    });
    expect(statusReload).toHaveBeenCalledTimes(1);
    await act(async () => {
      await last.restore('PAY-1');
    });
    await act(async () => {
      await last.sweep();
    });
    expect(statusReload).toHaveBeenCalledTimes(3);
    fetchMock.mockImplementation(() => res({ error: 'nope' }, 400));
    await act(async () => {
      await last.dismiss('PAY-1', ['10']);
    });
    expect(statusReload).toHaveBeenCalledTimes(3);
  });

  it('ignores a second dismiss or restore for a key whose write is still out', async () => {
    render(tree());
    await flush();
    const d = deferred();
    fetchMock.mockImplementation(() => d.promise);
    let both!: Promise<unknown[]>;
    await act(async () => {
      both = Promise.all([last.dismiss('PAY-1', ['10']), last.dismiss('PAY-1', ['10'])]);
    });
    expect(posts()).toHaveLength(1);
    await act(async () => {
      d.resolve(await res(payload()));
      expect(await both).toEqual([{ ok: true }, { ok: true }]);
    });
    expect(posts()).toHaveLength(1);
    fetchMock.mockImplementation(() => res(payload()));
    await act(async () => {
      await last.dismiss('PAY-1', ['10']);
    });
    expect(posts()).toHaveLength(2);
    const r = deferred();
    fetchMock.mockImplementation(() => r.promise);
    await act(async () => {
      both = Promise.all([last.restore('PAY-1'), last.restore('PAY-1')]);
    });
    await act(async () => {
      r.resolve(await res(payload()));
      expect(await both).toEqual([{ ok: true }, { ok: true }]);
    });
    expect(posts()).toHaveLength(3);
  });

  describe('the writes of one ticket, one at a time (#1141)', () => {
    /** Answers each POST by hand, in the order they went out; every GET answers at once. */
    function held(): ReturnType<typeof deferred>[] {
      const out: ReturnType<typeof deferred>[] = [];
      fetchMock.mockImplementation((_u: string, init?: RequestInit) => {
        if (init?.method === undefined) return res(payload());
        const d = deferred();
        out.push(d);
        return d.promise;
      });
      return out;
    }
    async function settle(d: ReturnType<typeof deferred>, body: unknown, status = 200): Promise<void> {
      await act(async () => {
        d.resolve(await res(body, status));
      });
      await flush();
    }
    const sent = (): unknown[] => posts().map(([u, init]) => [(u as string).replace('/api/jira/mentions/', ''), JSON.parse(init.body).commentIds ?? null]);

    it('a second dismiss of the same ids joins the first: one POST, and both resolve its refusal', async () => {
      render(tree());
      await flush();
      const out = held();
      let both!: Promise<unknown[]>;
      await act(async () => {
        both = Promise.all([last.dismiss('PAY-1', ['10', '11']), last.dismiss('PAY-1', ['11'])]);
      });
      await settle(out[0], { error: 'nope' }, 400);
      expect(await both).toEqual([
        { ok: false, message: 'nope' },
        { ok: false, message: 'nope' }
      ]);
      expect(posts()).toHaveLength(1);
    });

    it.each([
      ['landed', 200],
      ['was refused', 400]
    ])('a dismiss pressed while a discard is out is sent once the discard %s, and resolves with its own outcome', async (_name, status) => {
      render(tree());
      await flush();
      const out = held();
      let discard!: Promise<unknown>;
      let dismiss!: Promise<unknown>;
      await act(async () => {
        discard = last.discardDraft('PAY-1');
        dismiss = last.dismiss('PAY-1', ['10']);
      });
      expect(sent()).toEqual([['draft/discard', null]]);
      await settle(out[0], status === 200 ? payload() : { error: 'no draft' }, status);
      expect(await discard).toEqual(status === 200 ? { ok: true } : { ok: false, message: 'no draft' });
      expect(sent()).toEqual([['draft/discard', null], ['dismiss', ['10']]]);
      await settle(out[1], { error: 'not an open mention' }, 400);
      expect(await dismiss).toEqual({ ok: false, message: 'not an open mention' });
      expect(posts()).toHaveLength(2);
    });

    it.each([
      ['landed', 200, ['11']],
      ['was refused', 400, ['10', '11']]
    ])('a dismiss with an id more than the one out waits, and after that one %s (%i) sends %j', async (_name, status, ids) => {
      render(tree());
      await flush();
      const out = held();
      await act(async () => {
        void last.dismiss('PAY-1', ['10']);
        void last.dismiss('PAY-1', ['10', '11']);
      });
      expect(sent()).toEqual([['dismiss', ['10']]]);
      await settle(out[0], status === 200 ? payload() : { error: 'nope' }, status);
      expect(sent()).toEqual([['dismiss', ['10']], ['dismiss', ids]]);
      await settle(out[1], payload());
    });

    it('a dismiss whose ids have all landed by its turn sends nothing and is ok; one behind a restore sends them again', async () => {
      render(tree());
      await flush();
      const out = held();
      let third!: Promise<unknown>;
      await act(async () => {
        void last.dismiss('PAY-1', ['10']);
        void last.dismiss('PAY-1', ['11']);
        third = last.dismiss('PAY-1', ['10']);
      });
      await settle(out[0], payload());
      await settle(out[1], payload());
      expect(await third).toEqual({ ok: true });
      expect(sent()).toEqual([['dismiss', ['10']], ['dismiss', ['11']]]);
      await act(async () => {
        void last.dismiss('PAY-1', ['10']);
        void last.restore('PAY-1');
        void last.dismiss('PAY-1', ['10']);
      });
      for (const n of [2, 3, 4]) await settle(out[n], payload());
      expect(sent().slice(2)).toEqual([['dismiss', ['10']], ['restore', null], ['dismiss', ['10']]]);
    });

    // Another tab's restore reaches this one only through a read, so what landed BEFORE the press says nothing about the ids the press names: the page
    // showed them open. Only a dismiss that lands while this one waits makes it redundant.
    it('a dismiss pressed after its ids landed sends them again, though the queue is still busy', async () => {
      render(tree());
      await flush();
      const out = held();
      await act(async () => {
        void last.dismiss('PAY-1', ['10']);
        void last.discardDraft('PAY-1');
      });
      await settle(out[0], payload());
      let again!: Promise<unknown>;
      await act(async () => {
        again = last.dismiss('PAY-1', ['10']);
      });
      await settle(out[1], payload());
      expect(posts()).toHaveLength(3);
      expect(sent()[2]).toEqual(['dismiss', ['10']]);
      await settle(out[2], payload());
      expect(await again).toEqual({ ok: true });
    });

    it('two tickets never wait for each other', async () => {
      render(tree());
      await flush();
      const out = held();
      await act(async () => {
        void last.dismiss('PAY-1', ['10']);
        void last.dismiss('PAY-2', ['20']);
      });
      expect(sent()).toEqual([['dismiss', ['10']], ['dismiss', ['20']]]);
      for (const d of out) await settle(d, payload());
    });
  });

  describe('a write nobody can vouch for (#1141)', () => {
    /** Each POST fails `fail`'s way; each GET answers with a name the probe shows. */
    function answering(fail: () => Promise<Response>): void {
      fetchMock.mockImplementation((_u: string, init?: RequestInit) => (init?.method === undefined ? res(payload({ me: 'Reread' })) : fail()));
    }
    const dropped = (): Promise<Response> => Promise.reject(new TypeError('Failed to fetch'));

    it('a dropped dismiss says the change may be saved, reads again once, and keeps saying it until the read after that one', async () => {
      render(tree());
      await flush();
      answering(dropped);
      let outcome: unknown;
      await act(async () => {
        outcome = await last.dismiss('PAY-1', ['10']);
      });
      await flush();
      expect(outcome).toEqual({ ok: false, message: UNANSWERED_WRITE });
      expect(calls()).toBe(2);
      expect(statusReload).toHaveBeenCalledTimes(1);
      expect(screen.getByTestId('p')).toHaveTextContent('ok:Reread');
      expect(last.error?.message).toBe(UNANSWERED_WRITE);
      await advance(170_000 + TRACKER_FETCH_SLACK_MS);
      expect(calls()).toBe(3);
      expect(last.error).toBeNull();
      expect(posts()).toHaveLength(1);
    });

    it('keeps the sentence when the re-read fails too, and drops it on the next good read', async () => {
      render(tree());
      await flush();
      fetchMock.mockImplementation(dropped);
      await act(async () => {
        await last.restore('PAY-1');
      });
      await flush();
      expect(calls()).toBe(2);
      expect(last.error?.message).toBe(UNANSWERED_WRITE);
      answering(dropped);
      await advance(JIRA_STATUS_FLOOR_MS);
      expect(calls()).toBe(3);
      expect(last.error).toBeNull();
    });

    it.each([
      ['a bare 500', () => res(null, 500), doubtfulWrite(500), 2],
      ['a 502 with the server’s sentence', () => res({ error: 'the store is down' }, 502), 'the store is down', 2],
      ['a 200 that is not a payload', () => res({ nope: true }), UNANSWERED_WRITE, 2],
      ['a 400', () => res({ error: 'nope' }, 400), 'nope', 1]
    ])('%s', async (_name, fail, message, reads) => {
      render(tree());
      await flush();
      answering(fail);
      let outcome: unknown;
      await act(async () => {
        outcome = await last.discardDraft('PAY-1');
      });
      await flush();
      expect(outcome).toEqual({ ok: false, message });
      expect(last.error?.message).toBe(message);
      expect(calls()).toBe(reads);
      expect(statusReload).toHaveBeenCalledTimes(reads - 1);
    });

    it('a refusal or a landed write after it replaces the sentence for good', async () => {
      render(tree());
      await flush();
      const get = deferred();
      fetchMock.mockImplementation((_u: string, init?: RequestInit) => (init?.method === undefined ? get.promise : dropped()));
      await act(async () => {
        await last.dismiss('PAY-1', ['10']);
      });
      fetchMock.mockImplementation(() => res(payload({ me: 'landed' })));
      await act(async () => {
        await last.dismiss('PAY-1', ['10']);
      });
      expect(last.error).toBeNull();
      await act(async () => {
        window.dispatchEvent(new Event('focus'));
      });
      await flush();
      expect(last.error).toBeNull();
    });

    it('an unanswered reply says the reply may have posted, and an unanswered sweep says only that no answer came', async () => {
      render(tree());
      await flush();
      answering(dropped);
      let outcome: unknown;
      await act(async () => {
        outcome = await last.postReply('PAY-1', 'Thanks');
      });
      await flush();
      expect(outcome).toEqual({ ok: false, message: UNANSWERED_REPLY });
      expect(UNANSWERED_REPLY).toBe('the server did not answer — the reply may have posted; check the thread before posting again');
      expect(calls()).toBe(2);
      await act(async () => {
        await last.sweep();
      });
      await flush();
      expect(last.error?.message).toBe(JIRA_NO_ANSWER);
      expect(calls()).toBe(3);
    });
  });

  it('dismiss and restore resolve their own outcome — ok, or the refusal sentence — so a caller over the band can say it; they never reject', async () => {
    render(tree());
    await flush();
    fetchMock.mockImplementation(() => res(payload({ me: 'dismissed' })));
    let outcome: unknown;
    await act(async () => {
      outcome = await last.dismiss('PAY-1', ['10']);
    });
    expect(outcome).toEqual({ ok: true });
    fetchMock.mockImplementation(() => res({ error: '10 is not an open mention on PAY-1' }, 400));
    await act(async () => {
      outcome = await last.dismiss('PAY-1', ['10']);
    });
    expect(outcome).toEqual({ ok: false, message: '10 is not an open mention on PAY-1' });
    // The band's half is unchanged: the refusal is still the hook's `error`, and the last good answer stays.
    expect(last.error?.message).toBe('10 is not an open mention on PAY-1');
    expect(screen.getByTestId('p')).toHaveTextContent('ok:dismissed');
    fetchMock.mockImplementation(() => res({ error: 'could not save — nothing changed' }, 500));
    await act(async () => {
      outcome = await last.restore('PAY-1');
    });
    expect(outcome).toEqual({ ok: false, message: 'could not save — nothing changed' });
  });
  const issueRow = { key: 'PAY-1', summary: 's', type: { name: 'Bug', level: 0, subtask: false }, status: { name: 'To Do', category: 'new' }, boards: [], mentions: [], draft: null, session: null };

  it('postReply: a 200 replaces data (the ticket gone) and resolves ok with the posted comment', async () => {
    fetchMock.mockImplementation((u: string, init?: RequestInit) => res(init?.method === undefined ? payload({ issues: [issueRow] as never }) : { ...payload({ me: 'posted' }), posted: { id: '5', url: 'https://x/5' } }));
    render(tree());
    await flush();
    let out: unknown;
    await act(async () => {
      out = await last.postReply('PAY-1', 'Thanks');
    });
    expect(out).toEqual({ ok: true, posted: { id: '5', url: 'https://x/5' } });
    expect(screen.getByTestId('p')).toHaveTextContent('ok:posted');
    expect(statusReload).toHaveBeenCalled();
  });

  it('postReply: a 409 resolves { ok: false, message } with data unchanged and error set', async () => {
    render(tree());
    await flush();
    fetchMock.mockImplementation(() => res({ error: 'a reply to PAY-1 is already being posted' }, 409));
    let out: unknown;
    await act(async () => {
      out = await last.postReply('PAY-1', 'Thanks');
    });
    expect(out).toEqual({ ok: false, message: 'a reply to PAY-1 is already being posted' });
    expect(last.error?.message).toBe('a reply to PAY-1 is already being posted');
    expect(screen.getByTestId('p')).toHaveTextContent('ok:Ada');
  });

  it('postReply: a 503 rate-limit answer carries its retryAt into error', async () => {
    render(tree());
    await flush();
    const until = new Date(Date.now() + 60_000).toISOString();
    fetchMock.mockImplementation(() => res({ error: 'Jira asked to wait', retryAt: until }, 503));
    await act(async () => {
      await last.postReply('PAY-1', 'Thanks');
    });
    expect(last.error).toMatchObject({ message: 'Jira asked to wait', retryAt: until, status: 503 });
  });

  it('postReply: two calls for one key while the first is out send ONE request and both resolve the same outcome', async () => {
    render(tree());
    await flush();
    const d = deferred();
    fetchMock.mockImplementation(() => d.promise);
    let a: Promise<unknown> = Promise.resolve();
    let b: Promise<unknown> = Promise.resolve();
    await act(async () => {
      a = last.postReply('PAY-1', 'Thanks');
      b = last.postReply('PAY-1', 'Thanks');
    });
    expect(fetchMock.mock.calls.filter(([, init]) => init?.method !== undefined)).toHaveLength(1);
    await act(async () => {
      d.resolve(await res({ error: 'nope' }, 409));
    });
    expect(await a).toEqual({ ok: false, message: 'nope' });
    expect(await b).toEqual({ ok: false, message: 'nope' });
  });

  it('discardDraft posts the key and replaces data with the answer', async () => {
    render(tree());
    await flush();
    fetchMock.mockImplementation(() => res(payload({ me: 'discarded' })));
    await act(async () => {
      await last.discardDraft('PAY-1');
    });
    const [url, init] = fetchMock.mock.calls.at(-1) as [string, RequestInit];
    expect(url).toBe('/api/jira/mentions/draft/discard');
    expect(JSON.parse(init.body as string)).toEqual({ key: 'PAY-1' });
    expect(screen.getByTestId('p')).toHaveTextContent('ok:discarded');
  });

  it('re-reads every 15 s while a shown ticket carries a reply session, and goes back to the server’s clock once none does', async () => {
    // Task 8: the drafting session hands its draft over between two mentions checks, so while any ticket (open or dismissed) has a `session` the ONE timer
    // is aimed at JIRA_REPLY_REREAD_MS instead of the 3-minute clock. It is the same `reload`, so the sequence counter still lets a POST win.
    const issue = (session: JiraMentionIssue['session']): JiraMentionIssue => ({
      key: 'SUP-1',
      summary: 's',
      type: { name: 'Bug', level: 0, subtask: false },
      status: { name: 'Open', category: 'new' },
      boards: [],
      mentions: [],
      draft: null,
      session
    });
    const live = { sessionId: 'sess-1', startedAt: iso(30_000), repo: '/r' };
    fetchMock.mockImplementation(() => res(payload({ dismissed: [issue(live)] })));
    render(tree());
    await flush();
    expect(calls()).toBe(1);
    await advance(JIRA_REPLY_REREAD_MS - 1);
    expect(calls()).toBe(1);
    fetchMock.mockImplementation(() => res(payload({ dismissed: [issue(null)] })));
    await advance(1);
    expect(calls()).toBe(2);
    // No session left: the next read waits for the server's clock again (polled 10 s ago → 170 s + slack).
    await advance(JIRA_REPLY_REREAD_MS);
    expect(calls()).toBe(2);
    await advance(170_000 + TRACKER_FETCH_SLACK_MS - JIRA_REPLY_REREAD_MS);
    expect(calls()).toBe(3);
  });

  it('reads a ticket with no `session` or `draft` field (an older API) as having neither, so the server’s clock stays the clock (#1025)', async () => {
    const older = { key: 'SUP-1', summary: 's', type: { name: 'Bug', level: 0, subtask: false }, status: { name: 'Open', category: 'new' }, boards: [], mentions: [] };
    fetchMock.mockImplementation(() => res(payload({ issues: [older as unknown as JiraMentionIssue], dismissed: [older as unknown as JiraMentionIssue] })));
    render(tree());
    await flush();
    expect(last.data).toMatchObject({ issues: [{ session: null, draft: null }], dismissed: [{ session: null, draft: null }] });
    await advance(170_000 + TRACKER_FETCH_SLACK_MS - 1);
    expect(calls()).toBe(1);
    await advance(1);
    expect(calls()).toBe(2);
  });

  describe('enabled and the status-newer trigger', () => {
    const settle = (ms: number): number => ms + 170_000 + TRACKER_FETCH_SLACK_MS;

    it('makes no read, arms no timer and ignores focus while disabled from mount', async () => {
      enabled = false;
      render(tree());
      await flush();
      await advance(JIRA_STATUS_FLOOR_MS * 3);
      await act(async () => {
        window.dispatchEvent(new Event('focus'));
      });
      await flush();
      expect(calls()).toBe(0);
      expect(jest.getTimerCount()).toBe(0);
    });

    it('stops polling when disabled after the first read, keeps data, and reads once at the false to true edge', async () => {
      const { rerender } = render(tree());
      await flush();
      expect(calls()).toBe(1);
      enabled = false;
      rerender(tree());
      await advance(settle(JIRA_MENTIONS_POLL_MS));
      expect(calls()).toBe(1);
      expect(screen.getByTestId('p')).toHaveTextContent('ok:Ada');
      enabled = true;
      rerender(tree());
      await flush();
      expect(calls()).toBe(2);
    });

    it('re-reads once when the status mentions stamp is strictly later than the payload’s, and not again for the same status', async () => {
      const stamp = iso(60_000);
      fetchMock.mockImplementation(() => res(payload({ polledAt: stamp })));
      const { rerender } = render(tree());
      await flush();
      expect(calls()).toBe(1);
      statusPolled = iso(1_000);
      rerender(tree());
      await flush();
      expect(calls()).toBe(2);
      rerender(tree());
      await flush();
      expect(calls()).toBe(2);
    });

    it('does not re-read for a status stamp equal to or older than the payload’s', async () => {
      const stamp = iso(60_000);
      fetchMock.mockImplementation(() => res(payload({ polledAt: stamp })));
      const { rerender } = render(tree());
      await flush();
      statusPolled = stamp;
      rerender(tree());
      await flush();
      statusPolled = iso(120_000);
      rerender(tree());
      await flush();
      expect(calls()).toBe(1);
    });

    it('does not follow a newer status stamp while disabled', async () => {
      fetchMock.mockImplementation(() => res(payload({ polledAt: iso(60_000) })));
      const { rerender } = render(tree());
      await flush();
      enabled = false;
      rerender(tree());
      statusPolled = iso(1_000);
      rerender(tree());
      await flush();
      expect(calls()).toBe(1);
    });

    it('lands a write answered after the hook was disabled, without re-arming the timer', async () => {
      const { rerender } = render(tree());
      await flush();
      const d = deferred();
      fetchMock.mockImplementation((u: string, init?: RequestInit) => (init?.method === undefined ? res(payload()) : d.promise));
      let p!: Promise<unknown>;
      await act(async () => {
        p = last.dismiss('PAY-1', ['10']);
      });
      enabled = false;
      rerender(tree());
      await act(async () => {
        d.resolve({ ok: true, status: 200, json: () => Promise.resolve(payload({ me: 'late' })) } as Response);
        await p;
      });
      expect(screen.getByTestId('p')).toHaveTextContent('ok:late');
      const before = calls();
      await advance(settle(JIRA_MENTIONS_POLL_MS));
      expect(calls()).toBe(before);
    });
  });
});

/** Flips `document.visibilityState` (a getter jsdom pins to `visible`) and fires the event `useNewestReadPoll` listens for. */
function setVisibility(state: 'hidden' | 'visible'): void {
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => state });
  act(() => {
    document.dispatchEvent(new Event('visibilitychange'));
  });
}

describe('useJiraMentions in a hidden tab (#822)', () => {
  afterEach(() => {
    // Back to jsdom's own getter, so no later case inherits a hidden page.
    delete (document as { visibilityState?: unknown }).visibilityState;
  });

  it('asks nothing while hidden however far the clock runs, then once the moment the tab is visible again', async () => {
    render(tree());
    await flush();
    expect(calls()).toBe(1);
    setVisibility('hidden');
    await advance(JIRA_MENTIONS_POLL_MS * 4);
    expect(calls()).toBe(1);
    setVisibility('visible');
    await flush();
    expect(calls()).toBe(2);
  });

  it('wakes nothing while disabled: a tab coming back to a section that is not on screen reads nothing', async () => {
    enabled = false;
    render(tree());
    await flush();
    setVisibility('hidden');
    await advance(JIRA_MENTIONS_POLL_MS * 4);
    setVisibility('visible');
    await flush();
    expect(calls()).toBe(0);
  });
});
