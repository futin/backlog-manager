import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

import { lastCommitDates } from './git-dates.util';
import { ItemParseError, clampPhase, deriveGroomed, parseElapsed, parseFrontmatter, parsePoints } from './parse.util';
import type { BacklogItem, ItemStatus, RegistryProject, Section } from '../../../shared/types';

/**
 * The nine leaf directories a store is defined to have — the same list
 * backlog.mjs's LEAF_DIRS creates. The directory IS the item's section and
 * status; nothing in the file repeats it.
 *
 * This list is the reason "the server picks a new section up from the
 * directory" is only half true. `section` does come from the directory rather
 * than from the file — but from THIS table of directories, not from whatever
 * happens to exist on disk, so a new section is two rows here as well as two
 * entries in LEAF_DIRS. Deliberately still a hand-written mirror: importing
 * LEAF_DIRS would drag a .mjs module into the Nest build to save two lines,
 * and the mirror is asserted by test/items/items.test.ts scanning a real store.
 */
const LEAVES: { section: Section; status: ItemStatus; rel: string }[] = [
  { section: 'bugs', status: 'open', rel: 'bugs/open' },
  { section: 'bugs', status: 'done', rel: 'bugs/done' },
  { section: 'ideas', status: 'open', rel: 'ideas/open' },
  { section: 'ideas', status: 'done', rel: 'ideas/done' },
  { section: 'tasks', status: 'open', rel: 'tasks/open' },
  { section: 'tasks', status: 'done', rel: 'tasks/done' },
  { section: 'refactors', status: 'open', rel: 'refactors/open' },
  { section: 'refactors', status: 'done', rel: 'refactors/done' },
  { section: 'out-of-scope', status: 'terminal', rel: 'out-of-scope' }
];

/**
 * The per-file parse memo (#747). Before it every `scanProject` read and parsed every item file of the store — `done/` included — on every board load, every
 * 15 s client poll while a tracker syncs, both hub tiles of every 60 s hub poll, and every dispatch's `FilesSource.find`. Now each scan still walks the
 * directories and stats every file, but reads and parses a file only when its stat fingerprint moved.
 * `done/` is not skipped while its directory's mtime stands still (#826): an in-place edit of a file does not move it, so that memo would serve a stale row.
 *
 * The key is `ino`, `size`, `mtimeMs` and `ctimeMs` together. `ino` because `backlog.mjs` writes by temp file + rename, so an edit is a new inode even inside
 * one mtime tick; `ctime` because a hand edit that restores the mtime (`touch -r`, an editor preserving it) still moves it — and nothing in userland can set
 * ctime back. A memo, not a stale cache, for the same reason the commit-date memo one file over is one: it is keyed on what moves whenever the answer can.
 *
 * What it holds is everything a row derives from the FILE ALONE. `lastCommit` is applied on every scan from `lastCommitDates`, which is keyed on git, not on
 * the file, and must never be frozen in here; `project` and `projectPath` come from the registry entry and are applied per scan too, so a renamed entry is
 * never served the old name. A parse failure is memoised as its error text under the same key, so a broken file costs one stat per scan and is still reported
 * on every scan, word for word.
 *
 * Outer key: the project path. Each scan builds a fresh inner map from the files it saw and swaps it in, so a deleted or moved file's entry is gone after the
 * next scan. A project dropped from the registry leaves its last map behind; that is bounded by the projects ever registered in this process and accepted.
 *
 * The stat stays synchronous, and that was measured (#1049; 2026-12-29, WSL2, 5,000 files in one directory). `statSync` over all of them takes 12–17 ms.
 * `fs/promises` `stat` through one `Promise.all` takes 214–282 ms and holds the event loop for 202–271 ms of it, so it is worse on both counts; in batches of
 * 64 it takes 263–278 ms with stalls of at most 5 ms, which makes every board load about 260 ms slower to save about 15 ms of blocking. Measure again when a
 * store holds tens of thousands of item files.
 */
type MemoRow = Omit<BacklogItem, 'lastCommit' | 'project' | 'projectPath'>;
interface Entry {
  key: string;
  row: MemoRow | null;
  error: string | null;
}
const memo = new Map<string, Map<string, Entry>>();
let reads = 0;

/** Test-only: cases reuse temp paths, so the memo has to be droppable. Mirrors `__resetGitDateMemo`. */
export function __resetScanMemo(): void {
  memo.clear();
  reads = 0;
}

/** Test-only: how many item files were read off disk — proves a memo hit does not read. Mirrors `__gitSpawnCount`. */
export function __scanReadCount(): number {
  return reads;
}

/** The `points` key, or none: `parsePoints` answers `undefined` for a missing and a malformed value alike, and an `undefined` key would still be a key. */
function pointsKey(raw: string | undefined): Pick<BacklogItem, 'points'> {
  const points = parsePoints(raw);
  return points === undefined ? {} : { points };
}

/** Reads and parses one item file into everything that does not come from git or the registry; throws what the scan reports. */
function parseRow(abs: string, leaf: { section: Section; status: ItemStatus }): MemoRow {
  reads++;
  const { fm, body } = parseFrontmatter(readFileSync(abs, 'utf8'));
  if (!fm.fields.id || !fm.fields.title) {
    throw new ItemParseError('frontmatter is missing id or title');
  }
  return {
    id: fm.fields.id,
    title: fm.fields.title,
    created: fm.fields.created ?? '',
    started: fm.fields.started ?? '',
    // The kebab-to-camel mapping for Task 4's four new keys lives here
    // and only here — see BacklogItem in shared/types.ts for what each
    // field means and why phase/the elapsed buckets clamp instead of
    // rejecting a hand-edited value.
    updated: fm.fields.updated ?? '',
    phase: clampPhase(fm.fields.phase),
    groomElapsed: parseElapsed(fm.fields['groom-elapsed']),
    executeElapsed: parseElapsed(fm.fields['execute-elapsed']),
    // The token buckets go through the SAME parseElapsed, deliberately
    // rather than a second parser of their own: the shape on disk is
    // identical (a plain unsigned integer the CLI accumulates and
    // refuses to corrupt) and so is the right degrade — a hand-edited
    // value must read as 0, never 500 a board. See BacklogItem.groomTokens
    // in shared/types.ts for what the number counts and, more
    // importantly, what it deliberately does not.
    groomTokens: parseElapsed(fm.fields['groom-tokens']),
    executeTokens: parseElapsed(fm.fields['execute-tokens']),
    // Passed through verbatim, not clamped against 'chore'|'debt' — see
    // BacklogItem.kind in shared/types.ts for why this one differs from
    // `phase` above: the client's badge simply doesn't render for a value
    // it doesn't know, so there is nothing here to collapse an unknown
    // value into.
    kind: fm.fields.kind ?? '',
    tags: fm.tags,
    // `plan-review:` is read by PRESENCE, exactly as the tool reads `runner-fix:` — any value but `false` (trimmed, case-insensitive) counts — and
    // mapped to `true` or NO key, never `false`, by the conditional spread `runnerFix` uses on the tracker side, so `'planReview' in item` means what it
    // says. This is the working tree, deliberately: a line deleted but not yet committed still disables Run, the conservative direction (the tick and
    // orchestrate read `<base>`). See BacklogItem.planReview in shared/types.ts for the other writer and the ladder it feeds.
    ...(fm.fields['plan-review'] !== undefined && fm.fields['plan-review'].toLowerCase() !== 'false' ? { planReview: true as const } : {}),
    // The files half of the score — the tracker's is its label, in `map-issue.ts`.
    ...pointsKey(fm.fields.points),
    section: leaf.section,
    status: leaf.status,
    groomed: deriveGroomed(leaf.section, body),
    path: abs,
    // A literal, not a parameter: this function IS the files source, so
    // every row it produces came from the files adapter by definition
    // (task-43). A tracker adapter stamps its own kind in its own reader.
    source: 'files',
    // The three tracker fields task-45 added, at their files values and
    // all three literals for the same reason `source` is one: a file has
    // nowhere to link to, nobody assigned to it, and a section that came
    // from the directory it lives in rather than from a label that could
    // be missing. See BacklogItem in shared/types.ts for why `url` and
    // `assignee` are `null` rather than `''` and why nothing derived may
    // read `untyped`.
    url: null,
    assignee: null,
    untyped: false
  };
}

/**
 * Reads one project's whole store. Tolerant the way `backlog.mjs board` is:
 * a malformed file is reported in `errors` (path-prefixed) rather than
 * aborting the scan — one bad fence must not blind the board to the other
 * nine items. A missing leaf directory is a partially-scaffolded store, not
 * an error. readdirSync is sorted so the index is deterministic across
 * filesystems.
 */
export async function scanProject(project: RegistryProject): Promise<{ items: BacklogItem[]; errors: string[] }> {
  const items: BacklogItem[] = [];
  const errors: string[] = [];
  const backlog = join(project.path, 'backlog');
  // Once per scan, not per item: it shells out to git (async since #277, so a
  // slow repository delays this scan without freezing the process).
  const commits = await lastCommitDates(project.path);
  const previous = memo.get(project.path);
  const seen = new Map<string, Entry>();

  for (const leaf of LEAVES) {
    const dir = join(backlog, leaf.rel);
    if (!existsSync(dir)) continue;
    // The directory read gets its own `try`, apart from the per-file one below (#719). Outside any `try` an `EACCES` (a mode-000 leaf) or an `ENOTDIR` (a
    // file named `bugs/open`) threw out of this function, out of `ItemsService.index()` and `projects()` — neither catches per project — and turned
    // `GET /api/items` and `GET /api/projects` into a 500 for EVERY registered project. Now it is one path-prefixed entry in `errors`, the same shape a
    // bad file gets, and the scan moves on to the next leaf. `existsSync` above stays the missing-is-not-an-error check: a partially-scaffolded store.
    let names: string[];
    try {
      names = readdirSync(dir).sort();
    } catch (e) {
      errors.push(`${dir}: ${e instanceof Error ? e.message : String(e)}`);
      continue;
    }
    for (const name of names) {
      if (!name.endsWith('.md')) continue;
      const abs = join(dir, name);
      let key: string;
      try {
        const st = statSync(abs);
        key = `${st.ino}:${st.size}:${st.mtimeMs}:${st.ctimeMs}`;
      } catch {
        // Gone between the readdir and the stat: an item `move` archived mid-scan. Skipped silently rather than reported, because a move is not an error —
        // the next scan finds it in its new leaf. (Before the memo the same race failed the read into `errors`; skipping is the truer answer.)
        continue;
      }
      let entry = previous?.get(abs);
      if (entry === undefined || entry.key !== key) {
        try {
          entry = { key, row: parseRow(abs, leaf), error: null };
        } catch (e) {
          entry = { key, row: null, error: `${abs}: ${e instanceof Error ? e.message : String(e)}` };
        }
      }
      seen.set(abs, entry);
      if (entry.row === null) {
        errors.push(entry.error ?? `${abs}: unreadable`);
        continue;
      }
      // A fresh object every scan, `tags` copied too, never the memoised row: a caller that mutates what it was handed must not poison the next scan.
      items.push({
        ...entry.row,
        tags: [...entry.row.tags],
        // Built as a literal POSIX path, not via join(), to match the shape
        // `git log --relative` prints on every platform.
        lastCommit: commits.get(`backlog/${leaf.rel}/${name}`) ?? '',
        project: project.name,
        projectPath: project.path
      });
    }
  }

  memo.set(project.path, seen);
  return { items, errors };
}
