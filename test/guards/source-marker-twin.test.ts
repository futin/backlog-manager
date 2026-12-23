import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { TRACKER_SOURCE_KINDS, resolveSource } from '../../server/src/items/sources/resolve.util';
import { isRepo } from '../../server/src/tracker/github.client';
import { runMjs } from '../helpers/mjs-twin';

/**
 * #657: which store a project keeps its items in is read from its committed `backlog/source.json` by four hand copies of one rule — the server's
 * `resolveSource` (plus `isRepo` on the marker's repo, which every server reader of a tracker marker applies before using it), `backlog.mjs`'s `sourceMode`,
 * `orchestrate.mjs`'s `projectSource` and `tick-lib.mjs`'s `projectSource`. A skill's `tools/` imports nothing from `server/` and nothing from another skill,
 * so the copies cannot share code; until this guard only their comments named each other.
 *
 * The rule has one load-bearing negative, and it is what this suite is for: a marker that is there and cannot be honoured — unreadable, not JSON, not an
 * object, another kind, a github marker with no usable repo — is NEVER read as `files`. A copy that fell back would groom, execute or write item files in a
 * project whose items live on a tracker. So the copies are compared by VERDICT — files, github or unsupported — and not by their messages or return shapes,
 * which differ on purpose (the server keeps a reason, orchestrate throws, backlog.mjs returns `bad`). Every verdict is stated by hand in `CASES`.
 *
 * A red case means the copies disagree — change ALL FOUR, never only the side this suite reads.
 */
type Verdict = 'files' | 'github' | 'unsupported';

type Case = { name: string; marker: string | { dir: true } | null; want: Verdict };

const CASES: Case[] = [
  { name: 'no marker', marker: null, want: 'files' },
  { name: 'explicit files', marker: '{"kind":"files"}', want: 'files' },
  { name: 'github with a repo', marker: '{"kind":"github","repo":"futin/backlog-manager"}', want: 'github' },
  { name: 'github with no repo', marker: '{"kind":"github"}', want: 'unsupported' },
  { name: 'github with a repo of three parts', marker: '{"kind":"github","repo":"a/b/c"}', want: 'unsupported' },
  { name: 'github with a repo holding a space', marker: '{"kind":"github","repo":"a b/c"}', want: 'unsupported' },
  // #887: `..` in a URL path climbs out of `/repos/`, so neither half may be only dots. A name that merely holds dots is a real one.
  { name: 'github with the repo ../user', marker: '{"kind":"github","repo":"../user"}', want: 'unsupported' },
  { name: 'github with the repo ../..', marker: '{"kind":"github","repo":"../.."}', want: 'unsupported' },
  { name: 'github with the repo a/..', marker: '{"kind":"github","repo":"a/.."}', want: 'unsupported' },
  { name: 'github with the repo ./a', marker: '{"kind":"github","repo":"./a"}', want: 'unsupported' },
  { name: 'github with the repo a/.', marker: '{"kind":"github","repo":"a/."}', want: 'unsupported' },
  { name: 'github with the repo x/.github', marker: '{"kind":"github","repo":"x/.github"}', want: 'github' },
  { name: 'github with the repo a.b/c..d', marker: '{"kind":"github","repo":"a.b/c..d"}', want: 'github' },
  { name: 'github with a non-string repo', marker: '{"kind":"github","repo":7}', want: 'unsupported' },
  { name: 'an unknown kind', marker: '{"kind":"gitlab","repo":"a/b"}', want: 'unsupported' },
  { name: 'a non-string kind', marker: '{"kind":1}', want: 'unsupported' },
  { name: 'no kind', marker: '{}', want: 'unsupported' },
  { name: 'an array', marker: '[]', want: 'unsupported' },
  { name: 'null', marker: 'null', want: 'unsupported' },
  { name: 'invalid JSON', marker: '{"kind":', want: 'unsupported' },
  { name: 'an empty file', marker: '', want: 'unsupported' },
  { name: 'a directory named source.json', marker: { dir: true }, want: 'unsupported' },
];

function project(c: Case): string {
  const root = mkdtempSync(join(tmpdir(), 'source-marker-twin-'));
  const backlog = join(root, 'backlog');
  mkdirSync(backlog);
  const marker = join(backlog, 'source.json');
  if (typeof c.marker === 'string') writeFileSync(marker, c.marker);
  else if (c.marker !== null) mkdirSync(marker);
  return root;
}

function serverVerdict(root: string): Verdict {
  const r = resolveSource(root, TRACKER_SOURCE_KINDS);
  if (r.kind === 'files') return 'files';
  if (r.kind === 'tracker' && r.marker.kind === 'github' && isRepo(r.marker.repo)) return 'github';
  return 'unsupported';
}

describe('the source marker is one rule in the server, backlog.mjs, orchestrate.mjs and tick-lib.mjs', () => {
  const roots = CASES.map(project);
  const tools = runMjs<Array<{ backlog: Verdict; orchestrate: Verdict; tick: Verdict }>>(
    {
      backlog: 'skills/backlog/tools/backlog.mjs',
      orchestrate: 'skills/backlog-orchestrate/tools/orchestrate.mjs',
      tick: 'skills/backlog-tick/tools/tick-lib.mjs',
    },
    `const { join } = await import('node:path');
     const fromBacklog = (r) => (r.kind === 'api' ? 'github' : r.kind === 'files' ? 'files' : 'unsupported');
     const fromOrchestrate = (root) => {
       try { return m.orchestrate.projectSource(root); } catch { return 'unsupported'; }
     };
     return input.map((root) => ({
       backlog: fromBacklog(m.backlog.sourceMode(join(root, 'backlog'))),
       orchestrate: fromOrchestrate(root),
       tick: m.tick.projectSource(root),
     }));`,
    roots
  );

  it.each(CASES.map((c, i) => [c.name, c.want, i] as const))('%s reads as %s on every side', (_name, want, i) => {
    expect({ server: serverVerdict(roots[i]), ...tools[i] }).toEqual({ server: want, backlog: want, orchestrate: want, tick: want });
  });
});
