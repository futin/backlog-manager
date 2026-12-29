import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';

/**
 * Source guard for #1028. A remote run belongs to a REPO, and a repo may be registered here twice, so `RemoteRun.project` is only the first of its checkouts.
 * Four readers compared it with `===`, and for the second checkout each of them answered "not mine": the launch lock let a second driver into the repo, the
 * "starting" entry never retired, the queued badge read stale and the Runs filter hid the run. `runIsOf` (`shared/agent.ts`) is the one comparison.
 *
 * Behaviour cannot be the guard: a fifth reader works in every case but the second checkout. So this reads the source of every file that names remote runs and
 * fails on a `.project` compared by hand. What such a file compares that is NOT a remote run — this machine's own runs and starting entries are held per
 * checkout, on purpose — is listed below with its reason. The fix for a red here is `runIsOf`, or one more line in the list when the row can never be remote.
 */
const ROOT = join(__dirname, '..', '..');
const SCANNED = ['server/src', 'client/src', 'shared'];

/** Read off the raw source, comments included: `lib/tracker.ts` names remote runs only in its prose, and its reader takes them all the same. */
const READS_REMOTE_RUNS = /\bRemoteRun\b|\bremoteRuns\b|\bremoteAs(Live|Archive)\b/;
/** `run.project === x`, `m.run.project !== x`, and the same turned round. `typeof x.project === 'string'` is a shape check, not a comparison of projects. */
const COMPARES_PROJECT = /(?<!typeof [\w.]*)\b\w+\.project\s*[!=]==|[!=]==\s*(\w+\.)+project\b/;

const EXCEPTIONS: ReadonlyArray<{ file: string; code: string; why: string }> = [
  { file: 'server/src/agents/agents.service.ts', code: 'this.groomGroups.live().find((g) => g.project === project)', why: 'groom groups, which are per checkout' },
  { file: 'server/src/agents/agents.service.ts', code: 'runs.find((r) => r.project === project && r.fresh)', why: 'this machine’s own runs' },
  { file: 'server/src/agents/agents.service.ts', code: 'starting.some((s) => s.project === project)', why: 'this machine’s own starting entries' },
  { file: 'server/src/agents/agents.service.ts', code: 'this.orchestrator.runs().runs.find((r) => r.project === project)', why: 'this machine’s own runs' },
  { file: 'server/src/agents/agents.service.ts', code: 'runs.find((r) => r.project === project && isCrashed(r))', why: 'this machine’s own runs' },
  { file: 'server/src/agents/agents.service.ts', code: 'entry.project === run.project && entry.resumeSpawnAt', why: 'the watchdog’s entry for a local run' },
  { file: 'client/src/lib/runs-list.ts', code: 'starting.filter((s) => s.project === projectFilter)', why: 'this machine’s own starting entries' },
  { file: 'client/src/lib/runs-list.ts', code: "projectFilter === 'all' || e.project === projectFilter", why: 'a launch, drawn under the checkout it was sent from' },
  { file: 'client/src/lib/runs-list.ts', code: 'r.run.project === selected.project && r.run.runId === selected.runId', why: 'which row is selected: the row’s own key' },
  { file: 'client/src/components/runs/RunsView.tsx', code: 'selectedRow.run.project === row.run.project', why: 'which row is selected: the row’s own key' },
  { file: 'client/src/components/board/BoardView.tsx', code: 'starting.some((s) => s.project === orchestrating)', why: 'this machine’s own starting entries' }
];

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = join(dir, e.name);
    return e.isDirectory() ? sourceFiles(p) : /\.tsx?$/.test(e.name) ? [p] : [];
  });
}

/** Comments blanked, line count kept, so a hit names its real line and prose about the old comparison is no hit. */
function blankComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, (c) => c.replace(/[^\n]/g, ' ')).replace(/(^|[^:])\/\/.*$/gm, '$1');
}

interface Hit {
  file: string;
  at: string;
  code: string;
}

const readers = SCANNED.flatMap((dir) => sourceFiles(join(ROOT, dir)))
  .map((path) => ({ file: relative(ROOT, path).split(sep).join('/'), source: readFileSync(path, 'utf8') }))
  .filter(({ source }) => READS_REMOTE_RUNS.test(source));
const hits: Hit[] = readers.flatMap(({ file, source }) =>
  blankComments(source)
    .split('\n')
    .flatMap((line, i) => (COMPARES_PROJECT.test(line) ? [{ file, at: `${file}:${i + 1}: ${line.trim()}`, code: line }] : []))
);

describe('which project a remote run belongs to', () => {
  it('scans the files that read remote runs, and knows the comparison it bans', () => {
    const files = readers.map((r) => r.file);
    for (const file of [
      'server/src/agents/agents.service.ts',
      'server/src/orchestrator/remote-starting.service.ts',
      'client/src/lib/tracker.ts',
      'client/src/lib/runs-list.ts',
      'client/src/lib/pr-run.ts'
    ]) {
      expect(files).toContain(file);
    }
    for (const banned of ['find((r) => r.project === project && r.host', '(m) => m.run.project === projectFilter', 'item.projectPath !== run.project']) {
      expect(COMPARES_PROJECT.test(banned)).toBe(true);
    }
    expect(COMPARES_PROJECT.test("typeof r.project === 'string'")).toBe(false);
    expect(COMPARES_PROJECT.test('runIsOf(run, item.projectPath)')).toBe(false);
  });

  it('is asked through runIsOf, never by comparing `.project`', () => {
    expect(hits.filter((h) => !EXCEPTIONS.some((e) => e.file === h.file && h.code.includes(e.code))).map((h) => h.at)).toEqual([]);
  });

  it('lists no exception the source no longer has', () => {
    expect(EXCEPTIONS.filter((e) => !hits.some((h) => h.file === e.file && h.code.includes(e.code))).map((e) => `${e.file}: ${e.code}`)).toEqual([]);
  });
});
