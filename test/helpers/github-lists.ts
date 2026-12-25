import { TRACKER_LABELS } from '../../server/src/tracker/labels';

/**
 * GitHub's three list reads as the poller sees them, and nothing else (#876): 100 rows a page, `since` honoured, a `Link` to the next page, and an ETag that
 * covers ONE page's content — so page 1 answers `304` while page 2 has something new. `FakeGithub` cannot say that: its issues list carries no ETag, and its
 * per-issue tag digests the whole list. `hold` delivers one answer late: the answer is what GitHub had when the request arrived, which is how a read in flight
 * carries the state from before a write.
 */
export interface ListRow {
  updated_at: string;
}

export interface ListServer {
  fetch: typeof fetch;
  calls: { url: string; ifNoneMatch?: string }[];
  /** `GET /issues`, `GET /issues/comments` and `GET /issues/<n>/comments` (one list, whichever issue is asked). A case replaces or pushes rows between ticks. */
  issues: ListRow[];
  repoComments: ListRow[];
  issueComments: ListRow[];
  /** Hold the next answer whose URL matches. `reached` settles once that request has arrived; `release` lets its answer go. */
  hold(match: RegExp): { reached: Promise<void>; release: () => void };
}

export const ISSUES_READ = /\/issues\?/;
export const REPO_COMMENTS_READ = /\/issues\/comments\?/;
export const ISSUE_COMMENTS_READ = /\/issues\/\d+\/comments\?/;

const PAGE = 100;

export function listServer(): ListServer {
  let held: { match: RegExp; reach: () => void; gate: Promise<void> } | null = null;
  const byUpdated = (rows: ListRow[]): ListRow[] => [...rows].sort((a, b) => (a.updated_at < b.updated_at ? -1 : a.updated_at > b.updated_at ? 1 : 0));
  const answer = (rows: ListRow[], url: string, ifNoneMatch?: string): Response => {
    const params = new URL(url).searchParams;
    const since = params.get('since');
    const page = Number(params.get('page') ?? '1');
    const matching = rows.filter((r) => since === null || Date.parse(r.updated_at) >= Date.parse(since));
    const body = JSON.stringify(matching.slice((page - 1) * PAGE, page * PAGE));
    const etag = `"${Buffer.from(body).toString('base64').length}-${hash(body)}"`;
    const headers: Record<string, string> = { etag };
    if (matching.length > page * PAGE) {
      const next = new URL(url);
      next.searchParams.set('page', String(page + 1));
      headers.link = `<${next.toString()}>; rel="next"`;
    }
    return ifNoneMatch === etag ? new Response(null, { status: 304, headers }) : new Response(body, { status: 200, headers });
  };
  const server: ListServer = {
    calls: [],
    issues: [],
    repoComments: [],
    issueComments: [],
    hold(match) {
      let reach!: () => void;
      let release!: () => void;
      const reached = new Promise<void>((resolve) => (reach = resolve));
      held = { match, reach, gate: new Promise<void>((resolve) => (release = resolve)) };
      return { reached, release };
    },
    fetch: (async (url: string, init?: RequestInit): Promise<Response> => {
      const ifNoneMatch = ((init?.headers ?? {}) as Record<string, string>)['if-none-match'];
      server.calls.push({ url, ifNoneMatch });
      const res = REPO_COMMENTS_READ.test(url)
        ? answer(byUpdated(server.repoComments), url, ifNoneMatch)
        : ISSUE_COMMENTS_READ.test(url)
          ? answer(server.issueComments, url, ifNoneMatch)
          : ISSUES_READ.test(url)
            ? answer(byUpdated(server.issues), url, ifNoneMatch)
            : new Response(JSON.stringify(url.includes('/labels') ? TRACKER_LABELS.map((l) => ({ name: l.name })) : {}), { status: 200 });
      if (held !== null && held.match.test(url)) {
        const { reach, gate } = held;
        held = null;
        reach();
        await gate;
      }
      return res;
    }) as unknown as typeof fetch
  };
  return server;
}

function hash(text: string): number {
  let h = 0;
  for (let i = 0; i < text.length; i++) h = (Math.imul(h, 31) + text.charCodeAt(i)) | 0;
  return h;
}
