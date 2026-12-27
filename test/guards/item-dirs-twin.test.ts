import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { runMjs } from '../helpers/mjs-twin';

/**
 * The store's leaf directories are written twice — `LEAF_DIRS` in `skills/backlog/tools/backlog.mjs` (the original, what `init` creates) and `ITEM_DIRS` in
 * `skills/backlog-execute/tools/low-risk.mjs`, copied because a skill's tools import nothing from another skill's. low-risk drops an item file in one of them as
 * execute's own bookkeeping; a leaf directory only the store knows would have that `open/` → `done/` rename judged as real work, so low-risk auto-merge would be
 * refused for every such item, and one only low-risk knows would let a file that is no item through unjudged.
 *
 * Neither list is exported, so both are read by what they DO: the directories a real `init` leaves on disk, and the directories `classify` exempts out of a
 * grid wider than the store. `EXPECTED` is stated by hand, so a red case names the copy that moved. A red case means the copies disagree — change BOTH.
 */
const EXPECTED = [
  'bugs/done',
  'bugs/open',
  'ideas/done',
  'ideas/open',
  'out-of-scope',
  'refactors/done',
  'refactors/open',
  'tasks/done',
  'tasks/open'
];

const SECTIONS = ['bugs', 'ideas', 'tasks', 'refactors', 'out-of-scope'];
/** Every section flat and with each lifecycle directory, so an entry only low-risk has is seen as well as one it lacks. */
const GRID = SECTIONS.flatMap((s) => [s, `${s}/open`, `${s}/done`, `${s}/archive`]);

interface Answer {
  created: string[];
  exempt: string[];
}

describe('ITEM_DIRS (low-risk.mjs) twins LEAF_DIRS (backlog.mjs)', () => {
  const answer = runMjs<Answer>(
    { backlog: 'skills/backlog/tools/backlog.mjs', lowRisk: 'skills/backlog-execute/tools/low-risk.mjs' },
    `const fs = (await import('node:fs')).default;
     const path = (await import('node:path')).default;
     m.backlog.init(input.store);
     // A leaf is a directory holding no directory; the store's README is a file and never counts.
     const leaves = (rel) => {
       const below = fs.readdirSync(path.join(input.store, rel), { withFileTypes: true }).filter((e) => e.isDirectory());
       return below.length === 0 ? [rel] : below.flatMap((e) => leaves(path.posix.join(rel, e.name)));
     };
     const created = leaves('').sort();
     // An exempt entry is dropped before anything is judged, so a change holding nothing else is an empty diff.
     const isExempt = (dir) => m.lowRisk.classify([
       { status: 'M', path: 'backlog/' + dir + '/x.md', oldMode: '100644', newMode: '100644', added: 1, deleted: 0 }
     ]).reason === 'empty diff';
     return { created, exempt: [...new Set([...input.grid, ...created])].filter(isExempt).sort() };`,
    { store: join(mkdtempSync(join(tmpdir(), 'item-dirs-twin-')), 'backlog'), grid: GRID }
  );

  it('backlog.mjs init creates exactly these leaf directories', () => {
    expect(answer.created).toEqual(EXPECTED);
  });

  it('low-risk.mjs exempts an item file in exactly these directories', () => {
    expect(answer.exempt).toEqual(EXPECTED);
  });
});
