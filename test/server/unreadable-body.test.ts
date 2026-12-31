import { GitlabClient } from '../../server/src/gitlab/gitlab.client';
import { JiraClient, type JiraAuth } from '../../server/src/jira/jira.client';
import { GithubClient } from '../../server/src/tracker/github.client';

/**
 * A read whose body cannot be read did not succeed (#865). A `200` that breaks off, or that carries a proxy's HTML page, used to reach every caller as a
 * success with no data: the tracker poller stored its ETag and got `304`s over an empty cache for as long as the listing held still, and a Jira board was
 * replaced by an empty list. Each client answers the rule once, where it reads the body — `status: 0`, the transport failure every caller already handles.
 * An EMPTY body is not unreadable to a client: it is a success with no data, except on a GitHub list, which has to be an array. The GitLab poller then fails
 * its detail and discussions reads over one itself (`requireData`; test/gitlab/gitlab-poller.test.ts).
 * A Jira search or a GitLab MR list answered that way, or with JSON of another shape, still reads as an answer with nothing in it; none has been seen.
 *
 * The table is held to the CLASSES: every own method of each client must be named below, as a read, an exception or a method that answers no response, so a read
 * added later fails the first case until it is listed here — and, once listed, is run over an unreadable body like the rest.
 */

const TOKEN = { token: 'tok' };
const REPO = 'futin/x';
const SHA = 'a'.repeat(40);
const AUTH: JiraAuth = { site: 'acme.atlassian.net', email: 'ada@example.com', token: 'tok', cloudId: 'c1' };
const SITE = 'www.gitlab.timify.io';

interface Answer {
  status: number;
  data: unknown;
  /** GitHub's word for it. */
  error?: string | null;
  /** Jira's and GitLab's. */
  message?: string | null;
}

interface Row<C> {
  name: string;
  prototype: object;
  make: (impl: typeof fetch) => C;
  reads: Record<string, (c: C) => Promise<Answer>>;
  /** The writes, and GitHub's GraphQL, which is a POST even for a query. Each with why an unreadable 2xx keeps its status. */
  keeps: Record<string, { why: string; call: (c: C) => Promise<Answer> }>;
  /** The reads whose client checks that the answer is an array, so that an empty body fails them too. */
  lists: string[];
  /** Methods that are not a request of their own: the private request path and the bookkeeping. */
  internal: string[];
}

const LANDED = 'a 2xx means it landed; status 0 would invite a second write';

const GITHUB: Row<GithubClient> = {
  name: 'GitHub',
  prototype: GithubClient.prototype,
  make: (impl) => new GithubClient(impl),
  reads: {
    viewer: (c) => c.viewer('tok'),
    issues: (c) => c.issues(REPO, TOKEN),
    openIssues: (c) => c.openIssues(REPO, TOKEN),
    repository: (c) => c.repository(REPO, TOKEN),
    comments: (c) => c.comments(REPO, TOKEN),
    labels: (c) => c.labels(REPO, TOKEN),
    executeRefs: (c) => c.executeRefs(REPO, TOKEN),
    page: (c) => c.page('https://api.github.com/repositories/1/issues?page=2', TOKEN),
    issue: (c) => c.issue(REPO, 1, TOKEN),
    pull: (c) => c.pull(REPO, 1, TOKEN),
    workflowRuns: (c) => c.workflowRuns(REPO, SHA, TOKEN),
    runJobs: (c) => c.runJobs(REPO, 1, TOKEN),
    commitStatus: (c) => c.commitStatus(REPO, SHA, TOKEN),
    collaboratorPermission: (c) => c.collaboratorPermission(REPO, 'futin', TOKEN),
    issueComments: (c) => c.issueComments(REPO, 1, TOKEN)
  },
  keeps: {
    graphql: {
      why: 'a POST that may be a mutation, so a query keeps it too; its callers check error',
      call: (c) => c.graphql('query { viewer { login } }', {}, TOKEN)
    },
    createLabel: { why: LANDED, call: (c) => c.createLabel(REPO, { name: 'n', color: 'fff', description: 'd' }, TOKEN) },
    createIssue: { why: LANDED, call: (c) => c.createIssue(REPO, { title: 't', body: 'b', labels: [] }, TOKEN) },
    updateIssue: { why: LANDED, call: (c) => c.updateIssue(REPO, 1, { state: 'closed' }, TOKEN) },
    createComment: { why: LANDED, call: (c) => c.createComment(REPO, 1, 'b', TOKEN) },
    updateComment: { why: LANDED, call: (c) => c.updateComment(REPO, 1, 'b', TOKEN) },
    deleteComment: { why: LANDED, call: (c) => c.deleteComment(REPO, 1, TOKEN) },
    addLabels: { why: LANDED, call: (c) => c.addLabels(REPO, 1, ['l'], TOKEN) },
    removeLabel: { why: LANDED, call: (c) => c.removeLabel(REPO, 1, 'l', TOKEN) },
    mergePull: { why: LANDED, call: (c) => c.mergePull(REPO, 1, { merge_method: 'squash', sha: SHA }, TOKEN) },
    updatePullBranch: { why: LANDED, call: (c) => c.updatePullBranch(REPO, 1, SHA, TOKEN) }
  },
  lists: ['issues', 'openIssues', 'comments', 'labels', 'executeRefs', 'issueComments', 'page'],
  internal: ['rate', 'graphqlRate', 'callStats', 'list', 'request', 'exchange', 'record', 'tally']
};

const JIRA: Row<JiraClient> = {
  name: 'Jira',
  prototype: JiraClient.prototype,
  make: (impl) => new JiraClient(impl),
  reads: {
    tenantInfo: (c) => c.tenantInfo(AUTH.site),
    serverInfo: (c) => c.serverInfo(AUTH),
    myself: (c) => c.myself(AUTH),
    myselfAtSite: (c) => c.myselfAtSite(AUTH),
    fields: (c) => c.fields(AUTH),
    search: (c) => c.search(AUTH, { jql: 'key = "PAY-1"', fields: [], maxResults: 1 }),
    issue: (c) => c.issue(AUTH, 'PAY-1', ['summary']),
    comments: (c) => c.comments(AUTH, 'PAY-1', 1),
    transitions: (c) => c.transitions(AUTH, 'PAY-1'),
    statusAndTransitions: (c) => c.statusAndTransitions(AUTH, 'PAY-1'),
    projectStatuses: (c) => c.projectStatuses(AUTH, 'PAY'),
    projects: (c) => c.projects(AUTH, 0),
    parseJql: (c) => c.parseJql(AUTH, 'key = "PAY-1"'),
    approximateCount: (c) => c.approximateCount(AUTH, 'key = "PAY-1"')
  },
  keeps: {
    assign: { why: LANDED, call: (c) => c.assign(AUTH, 'PAY-1', 'acc-1') },
    transition: { why: LANDED, call: (c) => c.transition(AUTH, 'PAY-1', '31') },
    addComment: { why: LANDED, call: (c) => c.addComment(AUTH, 'PAY-1', { type: 'doc', version: 1, content: [] }) }
  },
  lists: [],
  internal: ['calls', 'takeCalls', 'request']
};

const GITLAB: Row<GitlabClient> = {
  name: 'GitLab',
  prototype: GitlabClient.prototype,
  make: (impl) => new GitlabClient(impl),
  reads: {
    currentUser: (c) => c.currentUser(SITE, 'tok'),
    listMergeRequests: (c) => c.listMergeRequests(SITE, 'tok', 'a/b', { state: 'opened', page: 1 }),
    mergeRequest: (c) => c.mergeRequest(SITE, 'tok', 'a/b', 1),
    mergeRequestDiscussions: (c) => c.mergeRequestDiscussions(SITE, 'tok', 'a/b', 1, 1)
  },
  keeps: {},
  lists: [],
  internal: ['request']
};

const html = (status: number, text = '<html>sign in</html>'): typeof fetch => (async () => new Response(text, { status })) as unknown as typeof fetch;
const brokenOff = (async () => ({
  status: 200,
  ok: true,
  type: 'basic',
  headers: new Headers({ etag: 'W/"x"' }),
  text: () => Promise.reject(new TypeError('terminated'))
})) as unknown as typeof fetch;

function suite<C>(row: Row<C>): void {
  describe(`${row.name}Client`, () => {
    it('has every one of its methods in the table', () => {
      const own = Object.getOwnPropertyNames(row.prototype).filter((n) => n !== 'constructor');
      expect([...Object.keys(row.reads), ...Object.keys(row.keeps), ...row.internal].sort()).toEqual(own.sort());
    });

    it.each(Object.keys(row.reads))('%s: a 200 that is not JSON is status 0, and says so', async (name) => {
      const res = await row.reads[name](row.make(html(200)));
      expect(res.status).toBe(0);
      expect(res.data).toBeNull();
      expect(res.error ?? res.message).toBe(`${row.name} answered 200 with a body that could not be read`);
    });

    it.each(Object.keys(row.reads))('%s: a 200 whose body breaks off is status 0', async (name) => {
      const res = await row.reads[name](row.make(brokenOff));
      expect(res.status).toBe(0);
      expect(res.data).toBeNull();
    });

    it.each(Object.keys(row.reads).filter((name) => !row.lists.includes(name)))('%s: a 200 with an empty body is a success with no data', async (name) => {
      expect(await row.reads[name](row.make(html(200, '')))).toMatchObject({ status: 200, data: null });
    });

    it.each(Object.keys(row.reads))('%s: a 502 that is not JSON keeps its status', async (name) => {
      expect((await row.reads[name](row.make(html(502)))).status).toBe(502);
    });

    const keeps = Object.entries(row.keeps).map(([name, w]) => [name, w.why, w.call] as const);
    if (keeps.length > 0) {
      it.each(keeps)('%s keeps the 201 of a body that is not JSON: %s', async (_name, _why, call) => {
        const res = await call(row.make(html(201)));
        expect(res.status).toBe(201);
        expect(res.data).toBeNull();
      });
    }
  });
}

suite(GITHUB);
suite(JIRA);
suite(GITLAB);

describe('what an unreadable GitHub read still carries', () => {
  it('drops the ETag, so nothing can be asked for conditionally on it, and records the rate headers', async () => {
    const impl = (async () =>
      new Response('<html>', { status: 200, headers: { etag: 'W/"x"', 'x-ratelimit-remaining': '4999' } })) as unknown as typeof fetch;
    const client = new GithubClient(impl);
    const res = await client.issue(REPO, 1, TOKEN);
    expect(res.etag).toBeNull();
    expect(res.rate.remaining).toBe(4999);
    expect(client.rate.remaining).toBe(4999);
  });

  it.each(GITHUB.lists)('%s: a JSON body that is not a list, or no body, is unreadable, and an empty list is not', async (name) => {
    const answer = (body: string): typeof fetch => (async () => new Response(body, { status: 200 })) as unknown as typeof fetch;
    const read = GITHUB.reads[name];
    expect(await read(new GithubClient(answer('{"message":"hello"}')))).toMatchObject({
      status: 0,
      data: null,
      error: 'GitHub answered 200 with a body that could not be read'
    });
    expect(await read(new GithubClient(answer('')))).toMatchObject({ status: 0, data: null });
    expect(await read(new GithubClient(answer('[]')))).toMatchObject({ status: 200, data: [], error: null });
  });
});
