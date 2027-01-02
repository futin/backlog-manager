import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import {
  problemText,
  scanClient,
  scanServer,
  unionAliases,
  variableKey,
  wrapperKey,
  type Problem,
  type SourceText,
  type TypedVariable,
  type Wrapper
} from '../helpers/wire-bodies';

/**
 * Guards #375: every wire shape that crosses the HTTP boundary between `server/src/` and `client/src/` is declared ONCE, in `shared/`, and both sides
 * import it — so a field renamed on one side fails `pnpm run typecheck` instead of typechecking on both sides and breaking at runtime. Before #375 each of the
 * shapes it moved had a copy on each side (or an inline object type on the server route and an inline cast on the client read), and the two copies agreed only
 * because somebody kept them agreeing.
 *
 * The typecheck is what couples the two sides once the declaration is shared; this suite is what keeps it shared. A second copy re-declared under the same
 * name in either tree would typecheck perfectly — it simply shadows the shared one in that file — so the only way to catch it is to read the source, the same
 * reason `git-run.test.ts` greps `server/src` for a synchronous spawn. It finds a copy by TYPE NAME, so a copy renamed on the way in is the reviewer's to catch.
 *
 * Only declarations count: `interface X` and `type X =` (generic or not). An import — `import type { X }`, or `{ type X }` inside one — names the shared
 * declaration and is exactly what both sides should do.
 *
 * The list is every type `shared/types.ts` exports, derived on each run (#428): a hand-picked one stayed at #375's eight while the file grew past a hundred, so
 * a copy of any newer shape passed. It reads a name a tree uses privately for something else as a copy too — rename the local type, or list it in `HOMONYMS`.
 *
 * Since #591 it is every type ANY `shared/*.ts` module exports, not only `types.ts`'s: `AgentAction` (agent.ts), `JiraSessionState` (jira-sessions.ts) and
 * `ReviewState` (review.ts) ride in payloads too, and a copy of one of them in either tree shadowed the shared one exactly as a copy of a `types.ts` shape
 * would, with nothing reading for it. The module list is derived from the directory, so a new shared module is covered the day it lands. A type each module
 * exports is declared once in ITS module and in no other shared module either — two shared spellings of one name is the same drift, one directory up.
 */

const ROOT = join(__dirname, '..', '..');
const SHARED = join(ROOT, 'shared');
const TREES = [join(ROOT, 'server', 'src'), join(ROOT, 'client', 'src')];

/** Every TypeScript module directly in `shared/` — `types.ts` and its siblings — with its source. */
const SHARED_MODULES = readdirSync(SHARED)
  .filter((name) => /\.ts$/.test(name))
  .map((name) => ({ file: join(SHARED, name), source: readFileSync(join(SHARED, name), 'utf8') }));

/** Each exported type name, with the shared module that exports it. */
const EXPORTS = SHARED_MODULES.flatMap(({ file, source }) =>
  [...source.matchAll(/^export\s+(?:interface|type)\s+(\w+)/gm)].map((m) => ({ name: m[1] as string, file }))
);
const WIRE_TYPES = EXPORTS.map((e) => e.name);
const HOME = new Map(EXPORTS.map((e) => [e.name, e.file]));

/** #375's eight, which `WIRE_TYPES` must go on holding: a derivation that stopped matching would drop names quietly. */
const MOVED_BY_375 = [
  'MergeCheckResult',
  'UncommittedItems',
  'StartOrchestrateRequest',
  'AgentBranchesPayload',
  'JiraProjectRef',
  'JiraBoardIssuesPayload',
  'JiraJqlCheckResult',
  'JiraRepoDefaultsWriteResult'
];

/**
 * A name shared with a type that is NOT a copy, and the one file allowed to hold it — so a real copy elsewhere still fails, and renaming the local type fails
 * here until its row goes. `Section` in `shared/types.ts` is an item's directory (bugs, tasks …); in `sections.ts` it is a rail entry (files, github …), and it
 * never crosses the wire.
 */
const HOMONYMS: Record<string, string[]> = { Section: [join('client', 'src', 'lib', 'sections.ts')] };

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = join(dir, e.name);
    return e.isDirectory() ? sourceFiles(p) : /\.tsx?$/.test(e.name) ? [p] : [];
  });
}

/** How many times `source` DECLARES `name` — as an interface, or as a type alias with or without type parameters. */
function declarations(source: string, name: string): number {
  const re = new RegExp(`\\binterface\\s+${name}\\b|\\btype\\s+${name}\\s*(?:<[^>]*>)?\\s*=`, 'g');
  return (source.match(re) ?? []).length;
}

describe('cross-boundary wire types are declared once, in shared/ (#375, #591)', () => {
  const files = TREES.flatMap(sourceFiles).map((file) => ({ file, source: readFileSync(file, 'utf8') }));

  it('scans a non-empty server and client tree', () => {
    // A path typo here would make the next case vacuously green.
    for (const tree of TREES) expect(files.some((f) => f.file.startsWith(tree))).toBe(true);
  });

  it('derives its list from every export of every shared/ module, which still holds #375’s eight', () => {
    expect(SHARED_MODULES.map((m) => relative(ROOT, m.file))).toEqual(expect.arrayContaining([join('shared', 'types.ts'), join('shared', 'agent.ts')]));
    expect(WIRE_TYPES).toEqual(expect.arrayContaining(MOVED_BY_375));
    expect(WIRE_TYPES).toEqual(expect.arrayContaining(['PullRequestsPayload', 'PrWriteResult', 'Section']));
    // One from each sibling module that exports types (#591) — the derivation reading only types.ts would drop all three.
    expect(WIRE_TYPES).toEqual(expect.arrayContaining(['AgentAction', 'JiraSessionState', 'ReviewState']));
    expect(new Set(WIRE_TYPES).size).toBe(WIRE_TYPES.length);
  });

  it.each(WIRE_TYPES)('shared/ declares %s exactly once, in the module that exports it', (name) => {
    const homes = SHARED_MODULES.filter((m) => declarations(m.source, name) > 0);
    expect(homes.map((m) => relative(ROOT, m.file))).toEqual([relative(ROOT, HOME.get(name) as string)]);
    expect(declarations(homes[0]?.source ?? '', name)).toBe(1);
  });

  it.each(WIRE_TYPES)('no file under server/src or client/src declares %s', (name) => {
    const copies = files.filter((f) => declarations(f.source, name) > 0).map((f) => relative(ROOT, f.file));
    expect(copies).toEqual(HOMONYMS[name] ?? []);
  });

  it('counts an import as no declaration, and either declaration form as one', () => {
    // Pins the regex itself, so a loosened pattern cannot turn the two cases above into ones that pass on everything or fail on every importer.
    expect(declarations("import { fetchX, type MergeCheckResult } from './agents';", 'MergeCheckResult')).toBe(0);
    expect(declarations("import type { MergeCheckResult } from '../../shared/types';", 'MergeCheckResult')).toBe(0);
    expect(declarations('export interface MergeCheckResult {', 'MergeCheckResult')).toBe(1);
    expect(declarations('type JiraJqlCheckResult = A | B;', 'JiraJqlCheckResult')).toBe(1);
    expect(declarations('export type UncommittedItems<T> = T;', 'UncommittedItems')).toBe(1);
  });
});

/**
 * #599: `POST /api/agents/dispatch-pr-resolve` answers `AgentDispatchResult`, the 201 body of every headless launch, on all three sides that name it. Each
 * used to spell it inline as `{ sessionId: string }`, which the derived list above cannot see — an inline object type has no name to find a copy by — so this
 * case reads for the inline spelling itself. The service's `Entry.sessionId: string | null` is a different shape and must not match.
 */
describe('dispatch-pr-resolve answers the shared AgentDispatchResult', () => {
  const INLINE = /\{\s*sessionId\s*:\s*string\s*\}/;
  const SIDES = [
    join('server', 'src', 'agents', 'pr-resolve.controller.ts'),
    join('server', 'src', 'agents', 'pr-resolve.service.ts'),
    join('client', 'src', 'lib', 'prs-api.ts'),
    // `dispatch-resolve-parked` (#251) is the same shape of launch.
    join('server', 'src', 'agents', 'resolve-parked.controller.ts'),
    join('server', 'src', 'agents', 'resolve-parked.service.ts'),
    join('client', 'src', 'lib', 'resolve-parked-api.ts'),
    // `dispatch-groom` too.
    join('server', 'src', 'agents', 'groom-groups.controller.ts'),
    join('server', 'src', 'agents', 'groom-groups.service.ts'),
    join('client', 'src', 'lib', 'groom-groups-api.ts')
  ];

  it.each(SIDES)('%s carries no inline { sessionId: string } type', (file) => {
    expect(readFileSync(join(ROOT, file), 'utf8')).not.toMatch(INLINE);
  });

  it('matches the inline type and not the nullable entry field', () => {
    expect('Promise<{ sessionId: string }>').toMatch(INLINE);
    expect('interface Entry {\n  startedAt: number;\n  sessionId: string | null;\n}').not.toMatch(INLINE);
  });
});

/**
 * #824, #935: sharing a REQUEST type couples nothing while neither side names it. A client that posts a bare object literal to a route that reads an untyped
 * record typechecks on both sides whatever either calls the field, and a rename becomes a 400 on every click. The pair that couples them is the client's
 * literal checked with `satisfies <Type>` and the server's read through `Unchecked<Type>`, and it is invisible to the cases above: dropping either leaves no
 * second declaration to find.
 *
 * #824 listed seven routes by hand, so the other twenty were nobody's to notice. Since #935 the list is the source itself: every call that sends a body and
 * every read of one, found by parsing (`test/helpers/wire-bodies.ts`), and a new write is covered the day it lands. The three tables below hold what the
 * reader cannot decide alone. Each is closed: a row that matches nothing fails, so none can outlive its reason.
 */
const API = 'client/src/lib/jira-api.ts';
const AGENTS = 'client/src/lib/agents.ts';
const SETTINGS_API = 'client/src/lib/settings-api.ts';
const PRS_API = 'client/src/lib/prs-api.ts';
const DASHBOARDS = 'client/src/lib/dashboards.ts';
const SKILLS_GROUP = 'client/src/components/jira/JiraSkillsGroup.tsx';
const ITEMS_WRITE = 'server/src/items/items-write.controller.ts';

/** Functions that pass their own body parameter on. Each caller is read in the wrapper's place, so a new wrapper must be listed here before it passes. */
const WRAPPERS: readonly Wrapper[] = [
  { file: API, name: 'postAgents', bodyArg: 1 },
  { file: API, name: 'postJiraWrite', bodyArg: 1 },
  { file: API, name: 'postJiraMentions', bodyArg: 1 },
  { file: API, name: 'postSetupWrite', bodyArg: 1 },
  { file: API, name: 'postJiraSkillsWrite', bodyArg: 1 },
  { file: DASHBOARDS, name: 'post', bodyArg: 1 },
  { file: SKILLS_GROUP, name: 'write', bodyArg: 1 },
  { file: 'client/src/components/jira/JiraTicketBody.tsx', name: 'write', bodyArg: 1 },
  { file: 'client/src/hooks/useJiraMentions.ts', name: 'attempt', bodyArg: 1 },
  { file: 'client/src/hooks/useJiraMentions.ts', name: 'write', bodyArg: 1 }
];

/** Bodies sent from a variable or a typed parameter, with the shared type its declaration carries — which the reader compares with the declaration itself. */
const TYPED_VARIABLES: readonly TypedVariable[] = [
  { file: AGENTS, name: 'req', type: 'AgentDispatchRequest' },
  { file: AGENTS, name: 'req', type: 'StartOrchestrateRequest' },
  { file: AGENTS, name: 'patch', type: 'Partial<WatchdogConfig>' },
  { file: 'client/src/lib/ticks.ts', name: 'patch', type: 'TickConfigPatch' },
  { file: SETTINGS_API, name: 'config', type: 'ReviewConfig' },
  { file: SETTINGS_API, name: 'config', type: 'HeadlessConfig' },
  { file: PRS_API, name: 'request', type: 'PrMergeRequest | PrAutoMergeRequest | PrUpdateBranchRequest' },
  { file: PRS_API, name: 'req', type: 'PrResolveRequest' },
  { file: 'client/src/lib/resolve-parked-api.ts', name: 'req', type: 'ResolveParkedRequest' },
  { file: 'client/src/lib/groom-groups-api.ts', name: 'req', type: 'GroomDispatchRequest' },
  { file: API, name: 'req', type: 'JiraDispatchRequest' },
  { file: API, name: 'write', type: 'JiraBoardWrite' },
  { file: API, name: 'write', type: 'JiraReposWrite' },
  { file: DASHBOARDS, name: 'patch', type: 'DashboardHomePatch' },
  { file: DASHBOARDS, name: 'patch', type: 'DashboardSettingsPatch' },
  { file: SKILLS_GROUP, name: 'body', type: 'JiraSkillWrite' },
  { file: SKILLS_GROUP, name: 'body', type: 'JiraBuiltinModelsRequest' }
];

/** `at` is the function the finding is in, and one row covers every finding in it. */
type Exception = { file: string; at: string; reason: string };

const SKILL_ONLY = "only the skills' tools call this route, and a tool imports nothing from shared/, so a shared type would couple one side to nobody";
const NOT_A_REQUEST = 'not a request body: ';

const EXCEPTIONS: readonly Exception[] = [
  { file: 'client/src/lib/http.ts', at: 'postJson', reason: 'the transport itself: it hands its body to sendJson, and every caller of either is read' },
  ...['create', 'state', 'claim', 'release', 'heartbeat', 'body', 'comment', 'queue'].map((at) => ({ file: ITEMS_WRITE, at, reason: SKILL_ONLY })),
  {
    file: 'server/src/agents/agents.controller.ts',
    at: 'orchestrate',
    reason: "typed by the server's own AgentOrchestrateRequest, which OrchestrateRequestKeysMatch holds to the shared StartOrchestrateRequest key by key"
  },
  {
    file: 'server/src/tracker/pulls.controller.ts',
    at: 'fieldsOf',
    reason: 'generic: each call names its shared type, and a call that names none has no field to read'
  },
  {
    file: 'shared/types.ts',
    at: 'parseJiraAction',
    reason: 'one field of a body, whose reader answers it as the shared JiraAction, so a rename fails its own return'
  },
  { file: 'server/src/agents/dashboards/account-list.util.ts', at: 'readList', reason: `${NOT_A_REQUEST}a dashboard's answer to the accounts read` },
  { file: 'server/src/agents/jira-dispatch.service.ts', at: 'reworded', reason: `${NOT_A_REQUEST}the body of an HttpException this server threw` },
  { file: 'server/src/agents/watchdog.service.ts', at: 'resumeErrorCode', reason: `${NOT_A_REQUEST}the body of an HttpException this server threw` },
  { file: 'server/src/agents/watchdog.service.ts', at: 'resumeErrorMessage', reason: `${NOT_A_REQUEST}the body of an HttpException this server threw` },
  { file: 'server/src/agents/pr-resolve.util.ts', at: 'readOutcome', reason: `${NOT_A_REQUEST}the outcome file a pr-resolve session wrote` },
  { file: 'server/src/agents/pr-resolve.util.ts', at: 'readLock', reason: `${NOT_A_REQUEST}a pr-resolve lock file` },
  { file: 'server/src/agents/resolve-parked.util.ts', at: 'parseItem', reason: `${NOT_A_REQUEST}one item of that session's progress file` },
  { file: 'server/src/agents/resolve-parked.util.ts', at: 'parseProgress', reason: `${NOT_A_REQUEST}the progress file a backlog-resolve session wrote` },
  { file: 'server/src/gitlab/gitlab.client.ts', at: 'errorMessage', reason: `${NOT_A_REQUEST}GitLab's refusal` },
  { file: 'server/src/gitlab/gitlab-sync.repository.ts', at: 'writeInterval', reason: `${NOT_A_REQUEST}the stored settings document` },
  { file: 'server/src/gitlab/sync-config.util.ts', at: 'gitlabIntervalOf', reason: `${NOT_A_REQUEST}the stored settings document` },
  { file: 'server/src/jira/jira-config.repository.ts', at: 'importFile', reason: `${NOT_A_REQUEST}the settings file imported into the store` },
  { file: 'server/src/jira/mentions.util.ts', at: 'mentionsUser', reason: `${NOT_A_REQUEST}a Jira comment's document tree` },
  { file: 'server/src/tracker/tracker-sync.repository.ts', at: 'importEntries', reason: `${NOT_A_REQUEST}the settings file imported into the store` }
];

/** Shared types the client sends that no `Unchecked` names on the server, and what holds the server's reader to them instead. */
const READ_ANOTHER_WAY: Record<string, string> = {
  StartOrchestrateRequest: 'OrchestrateRequestKeysMatch in agents.controller.ts',
  ReviewConfig: 'parseReviewConfig in shared/agent.ts refuses an unknown key and builds its answer as a ReviewConfig',
  HeadlessConfig: 'parseHeadlessConfig in shared/agent.ts refuses an unknown key and builds its answer as a HeadlessConfig'
};

/** Splits findings into the ones no exception covers, and the exceptions that cover nothing. */
function judge(problems: readonly Problem[], exceptions: readonly Exception[]): { offenders: string[]; stale: string[] } {
  const covers = (e: Exception, p: Problem): boolean => e.file === p.file && e.at === p.at;
  return {
    offenders: problems.filter((p) => !exceptions.some((e) => covers(e, p))).map(problemText),
    stale: exceptions.filter((e) => !problems.some((p) => covers(e, p))).map((e) => `${e.file}#${e.at}`)
  };
}

describe('every write body is named by a shared type on both sides (#824, #935)', () => {
  const shared = new Set(WIRE_TYPES);
  const load = (...tree: string[]): SourceText[] =>
    sourceFiles(join(ROOT, ...tree)).map((f) => ({ file: relative(ROOT, f).split(sep).join('/'), source: readFileSync(f, 'utf8') }));
  const unions = unionAliases(load('shared'));
  const client = scanClient(load('client', 'src'), { shared, wrappers: WRAPPERS, variables: TYPED_VARIABLES });
  // `shared/` holds a route's body parser too (`parseTableColumnsBody`), so its reads count as the server's.
  const server = scanServer([...load('server', 'src'), ...load('shared')], { names: shared, unions });
  const verdict = judge([...client.problems, ...server.problems], EXCEPTIONS);

  it('the client sends no body, and the server reads none, without a shared type', () => {
    expect(verdict.offenders).toEqual([]);
  });

  it('every exception, wrapper and typed variable still matches something', () => {
    expect(verdict.stale).toEqual([]);
    expect(WRAPPERS.map(wrapperKey).filter((k) => !client.usedWrappers.includes(k))).toEqual([]);
    expect(TYPED_VARIABLES.map(variableKey).filter((k) => !client.usedVariables.includes(k))).toEqual([]);
    expect(EXCEPTIONS.filter((e) => e.reason.trim() === '')).toEqual([]);
  });

  it('knows which shared aliases are unions of objects', () => {
    // Read off the real modules: a derivation that stopped matching would let `Unchecked` of any of these through, with every fixture below still green.
    expect([...unions]).toEqual(expect.arrayContaining(['JiraBranchChoice', 'JiraRepoRefs', 'JiraMentionsPayload', 'JiraDispatchResult']));
    for (const one of ['DashboardEntryInput', 'DashboardHomePatch', 'TickConfigPatch', 'TableColumnsValue', 'Section']) expect(unions).not.toContain(one);
  });

  it.each([
    ['a union of objects', 'type X = A | { b: string };', true],
    ['a union in an intersection', 'type X = { a: string } & (A | B);', true],
    ['an alias of a union', 'type Y = A | B;\ntype X = Y;', true],
    ['part of a union', 'type X = Partial<A | B>;', true],
    ['a nullable alias of a union', 'type Y = A | B;\ntype X = Y | null;', true],
    ['one object or null', 'type X = A | null;', false],
    ['a union of literals', "type X = 'a' | 'b';", false],
    ['a record keyed by a union of literals', "type X = Record<'a' | 'b', number>;", false],
    ['an object with a union field', 'type X = { a: A | B };', false],
    ['an alias of itself', 'type X = Partial<X>;', false]
  ])('reads %s', (_, source, union) => expect(unionAliases([{ file: 'shared/x.ts', source }]).has('X')).toBe(union));

  it('every type the client sends is one the server reads', () => {
    // Each side naming SOME shared type is not enough: two types would drift apart exactly as two literals did.
    const unread = client.types.filter((t) => !server.types.includes(t));
    expect(unread).toEqual(Object.keys(READ_ANOTHER_WAY).sort());
  });

  it('reads the writes #824 listed by hand, and the ones it did not', () => {
    // Pins that the reader finds sites at all: one that stopped seeing calls would pass every case above but the closed lists.
    const listed = ['ItemAbortRequest', 'ItemReviewRequest', 'ItemPlanReviewRequest', 'JiraIdRequest', 'JiraRepoDefaultsWrite'];
    const added = ['AgentPlanRequest', 'DashboardEntryWrite', 'JiraSessionRequest', 'RunPauseRequest', 'TickResetRequest', 'TrackerSyncRequest'];
    expect(client.types).toEqual(expect.arrayContaining([...listed, ...added]));
    expect(server.types).toEqual(expect.arrayContaining([...listed, ...added]));
  });

  it('reads the three { id } routes through one helper, so one Unchecked read covers all three', () => {
    // The cases above are satisfied by one read; this is what makes that one read the one every `{ id }` route uses.
    const source = readFileSync(join(ROOT, 'server', 'src', 'jira', 'jira-write.controller.ts'), 'utf8');
    expect(source.match(/this\.entryId\(body\)/g)).toHaveLength(3);
    expect(source.match(/id must be a non-empty string/g)).toHaveLength(1);
  });

  describe('what the client reader accepts and refuses', () => {
    const FILE = 'client/src/lib/x.ts';
    const scan = (code: string, opts: { wrappers?: Wrapper[]; variables?: TypedVariable[]; imports?: string } = {}) =>
      scanClient([{ file: FILE, source: `${opts.imports ?? "import { postJson, sendJson } from './http';"}\n${code}` }], {
        shared: new Set(['Shared', 'Other']),
        wrappers: opts.wrappers ?? [],
        variables: opts.variables ?? []
      });
    const messages = (...args: Parameters<typeof scan>): string[] => scan(...args).problems.map(problemText);

    it('refuses an object literal with no satisfies, naming the file, the line and the route', () => {
      expect(messages("function f() {\n  return sendJson('/api/x', { a });\n}")).toEqual([
        "client/src/lib/x.ts:3 (f) sends '/api/x' an object literal with no `satisfies <shared type>`"
      ]);
    });

    it.each([
      ['a shared type', "sendJson('/api/x', { a } satisfies Shared)"],
      ['a shared type across lines', "sendJson(\n  '/api/x',\n  {\n    a\n  } satisfies Shared\n)"],
      ['part of a shared type', "postJson('/api/x', { a } satisfies Partial<Shared>)"],
      ['one on each branch', "sendJson('/api/x', on ? ({ a } satisfies Shared) : ({ b } satisfies Other))"],
      ['no body at all', "sendJson('/api/x', on ? ({ a } satisfies Shared) : undefined)"],
      ['a body with no field', "sendJson('/api/x', {})"]
    ])('accepts %s', (_, code) => expect(messages(code)).toEqual([]));

    it.each([
      ['a type no shared module exports', "sendJson('/api/x', { a } satisfies Local)", 'which no shared/ module exports'],
      ['an inline type', "sendJson('/api/x', { a } satisfies { a: string })", 'which no shared/ module exports'],
      ['a bare literal on one branch', "sendJson('/api/x', on ? { a } : ({ b } satisfies Shared))", 'no `satisfies'],
      ['a call in the body\u2019s place', "sendJson('/api/x', build())", 'cannot read'],
      ['a sender passed on under another name', 'const send = sendJson;', 'as a value']
    ])('refuses %s', (_, code, why) => {
      const found = messages(code);
      expect(found).toHaveLength(1);
      expect(found[0]).toContain(why);
    });

    it('follows a sender imported under another name', () => {
      expect(messages("post('/api/x', { a })", { imports: "import { sendJson as post } from './http';" })).toHaveLength(1);
    });

    it('reads a variable only when it is listed with the type its declaration carries', () => {
      const code = "function f(req: Shared) {\n  return sendJson('/api/x', req);\n}";
      expect(messages(code)).toEqual([expect.stringContaining('TYPED_VARIABLES')]);
      expect(messages(code, { variables: [{ file: FILE, name: 'req', type: 'Shared' }] })).toEqual([]);
      expect(messages(code, { variables: [{ file: FILE, name: 'req', type: 'Other' }] })).toHaveLength(1);
      // Listing cannot launder a type that is not shared.
      const local = code.replace('Shared', 'Local');
      expect(messages(local, { variables: [{ file: FILE, name: 'req', type: 'Local' }] })).toEqual([
        expect.stringContaining('which no shared/ module exports')
      ]);
    });

    it('refuses a new wrapper until it is listed, and then reads its callers instead', () => {
      const code = "const go = useCallback(async (path: string, body: unknown) => sendJson(path, body), []);\ngo('/api/x', { a });";
      expect(messages(code)).toEqual([expect.stringContaining('(go) sends path its own parameter `body` (unknown): list the function in WRAPPERS')]);
      const listed = { wrappers: [{ file: FILE, name: 'go', bodyArg: 1 }] };
      expect(messages(code, listed)).toEqual([expect.stringContaining("sends '/api/x' an object literal")]);
      expect(messages(code.replace('{ a }', '{ a } satisfies Shared'), listed)).toEqual([]);
    });
  });

  describe('what the server reader accepts and refuses', () => {
    const FILE = 'server/src/x/x.controller.ts';
    const messages = (code: string, file = FILE): string[] =>
      scanServer([{ file, source: code }], { names: new Set(['Shared', 'Other', 'Either']), unions: new Set(['Either']) }).problems.map(problemText);
    const route = (param: string, read = ''): string => `class X {\n  @Post()\n  go(@Body() ${param}) {\n    ${read}\n  }\n}`;

    it.each([
      ['Unchecked of a shared type', route('body: Unchecked<Shared> | undefined', 'return body?.a;')],
      ['unknown, cast to Unchecked of a shared type', route('body: unknown', 'return (body as Unchecked<Shared>).a;')],
      ['unknown, cast to Unchecked of a shared type or null', route('body: unknown', 'return (body as Unchecked<Shared> | null)?.a;')],
      ['a fallback, cast to Unchecked of a shared type', route('body: unknown', 'return ((body ?? {}) as Unchecked<Shared>).a;')],
      [
        'a variable declared as Unchecked of a shared type',
        route('raw: unknown', "const sent: Unchecked<Shared> = typeof raw === 'object' && raw !== null ? raw : {};")
      ],
      ['a variable filled from something else', route('raw: unknown', 'const sent: { a?: unknown } = other(raw);')],
      ['unknown, handed to a parser', route('body: unknown', 'return parse(body);')]
    ])('accepts %s', (_, code) => expect(messages(code)).toEqual([]));

    it.each([
      ['an inline parameter type', route('body: { a?: unknown }')],
      ['an untyped record', route('body: Record<string, unknown> | undefined')],
      ['a type no shared module exports', route('body: Unchecked<Local>')],
      ['an inline cast', route('body: unknown', 'return (body as { a?: unknown }).a;')],
      ['an inline cast of raw', route('raw: unknown', 'return (raw as { a?: unknown }).a;')],
      ['an inline cast of a fallback', route('raw: unknown', 'return ((raw ?? {}) as { a?: unknown }).a;')],
      ['an inline cast through unknown', route('raw: unknown', 'return (raw as unknown as { a?: unknown }).a;')],
      [
        'a record cast of a conditional',
        route('raw: unknown', "const sent = (typeof raw === 'object' && raw !== null ? raw : {}) as Record<string, unknown>;")
      ],
      ['a variable with an inline type', route('raw: unknown', "const sent: { a?: unknown } = typeof raw === 'object' && raw !== null ? raw : {};")],
      ['fields destructured into an inline type', route('raw: unknown', 'const { a }: { a?: unknown } = raw ?? {};')],
      ['Unchecked of two types at once', route('body: unknown', 'return (body as Unchecked<Shared | Other> | null)?.a;')],
      ['Unchecked of a shared alias of a union', route('body: unknown', 'return (body as Unchecked<Either>).a;')],
      ['Unchecked of part of a shared alias of a union', route('body: Unchecked<Partial<Either>>')],
      ['a field read behind a record guard', route('body: unknown', 'if (isRecord(body)) return body.a;')],
      ['a field destructured behind a record guard', route('body: unknown', 'if (isRecord(body)) { const { a } = body; }')]
    ])('refuses %s', (_, code) => expect(messages(code)).toHaveLength(1));
  });

  it('fails an exception that covers nothing', () => {
    const problem: Problem = { file: 'client/src/a.ts', at: 'f', line: 1, message: 'm' };
    const row = { file: problem.file, at: 'f', reason: 'r' };
    expect(judge([problem], [row])).toEqual({ offenders: [], stale: [] });
    expect(judge([problem], [{ ...row, at: 'g' }])).toEqual({ offenders: ['client/src/a.ts:1 (f) m'], stale: ['client/src/a.ts#g'] });
  });
});
