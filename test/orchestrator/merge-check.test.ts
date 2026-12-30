import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
// `import fs = require(...)`, not `import * as fs from 'node:fs'`: the
// latter compiles (esModuleInterop, this repo's tsconfig) through TS's own
// __importStar helper, which re-wraps every property as a non-configurable
// getter on a NEW object — jest.spyOn then throws "Cannot redefine
// property" on it, and even if it didn't, spying on that wrapper would never
// touch the actual `node:fs` module object merge-check.util.ts's plain named
// import calls into. `import fs = require(...)` compiles to a bare
// `require("node:fs")`, the same singleton Node hands back everywhere else,
// with every property still configurable.
import fs = require('node:fs');
import os = require('node:os');
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Test } from '@nestjs/testing';
import type { INestApplication } from '@nestjs/common';
import request from 'supertest';

import { mergeCheck } from '../../server/src/agents/merge-check.util';
import { mergeAllowRules } from '../../shared/agent';
import { AppModule } from '../../server/src/app.module';
import { REGISTRY_FILE } from '../../server/src/registry/registry.service';
import { listenLoopback } from '../helpers/app';
import { makeRegistry } from '../helpers/store';

/** Writes `{ permissions: { allow } }` under `<root>/.claude/<filename>` and returns its path. */
function writeAllow(root: string, filename: 'settings.local.json' | 'settings.json', allow: unknown): string {
  const dir = join(root, '.claude');
  mkdirSync(dir, { recursive: true });
  const file = join(dir, filename);
  writeFileSync(file, JSON.stringify({ permissions: { allow } }));
  return file;
}

/** Writes a whole `permissions` object under `<root>/.claude/<filename>` and returns its path. */
function writePermissions(root: string, filename: 'settings.local.json' | 'settings.json', permissions: Record<string, unknown>): string {
  return writeRaw(root, filename, JSON.stringify({ permissions }));
}

/** Writes arbitrary (possibly non-JSON) text under `<root>/.claude/<filename>` and returns its path. */
function writeRaw(root: string, filename: string, contents: string): string {
  const dir = join(root, '.claude');
  mkdirSync(dir, { recursive: true });
  const file = join(dir, filename);
  writeFileSync(file, contents);
  return file;
}

describe('mergeCheck (util)', () => {
  let projectRoot: string;
  let homeRoot: string;

  beforeEach(() => {
    // Two separate roots per case, neither ever containing a `.claude`
    // directory unless a case writes one — this is what lets case 5 (no
    // settings files at all) and every "only file X exists" case stay
    // unambiguous.
    projectRoot = mkdtempSync(join(tmpdir(), 'bm-merge-check-project-'));
    homeRoot = mkdtempSync(join(tmpdir(), 'bm-merge-check-home-'));
    // Where Claude Code runs, `~/.claude` exists whether or not it holds settings. A home without it is one this process cannot see (#1027, below).
    mkdirSync(join(homeRoot, '.claude'));
  });

  afterEach(() => {
    rmSync(projectRoot, { recursive: true, force: true });
    rmSync(homeRoot, { recursive: true, force: true });
  });

  it('case 1: covers from project settings.local.json', () => {
    const file = writeAllow(projectRoot, 'settings.local.json', mergeAllowRules(projectRoot));
    expect(mergeCheck(projectRoot, homeRoot)).toEqual({ covered: true, source: file, missing: [], blocked: [], unread: [] });
  });

  it('case 2: covers from project settings.json when no local override exists', () => {
    const file = writeAllow(projectRoot, 'settings.json', mergeAllowRules(projectRoot));
    expect(mergeCheck(projectRoot, homeRoot)).toEqual({ covered: true, source: file, missing: [], blocked: [], unread: [] });
  });

  it('case 3: covers from home settings.json when neither project file exists', () => {
    const file = writeAllow(homeRoot, 'settings.json', mergeAllowRules(projectRoot));
    expect(mergeCheck(projectRoot, homeRoot)).toEqual({ covered: true, source: file, missing: [], blocked: [], unread: [] });
  });

  it('case 4: precedence — settings.local.json wins even when a lower file also covers', () => {
    // Deliberately skips the middle tier (project settings.json) so this
    // proves an explicit precedence ORDER rather than merely "the first
    // file that happens to exist" — local.json must win over home
    // settings.json even with nothing in between.
    const local = writeAllow(projectRoot, 'settings.local.json', mergeAllowRules(projectRoot));
    writeAllow(homeRoot, 'settings.json', mergeAllowRules(projectRoot));
    expect(mergeCheck(projectRoot, homeRoot)).toEqual({ covered: true, source: local, missing: [], blocked: [], unread: [] });
  });

  it('case 5: no settings files at all', () => {
    expect(mergeCheck(projectRoot, homeRoot)).toEqual({ covered: false, source: null, missing: mergeAllowRules(projectRoot), blocked: [], unread: [] });
  });

  it('case 6: malformed JSON degrades to not covered, and never throws', () => {
    writeRaw(projectRoot, 'settings.local.json', '{ this is not json');
    expect(() => mergeCheck(projectRoot, homeRoot)).not.toThrow();
    expect(mergeCheck(projectRoot, homeRoot)).toEqual({ covered: false, source: null, missing: mergeAllowRules(projectRoot), blocked: [], unread: [join(projectRoot, '.claude', 'settings.local.json')] });
  });

  it('case 7: permissions.allow as a string instead of an array degrades to not covered', () => {
    writeRaw(projectRoot, 'settings.local.json', JSON.stringify({ permissions: { allow: 'Bash(git merge:*)' } }));
    expect(() => mergeCheck(projectRoot, homeRoot)).not.toThrow();
    expect(mergeCheck(projectRoot, homeRoot)).toEqual({ covered: false, source: null, missing: mergeAllowRules(projectRoot), blocked: [], unread: [] });
  });

  // --- #269: the rule has to match the command the run REALLY issues -------
  //
  // The merge is `git -C "<base tree>" merge --no-ff …` (SKILL.md §9) and the
  // preflight probe is `git merge --no-ff … HEAD` (SKILL.md §2), so a rule
  // only counts when it matches both — the `-C` in the one and its absence in
  // the other are the whole of this bug.

  it('case 8: Bash(git merge:*) alone does not cover — the real merge starts git -C, not git merge', () => {
    writeAllow(projectRoot, 'settings.local.json', ['Bash(git merge:*)']);
    expect(mergeCheck(projectRoot, homeRoot)).toEqual({ covered: false, source: null, missing: [mergeAllowRules(projectRoot)[1]], blocked: [], unread: [] });
  });

  it('case 8a: the -C merge rule alone does not cover — the probe has no -C and would still be classified', () => {
    writeAllow(projectRoot, 'settings.local.json', ['Bash(git -C * merge --no-ff *)']);
    expect(mergeCheck(projectRoot, homeRoot)).toEqual({ covered: false, source: null, missing: [mergeAllowRules(projectRoot)[0]], blocked: [], unread: [] });
  });

  it('case 8b: rules naming --no-edit miss the tracker merge, whose three -m flags replace it', () => {
    writeAllow(projectRoot, 'settings.local.json', ['Bash(git merge --no-ff --no-edit *)', 'Bash(git -C * merge --no-ff --no-edit *)']);
    expect(mergeCheck(projectRoot, homeRoot)).toEqual({ covered: false, source: null, missing: mergeAllowRules(projectRoot), blocked: [], unread: [] });
  });

  it('case 8c: the colon form of the same pair covers too — `:*` is a trailing ` *`', () => {
    const file = writeAllow(projectRoot, 'settings.local.json', ['Bash(git merge --no-ff:*)', 'Bash(git -C:*)']);
    expect(mergeCheck(projectRoot, homeRoot)).toEqual({ covered: true, source: file, missing: [], blocked: [], unread: [] });
  });

  // Claude Code unions `permissions.allow` across its settings files, so a pair split between any two of them grants both commands. `source` names ONE file,
  // and no one file covers here, so it stays null beside `covered: true`.
  it.each([
    ['settings.json (shared) and settings.local.json', 'project', 'settings.json', 'project', 'settings.local.json'],
    ['settings.local.json and home settings.json', 'project', 'settings.local.json', 'home', 'settings.json'],
    ['settings.json (shared) and home settings.json', 'project', 'settings.json', 'home', 'settings.json']
  ] as const)('case 8d: a pair split across %s covers, with no single source', (_label, probeRoot, probeFile, mergeRoot, mergeFile) => {
    const roots = { project: projectRoot, home: homeRoot };
    const [probeRule, mergeRule] = mergeAllowRules(projectRoot);
    writeAllow(roots[probeRoot], probeFile, [probeRule]);
    writeAllow(roots[mergeRoot], mergeFile, [mergeRule]);
    expect(mergeCheck(projectRoot, homeRoot)).toEqual({ covered: true, source: null, missing: [], blocked: [], unread: [] });
  });

  it('case 8i: the same half of the pair in every file still does not cover', () => {
    const [probeRule] = mergeAllowRules(projectRoot);
    writeAllow(projectRoot, 'settings.local.json', [probeRule]);
    writeAllow(projectRoot, 'settings.json', [probeRule]);
    writeAllow(homeRoot, 'settings.json', [probeRule]);
    expect(mergeCheck(projectRoot, homeRoot)).toEqual({ covered: false, source: null, missing: [mergeAllowRules(projectRoot)[1]], blocked: [], unread: [] });
  });

  it('case 8j: one unreadable file does not hide a pair split across the other two', () => {
    const [probeRule, mergeRule] = mergeAllowRules(projectRoot);
    writeRaw(projectRoot, 'settings.local.json', '{ this is not json');
    writeAllow(projectRoot, 'settings.json', [probeRule]);
    writeAllow(homeRoot, 'settings.json', [mergeRule]);
    expect(mergeCheck(projectRoot, homeRoot)).toEqual({ covered: true, source: null, missing: [], blocked: [], unread: [join(projectRoot, '.claude', 'settings.local.json')] });
  });

  it('case 8f: the recommended pair for ANOTHER project does not cover this one — the merge rule names its path', () => {
    writeAllow(projectRoot, 'settings.local.json', mergeAllowRules(join(projectRoot, 'other')));
    expect(mergeCheck(projectRoot, homeRoot)).toEqual({ covered: false, source: null, missing: [mergeAllowRules(projectRoot)[1]], blocked: [], unread: [] });
  });

  it('case 8g: a wildcard -C rule still counts as covering — the check reports what a file grants, not what the hint recommends', () => {
    const file = writeAllow(projectRoot, 'settings.local.json', ['Bash(git merge --no-ff *)', 'Bash(git -C * merge --no-ff *)']);
    expect(mergeCheck(projectRoot, homeRoot)).toEqual({ covered: true, source: file, missing: [], blocked: [], unread: [] });
  });

  it('case 8h: no recommended rule has a * before the subcommand, where it would also match git -c (code execution)', () => {
    for (const rule of mergeAllowRules('/abs/project')) {
      expect(rule.indexOf('*')).toBeGreaterThan(rule.indexOf(' merge '));
    }
  });

  it('case 8e: an exact rule (no wildcard) for one merge never covers the next', () => {
    writeAllow(projectRoot, 'settings.local.json', [`Bash(git -C "${projectRoot}" merge --no-ff --no-edit refs/heads/backlog/task-1)`, 'Bash(git merge --no-ff *)']);
    expect(mergeCheck(projectRoot, homeRoot)).toEqual({ covered: false, source: null, missing: [mergeAllowRules(projectRoot)[1]], blocked: [], unread: [] });
  });

  it('case 9: a broader prefix covers too', () => {
    const file = writeAllow(projectRoot, 'settings.local.json', ['Bash(git:*)']);
    expect(mergeCheck(projectRoot, homeRoot)).toEqual({ covered: true, source: file, missing: [], blocked: [], unread: [] });
  });

  it('case 9a: bare Bash, and Bash(*), allow every command', () => {
    const file = writeAllow(projectRoot, 'settings.local.json', ['Bash']);
    expect(mergeCheck(projectRoot, homeRoot)).toEqual({ covered: true, source: file, missing: [], blocked: [], unread: [] });
    const star = writeAllow(homeRoot, 'settings.json', ['Bash(*)']);
    mkdirSync(join(projectRoot, 'elsewhere'));
    expect(mergeCheck(join(projectRoot, 'elsewhere'), homeRoot)).toEqual({ covered: true, source: star, missing: [], blocked: [], unread: [] });
  });

  it('case 10: a different git subcommand does not cover', () => {
    writeAllow(projectRoot, 'settings.local.json', ['Bash(git status:*)']);
    expect(mergeCheck(projectRoot, homeRoot)).toEqual({ covered: false, source: null, missing: mergeAllowRules(projectRoot), blocked: [], unread: [] });
  });

  // --- #1027: a deny or an ask rule beats every allow rule, whichever file each is in ------
  //
  // `missing` is [] in most of these: the allow half is complete, so there is nothing to paste — the rule in the way has to go instead.
  describe.each(['deny', 'ask'] as const)('a %s rule', (list) => {
    const allow = ['Bash(git *)'];

    it('that stops git merge is reported, and the settings do not cover', () => {
      writePermissions(projectRoot, 'settings.json', { allow, [list]: ['Bash(git merge *)'] });
      expect(mergeCheck(projectRoot, homeRoot)).toEqual({ covered: false, source: null, missing: [], blocked: ['Bash(git merge *)'], unread: [] });
    });

    it('counts from another file than the allow rule, a lower one in the order included', () => {
      writePermissions(projectRoot, 'settings.local.json', { allow });
      writePermissions(homeRoot, 'settings.json', { [list]: ['Bash(git merge:*)'] });
      expect(mergeCheck(projectRoot, homeRoot)).toEqual({ covered: false, source: null, missing: [], blocked: ['Bash(git merge:*)'], unread: [] });
    });

    it('that stops only the -C merge counts too, and one in two files is listed once', () => {
      writePermissions(projectRoot, 'settings.json', { allow, [list]: ['Bash(git -C *)'] });
      writePermissions(homeRoot, 'settings.json', { [list]: ['Bash(git -C *)'] });
      expect(mergeCheck(projectRoot, homeRoot)).toEqual({ covered: false, source: null, missing: [], blocked: ['Bash(git -C *)'], unread: [] });
    });

    // An exact allow rule never covers, because the next merge is another command. An exact deny rule does stop the one command it spells, and the probe is
    // the same command on every run.
    it('with no wildcard counts when it spells a command of the run', () => {
      writePermissions(projectRoot, 'settings.json', { allow, [list]: ['Bash(git merge --no-ff --no-edit HEAD)'] });
      expect(mergeCheck(projectRoot, homeRoot).blocked).toEqual(['Bash(git merge --no-ff --no-edit HEAD)']);
    });

    it('that is a bare Bash stops everything', () => {
      writePermissions(projectRoot, 'settings.json', { allow, [list]: ['Bash'] });
      expect(mergeCheck(projectRoot, homeRoot)).toMatchObject({ covered: false, blocked: ['Bash'], unread: [] });
    });

    it('for another command changes nothing', () => {
      const file = writePermissions(projectRoot, 'settings.json', { allow, [list]: ['Bash(rm *)', 'Read(./secrets/**)', 'Bash(git merge)'] });
      expect(mergeCheck(projectRoot, homeRoot)).toEqual({ covered: true, source: file, missing: [], blocked: [], unread: [] });
    });

    it('is reported beside the allow rules still missing, which it does not hide', () => {
      writePermissions(projectRoot, 'settings.json', { [list]: ['Bash(git merge *)'] });
      expect(mergeCheck(projectRoot, homeRoot)).toEqual({ covered: false, source: null, missing: mergeAllowRules(projectRoot), blocked: ['Bash(git merge *)'], unread: [] });
    });

    it('in a list that is not an array is no rule, and never throws', () => {
      const file = writePermissions(projectRoot, 'settings.json', { allow, [list]: 'Bash(git merge *)' });
      expect(mergeCheck(projectRoot, homeRoot)).toEqual({ covered: true, source: file, missing: [], blocked: [], unread: [] });
    });
  });

  // --- #1027: a file nobody could read is named, never read as a file without rules ------
  //
  // Every case has allow rules that cover, so `covered: true` is exactly the answer an unseen deny rule would make wrong.
  describe('a settings file it cannot read', () => {
    let local: string;
    beforeEach(() => {
      local = writeAllow(projectRoot, 'settings.local.json', mergeAllowRules(projectRoot));
    });

    it('is named when the home has no .claude at all, as in the Docker stack', () => {
      rmSync(join(homeRoot, '.claude'), { recursive: true });
      expect(mergeCheck(projectRoot, homeRoot)).toEqual({
        covered: true,
        source: local,
        missing: [],
        blocked: [],
        unread: [join(homeRoot, '.claude', 'settings.json')]
      });
    });

    it('is not named when .claude is there and only the file is missing', () => {
      expect(mergeCheck(projectRoot, homeRoot).unread).toEqual([]);
    });

    // Settings kept in a dotfiles directory the container does not mount: the read says "no such file", but there is one.
    it('is named when it is a symlink to somewhere it cannot follow', () => {
      const shared = join(projectRoot, '.claude', 'settings.json');
      const home = join(homeRoot, '.claude', 'settings.json');
      symlinkSync(join(projectRoot, 'not-mounted', 'project.json'), shared);
      symlinkSync(join(projectRoot, 'not-mounted', 'home.json'), home);
      expect(mergeCheck(projectRoot, homeRoot)).toMatchObject({ covered: true, unread: [shared, home] });
    });

    it('is named when its .claude is such a symlink, in the project and in the home', () => {
      for (const root of [projectRoot, homeRoot]) {
        rmSync(join(root, '.claude'), { recursive: true });
        symlinkSync(join(projectRoot, 'not-mounted'), join(root, '.claude'));
      }
      expect(mergeCheck(projectRoot, homeRoot).unread).toEqual([
        join(projectRoot, '.claude', 'settings.local.json'),
        join(projectRoot, '.claude', 'settings.json'),
        join(homeRoot, '.claude', 'settings.json')
      ]);
    });

    it('is not named when a symlink leads to a file that is there, whose rules count', () => {
      const target = writeRaw(join(projectRoot, 'dotfiles'), 'settings.json', JSON.stringify({ permissions: { deny: ['Bash(git merge *)'] } }));
      symlinkSync(target, join(homeRoot, '.claude', 'settings.json'));
      expect(mergeCheck(projectRoot, homeRoot)).toMatchObject({ covered: false, blocked: ['Bash(git merge *)'], unread: [] });
    });

    it('is not named when the project has no .claude, which is optional there', () => {
      rmSync(join(projectRoot, '.claude'), { recursive: true });
      expect(mergeCheck(projectRoot, homeRoot).unread).toEqual([]);
    });

    // A directory in the file's place fails the read with something other than "no such file", also for a test run as root.
    it('is named when the read fails for another reason, in the project too', () => {
      const shared = join(projectRoot, '.claude', 'settings.json');
      mkdirSync(shared);
      expect(mergeCheck(projectRoot, homeRoot)).toMatchObject({ covered: true, unread: [shared] });
    });

    it('is named when it is not JSON', () => {
      const file = writeRaw(homeRoot, 'settings.json', '{ this is not json');
      expect(mergeCheck(projectRoot, homeRoot)).toMatchObject({ covered: true, unread: [file] });
    });

    it('does not hide a deny rule in a file it can read', () => {
      rmSync(join(homeRoot, '.claude'), { recursive: true });
      writePermissions(projectRoot, 'settings.json', { deny: ['Bash(git merge *)'] });
      expect(mergeCheck(projectRoot, homeRoot)).toMatchObject({ covered: false, blocked: ['Bash(git merge *)'], unread: [join(homeRoot, '.claude', 'settings.json')] });
    });

    it('is every one of them when neither the project nor the home is visible', () => {
      const gone = join(projectRoot, 'not-mounted');
      const files = [join(gone, '.claude', 'settings.local.json'), join(gone, '.claude', 'settings.json'), join(gone, '.claude', 'settings.json')];
      expect(mergeCheck(gone, gone).unread).toEqual(files);
    });
  });
});

describe('GET /api/agents/merge-check', () => {
  let app: INestApplication;
  let projectPath: string;
  let homePath: string;
  // A second registered project, unused by cases 11-13 (they only ever name
  // `projectPath`) and present purely so cases 14-15 below have a WRONG
  // project to prove `OrchestrateArgsService.mergeCheck` didn't pick — see those
  // cases' own comments for why a single registered project can't do that.
  let otherPath: string;
  const env = { ...process.env };

  beforeEach(async () => {
    projectPath = mkdtempSync(join(tmpdir(), 'bm-merge-check-http-project-'));
    otherPath = mkdtempSync(join(tmpdir(), 'bm-merge-check-http-other-'));
    // `os.homedir()` is replaced rather than `$HOME` set: jest hands a suite its own copy of `process.env`, which the real call never reads, so setting the
    // variable left these cases reading the home of whoever ran them. On a CI runner that home has no `.claude`, and its settings file came back as `unread`.
    homePath = mkdtempSync(join(tmpdir(), 'bm-merge-check-http-home-'));
    mkdirSync(join(homePath, '.claude'));
    jest.spyOn(os, 'homedir').mockReturnValue(homePath);
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(REGISTRY_FILE)
      .useValue(
        makeRegistry([
          { name: 'alpha', path: projectPath },
          { name: 'beta', path: otherPath }
        ])
      )
      .compile();
    app = moduleRef.createNestApplication();
    await app.init();
    await listenLoopback(app);
  });

  afterEach(async () => {
    await app.close();
    process.env = { ...env };
    rmSync(projectPath, { recursive: true, force: true });
    rmSync(otherPath, { recursive: true, force: true });
    rmSync(homePath, { recursive: true, force: true });
    jest.restoreAllMocks();
  });

  it('case 11: 200s with the covered/source/missing/blocked/unread shape for a registered project', async () => {
    const res = await request(app.getHttpServer()).get('/api/agents/merge-check').query({ project: projectPath }).expect(200);
    expect(res.body).toEqual({ covered: false, source: null, missing: mergeAllowRules(projectPath), blocked: [], unread: [] });
  });

  it('case 12: 404s an unregistered project, and never reads its filesystem', async () => {
    // Never created on disk on purpose: if the implementation's registry
    // gate ran AFTER a filesystem read (or not at all), an attempt to read
    // `<this path>/.claude/settings.local.json` would show up on the spy
    // below even though the read itself fails with ENOENT and is swallowed —
    // proving the ORDER, not just the eventual status code, is what this
    // case is for (see the brief's own framing of case 12).
    const unregistered = join(tmpdir(), 'bm-merge-check-unregistered-never-created');
    const spy = jest.spyOn(fs, 'readFileSync');
    await request(app.getHttpServer()).get('/api/agents/merge-check').query({ project: unregistered }).expect(404, { error: 'not found' });
    const touchedUnregisteredPath = spy.mock.calls.some(([path]) => String(path).startsWith(unregistered));
    expect(touchedUnregisteredPath).toBe(false);
  });

  it('case 13: 400s when project is absent', async () => {
    await request(app.getHttpServer()).get('/api/agents/merge-check').expect(400, { error: 'project is required' });
  });

  // --- Cases 14-15: prove the ROUTE wires the util correctly, not just that
  // the util itself is correct in isolation --------------------------------
  //
  // Cases 1-10 exercise `mergeCheck()` directly and cases 11-13 only ever
  // leave both `.claude` trees empty, so every one of the thirteen brief
  // cases returns (or must return) `{ covered: false, source: null }` at the
  // HTTP layer — none of them can tell a correct
  // `checkMergeCoverage(entry.path, homedir())` call apart from a broken one
  // that, say, swapped its two arguments or resolved the wrong registry
  // entry, because both mistakes still degrade to "nothing found" against an
  // all-empty fixture. These two cases each write a REAL covering entry into
  // a REAL settings file and assert the 200 body reports `covered: true`
  // with the matching `source`, which only happens if the service handed the
  // util the right project path in the right argument slot.

  it("case 14: threads the registered project's own path into the util as the PROJECT argument, not the home one", async () => {
    // Written to settings.local.json specifically, not settings.json: that
    // file is the util's project-side tier ONLY — it is never consulted as
    // the home-side candidate under any argument order — so if
    // OrchestrateArgsService.mergeCheck ever called
    // `checkMergeCoverage(homedir(), entry.path)` (project and home swapped)
    // instead of the intended `checkMergeCoverage(entry.path, homedir())`,
    // the util would look for this project's covering entry under
    // `<projectPath>/.claude/settings.json` (the swapped call's third
    // candidate) — a file this test never writes — and report
    // `covered: false`, failing the assertion below instead of coincidentally
    // still passing it. A fixture using settings.json instead would not
    // catch that swap, because settings.json IS one of the swapped call's
    // real candidates.
    const file = writeAllow(projectPath, 'settings.local.json', mergeAllowRules(projectPath));
    const res = await request(app.getHttpServer()).get('/api/agents/merge-check').query({ project: projectPath }).expect(200);
    expect(res.body).toEqual({ covered: true, source: file, missing: [], blocked: [], unread: [] });
  });

  it('case 15: selects the registry entry matching the requested project, not some other registered project', async () => {
    // `beta` (otherPath) is the one with a covering entry; `alpha`
    // (projectPath) has none. A service that resolved the wrong registry
    // entry for a given `project` query — e.g. always taking
    // `registry.projects[0]` regardless of which path was asked for, or
    // matching on `name` instead of `path` — would answer this request with
    // alpha's (uncovered) result instead of beta's (covered) one, and this
    // assertion would catch that: it would see `covered: false` where
    // `covered: true` is expected.
    const file = writeAllow(otherPath, 'settings.local.json', mergeAllowRules(otherPath));
    const res = await request(app.getHttpServer()).get('/api/agents/merge-check').query({ project: otherPath }).expect(200);
    expect(res.body).toEqual({ covered: true, source: file, missing: [], blocked: [], unread: [] });

    // The other half of the same proof, run against the same fixture: asking
    // about alpha (which has no covering entry of its own) must NOT come
    // back contaminated with beta's coverage — the failure mode a
    // registry-wide "does ANY project cover this" bug would produce instead
    // of "does THIS project cover this".
    const alphaRes = await request(app.getHttpServer()).get('/api/agents/merge-check').query({ project: projectPath }).expect(200);
    expect(alphaRes.body).toEqual({ covered: false, source: null, missing: mergeAllowRules(projectPath), blocked: [], unread: [] });
  });
});
