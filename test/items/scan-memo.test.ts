import { execFileSync } from 'node:child_process';
import { readFileSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { __resetGitDateMemo } from '../../server/src/items/git-dates.util';
import { __resetScanMemo, __scanReadCount, scanProject } from '../../server/src/items/scan.util';
import type { RegistryProject } from '../../shared/types';
import { item, makeProject } from '../helpers/store';

/**
 * #747: `scanProject`'s per-file parse memo. Real files on disk, because what is under test is which filesystem changes move the stat fingerprint the memo is
 * keyed on — a stubbed `fs` would only test the stub. `__scanReadCount()` counts item-file reads, so "served from the memo" is asserted, not inferred.
 */

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

beforeEach(() => {
  __resetScanMemo();
  __resetGitDateMemo();
});

function store(): { root: string; project: RegistryProject } {
  const root = makeProject('scan-memo', [
    { leaf: 'bugs/open', filename: 'bug-1.md', content: item('bug-1', 'First', '## Cause\n\nx\n', 'tags: a, b\n') },
    { leaf: 'tasks/open', filename: 'task-1.md', content: item('task-1', 'Second', '## Plan\n\n1. do it\n') },
    { leaf: 'ideas/done', filename: 'idea-1.md', content: item('idea-1', 'Third', 'body\n') }
  ]);
  dirs.push(root);
  return { root, project: { name: 'p', path: root, createdAt: '2026-01-01' } };
}

/** Writes `text` the way `backlog.mjs` does: a temp file beside it, then `rename` — a new inode. */
function atomicWrite(file: string, text: string): void {
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, text);
  renameSync(tmp, file);
}

function git(cwd: string, ...args: string[]): void {
  execFileSync('git', ['-c', 'user.email=t@example.com', '-c', 'user.name=t', '-c', 'commit.gpgsign=false', ...args], { cwd, stdio: 'pipe' });
}

describe('scanProject memo', () => {
  it('reads each file once across two scans of an unchanged 3-item store, and answers identical rows', async () => {
    const { project } = store();
    const first = await scanProject(project);
    const second = await scanProject(project);
    expect(first.items).toHaveLength(3);
    expect(second).toEqual(first);
    expect(__scanReadCount()).toBe(3);
  });

  it('re-reads exactly the one file rewritten by temp + rename, and serves its new frontmatter', async () => {
    const { root, project } = store();
    await scanProject(project);
    atomicWrite(join(root, 'backlog/bugs/open/bug-1.md'), item('bug-1', 'Renamed', '## Cause\n\nx\n'));
    const again = await scanProject(project);
    expect(again.items.find((i) => i.id === 'bug-1')?.title).toBe('Renamed');
    expect(__scanReadCount()).toBe(4);
  });

  it('sees an in-place edit that keeps the byte length and the mtime (ctime still moves)', async () => {
    const { root, project } = store();
    const file = join(root, 'backlog/tasks/open/task-1.md');
    // A whole-second mtime, so restoring it below is exact — a sub-millisecond one would not survive the round trip and the case would pass on mtime alone.
    const T = Math.floor(Date.now() / 1000) - 60;
    utimesSync(file, T, T);
    await scanProject(project);
    const before = statSync(file);
    const text = readFileSync(file, 'utf8');
    // Same length, same inode, mtime restored: only ctime is left to move, and it must be enough.
    writeFileSync(file, text.replace('Second', 'Seconb'));
    utimesSync(file, T, T);
    const after = statSync(file);
    expect([after.size, after.ino, after.mtimeMs]).toEqual([before.size, before.ino, before.mtimeMs]);
    const again = await scanProject(project);
    expect(again.items.find((i) => i.id === 'task-1')?.title).toBe('Seconb');
  });

  it('drops a deleted file from the next scan without reporting an error', async () => {
    const { root, project } = store();
    await scanProject(project);
    rmSync(join(root, 'backlog/ideas/done/idea-1.md'));
    const again = await scanProject(project);
    expect(again.items.map((i) => i.id).sort()).toEqual(['bug-1', 'task-1']);
    expect(again.errors).toEqual([]);
  });

  it('reports a malformed file on every scan with the same text, reading it once', async () => {
    const { root, project } = store();
    writeFileSync(join(root, 'backlog/bugs/open/bug-9.md'), '---\ntitle: no id\n---\n\nbody\n');
    const first = await scanProject(project);
    const second = await scanProject(project);
    expect(first.errors).toHaveLength(1);
    expect(first.errors[0]).toContain('bug-9.md: ');
    expect(second.errors).toEqual(first.errors);
    expect(__scanReadCount()).toBe(4);
  });

  it('hands out fresh rows: mutating a returned title or tags does not reach the next scan', async () => {
    const { project } = store();
    const first = await scanProject(project);
    const row = first.items.find((i) => i.id === 'bug-1')!;
    row.title = 'mutated';
    row.tags.push('poison');
    const second = await scanProject(project);
    const again = second.items.find((i) => i.id === 'bug-1')!;
    expect(again.title).toBe('First');
    expect(again.tags).toEqual(['a', 'b']);
  });

  it('never freezes lastCommit: a commit between scans moves the date while the file is not re-read', async () => {
    const { root, project } = store();
    git(root, 'init', '-q', '.');
    const first = await scanProject(project);
    expect(first.items.every((i) => i.lastCommit === '')).toBe(true);
    git(root, 'add', '-A');
    git(root, 'commit', '-q', '-m', 'one');
    const reads = __scanReadCount();
    const second = await scanProject(project);
    expect(second.items.every((i) => i.lastCommit !== '')).toBe(true);
    expect(__scanReadCount()).toBe(reads);
  });

  it('applies the registry entry per scan: a new name for the same path reaches every row', async () => {
    const { project } = store();
    await scanProject(project);
    const renamed = await scanProject({ ...project, name: 'renamed' });
    expect(renamed.items.every((i) => i.project === 'renamed')).toBe(true);
    expect(__scanReadCount()).toBe(3);
  });
});
