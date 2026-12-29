import type { INestApplication } from '@nestjs/common';
import { getConnectionToken } from '@nestjs/mongoose';
import { Test } from '@nestjs/testing';
import type { Connection } from 'mongoose';

import { AppModule } from '../../server/src/app.module';
import { DatabaseUnavailableError } from '../../server/src/database/database-unavailable.error';
import { JiraSkillOrderStaleError, JiraUnknownIdError } from '../../server/src/jira/config.util';
import { JiraConfigRepository } from '../../server/src/jira/jira-config.repository';
import { REGISTRY_FILE } from '../../server/src/registry/registry.service';
import { SettingsRepository } from '../../server/src/settings/settings.repository';
import { readyStore, withMongoDown } from '../helpers/mongo';
import { makeRegistry } from '../helpers/store';

// The Jira settings against Mongo: the importer (file order becomes `order`, unplaced entries and unknown keys are kept) and the repository's writers (one entry
// merged, every other kept; a new board reads last; the reorder is all or nothing). The per-entry validators are covered in jira-config.test.ts.

let app: INestApplication;
let repo: JiraConfigRepository;

beforeAll(async () => {
  // A temp registry, as every other AppModule suite: without it the boot would read the developer's real ~/.backlog-manager/registry.json.
  const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).overrideProvider(REGISTRY_FILE).useValue(makeRegistry([])).compile();
  app = moduleRef.createNestApplication();
  await app.init();
  repo = app.get(JiraConfigRepository);
});
afterAll(() => app.close());

const board = (id: string, name: string, extra: Record<string, unknown> = {}) => ({ id, name, roots: ['AAA-1'], queries: [], interval: '1m', ...extra });
const skill = (id: string, name: string) => ({ id, name, prompt: 'do {key}', group: 'run' });
const writeInput = (name: string, id: string | null = null) => ({ id, name, roots: ['PAY-1'], queries: [], interval: '1m' as const });

let warn: jest.SpyInstance;
beforeEach(() => {
  warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
});
afterEach(() => warn.mockRestore());

describe('the import', () => {
  it('keeps the file order of boards, skills and repo keys, and carries unknown top-level keys into jira-extra', async () => {
    await readyStore(app, 'jira', {
      boards: [board('b_22222222', 'Two'), board('b_11111111', 'One')],
      skills: [skill('s_bbbbbbbb', 'B'), skill('s_aaaaaaaa', 'A')],
      repos: { ZED: ['/z'], ABC: ['/a'] },
      futureKey: { keep: true }
    });
    const read = await repo.read();
    expect(read.boards.map((b) => b.id)).toEqual(['b_22222222', 'b_11111111']);
    expect(read.skills.map((s) => s.id)).toEqual(['s_bbbbbbbb', 's_aaaaaaaa']);
    expect(Object.keys(read.repos)).toEqual(['ZED', 'ABC']);
    expect((await app.get(SettingsRepository).get('jira-extra'))?.value).toEqual({ futureKey: { keep: true } });
  });

  it('sends an entry with no usable identity to importUnplaced, whole, and imports its neighbours', async () => {
    await readyStore(app, 'jira', { boards: [board('b_11111111', 'One'), 'nonsense', { name: 'no id' }, board('b_11111111', 'dup')] });
    expect((await repo.read()).boards.map((b) => b.name)).toEqual(['One']);
    const rows = await app.get<Connection>(getConnectionToken()).collection('importUnplaced').find({ store: 'jira' }).toArray();
    expect(rows).toHaveLength(3);
  });

  // The old file reader's "one bad key never costs the others", now the importer's: a top-level value of the wrong kind goes to importUnplaced whole, and
  // every other key still imports. (`configFromRaw` in test/helpers is a test double and never sees a whole file in production.)
  const unplacedRows = () => app.get<Connection>(getConnectionToken()).collection('importUnplaced').find({ store: 'jira' }).toArray();

  it.each([
    ['an array', [1, 2]],
    ['null', null],
    ['a string', 'x']
  ])('a parsed root that is %s imports nothing and keeps the value in importUnplaced', async (_label, root) => {
    await readyStore(app, 'jira', root);
    expect(await repo.read()).toEqual({ boards: [], repos: {}, repoDefaults: {}, skills: [], builtinModels: {} });
    expect((await unplacedRows()).map((r) => r.reason)).toEqual(['not a JSON object']);
  });

  it('a non-array boards or skills, and a non-object repos or repoDefaults, go to importUnplaced; the rest of the file imports', async () => {
    await readyStore(app, 'jira', { boards: {}, skills: [skill('s_aaaaaaaa', 'A')], repos: { ABC: ['/a'] }, repoDefaults: [] });
    let read = await repo.read();
    expect(read.boards).toEqual([]);
    expect(read.skills.map((x) => x.id)).toEqual(['s_aaaaaaaa']);
    expect(read.repos).toEqual({ ABC: ['/a'] });
    expect((await unplacedRows()).map((r) => r.reason).sort()).toEqual(['boards is not an array', 'repoDefaults is not an object']);

    await readyStore(app, 'jira', { boards: [board('b_11111111', 'One')], skills: 'nope', repos: ['/a'] });
    read = await repo.read();
    expect(read.boards.map((b) => b.id)).toEqual(['b_11111111']);
    expect(read.skills).toEqual([]);
    expect(read.repos).toEqual({});
    expect((await unplacedRows()).map((r) => r.reason).sort()).toEqual(['repos is not an object', 'skills is not an array']);
  });
});

describe('the writers', () => {
  beforeEach(() => readyStore(app, 'jira', { boards: [board('b_11111111', 'One')], skills: [skill('s_aaaaaaaa', 'A'), skill('s_bbbbbbbb', 'B')] }));

  it('a new board reads last, with a minted id', async () => {
    const made = await repo.writeBoard(writeInput('Three'));
    expect(made.id).toMatch(/^b_/);
    expect((await repo.read()).boards.map((b) => b.name)).toEqual(['One', 'Three']);
  });

  it('an update keeps the position and every other board; an unknown id is JiraUnknownIdError and writes nothing', async () => {
    await repo.writeBoard(writeInput('Three'));
    await repo.writeBoard(writeInput('One renamed', 'b_11111111'));
    expect((await repo.read()).boards.map((b) => b.name)).toEqual(['One renamed', 'Three']);
    await expect(repo.writeBoard(writeInput('x', 'b_99999999'))).rejects.toBeInstanceOf(JiraUnknownIdError);
    expect((await repo.read()).boards).toHaveLength(2);
  });

  it('deleteBoard and deleteSkill drop one entry; an unknown id is JiraUnknownIdError', async () => {
    await repo.deleteBoard('b_11111111');
    await repo.deleteSkill('s_aaaaaaaa');
    const read = await repo.read();
    expect(read.boards).toEqual([]);
    expect(read.skills.map((s) => s.id)).toEqual(['s_bbbbbbbb']);
    await expect(repo.deleteBoard('b_11111111')).rejects.toBeInstanceOf(JiraUnknownIdError);
    await expect(repo.deleteSkill('s_aaaaaaaa')).rejects.toBeInstanceOf(JiraUnknownIdError);
  });

  it('writeRepos: a new project reads after the stored ones, an empty list removes it, repoDefaults round-trip', async () => {
    await repo.writeRepos('ZED', ['/z']);
    await repo.writeRepos('ABC', ['/a']);
    expect(Object.keys((await repo.read()).repos)).toEqual(['ZED', 'ABC']);
    await repo.writeRepos('ZED', []);
    expect(Object.keys((await repo.read()).repos)).toEqual(['ABC']);
    await repo.writeRepoDefaults('/a', { base: 'develop' });
    expect((await repo.read()).repoDefaults).toEqual({ '/a': { base: 'develop' } });
    await repo.writeRepoDefaults('/a', {});
    expect((await repo.read()).repoDefaults).toEqual({});
  });

  it('two concurrent writeRepos for two different keys both land', async () => {
    await Promise.all([repo.writeRepos('AAA', ['/a']), repo.writeRepos('BBB', ['/b'])]);
    expect(Object.keys((await repo.read()).repos).sort()).toEqual(['AAA', 'BBB']);
  });
});

describe('writeSkillOrder', () => {
  beforeEach(() => readyStore(app, 'jira', { skills: [skill('s_aaaaaaaa', 'A'), skill('s_bbbbbbbb', 'B'), { id: 's_cccccccc', name: '', prompt: 'p' }] }));

  it('reorders the accepted skills and keeps a skipped (invalid) one after them', async () => {
    await repo.writeSkillOrder(['s_bbbbbbbb', 's_aaaaaaaa']);
    expect((await repo.read()).skills.map((s) => s.id)).toEqual(['s_bbbbbbbb', 's_aaaaaaaa']);
    // The invalid one is still stored, after the accepted pair.
    const ids = (await app.get<Connection>(getConnectionToken()).collection('jiraSkills').find().sort({ order: 1 }).toArray()).map((d) => d._id as unknown as string);
    expect(ids).toEqual(['s_bbbbbbbb', 's_aaaaaaaa', 's_cccccccc']);
    await repo.writeSkillOrder(['s_aaaaaaaa', 's_bbbbbbbb']);
    expect((await repo.read()).skills.map((s) => s.id)).toEqual(['s_aaaaaaaa', 's_bbbbbbbb']);
  });

  it('a stale set is JiraSkillOrderStaleError and nothing changes', async () => {
    await expect(repo.writeSkillOrder(['s_aaaaaaaa'])).rejects.toBeInstanceOf(JiraSkillOrderStaleError);
    await expect(repo.writeSkillOrder(['s_aaaaaaaa', 's_bbbbbbbb', 's_cccccccc'])).rejects.toBeInstanceOf(JiraSkillOrderStaleError);
    expect((await repo.read()).skills.map((s) => s.id)).toEqual(['s_aaaaaaaa', 's_bbbbbbbb']);
  });
});

describe('the database down', () => {
  it('every read and write is a DatabaseUnavailableError', async () => {
    await readyStore(app, 'jira', {});
    await withMongoDown(app, async () => {
      await expect(repo.read()).rejects.toBeInstanceOf(DatabaseUnavailableError);
      await expect(repo.writeRepos('AAA', ['/a'])).rejects.toBeInstanceOf(DatabaseUnavailableError);
      await expect(repo.writeBoard(writeInput('x'))).rejects.toBeInstanceOf(DatabaseUnavailableError);
    });
  });
});

describe('documents inserted by hand', () => {
  it('a board with an ObjectId _id and no order, and a repos document with no project, are skipped; the valid rest loads', async () => {
    await readyStore(app, 'jira', { boards: [board('b_11111111', 'One')], skills: [skill('s_aaaaaaaa', 'A')], repos: { ABC: ['/a'] } });
    const db = app.get<Connection>(getConnectionToken());
    await db.collection('jiraBoards').insertOne({ name: 'by hand', roots: ['AAA-1'], queries: [], interval: '1m' });
    await db.collection('jiraSkills').insertOne({ name: 'by hand', prompt: 'p' });
    await db.collection('jiraRepos').insertOne({ paths: ['/x'] });
    const read = await repo.read();
    expect(read.boards.map((b) => b.id)).toEqual(['b_11111111']);
    expect(read.skills.map((x) => x.id)).toEqual(['s_aaaaaaaa']);
    expect(Object.keys(read.repos)).toEqual(['ABC']);
    expect(warn.mock.calls.length).toBeGreaterThan(0);
  });

  it('a document with a valid id but no order reads after the ordered ones, and a reorder does not throw on it', async () => {
    await readyStore(app, 'jira', { skills: [skill('s_bbbbbbbb', 'B'), skill('s_aaaaaaaa', 'A')] });
    await app.get<Connection>(getConnectionToken()).collection('jiraSkills').insertOne({ _id: 's_cccccccc' as never, name: 'C', prompt: 'p', group: 'run' });
    expect((await repo.read()).skills.map((x) => x.id)).toEqual(['s_bbbbbbbb', 's_aaaaaaaa', 's_cccccccc']);
    await repo.writeSkillOrder(['s_aaaaaaaa', 's_bbbbbbbb', 's_cccccccc']);
    expect((await repo.read()).skills.map((x) => x.id)).toEqual(['s_aaaaaaaa', 's_bbbbbbbb', 's_cccccccc']);
  });

  it('a non-number order inserted by hand does not hide the highest numeric one: a new skill, board or project still lands last', async () => {
    await readyStore(app, 'jira', { boards: [board('b_11111111', 'One')], skills: [skill('s_aaaaaaaa', 'A'), skill('s_bbbbbbbb', 'B')], repos: { ABC: ['/a'] } });
    const db = app.get<Connection>(getConnectionToken());
    // BSON sorts a string above every number, so `order: "3"` is the top of a bare `{ order: -1 }` sort.
    await db.collection('jiraSkills').insertOne({ _id: 's_cccccccc' as never, name: 'C', prompt: 'p', group: 'run', order: '3' });
    await db.collection('jiraBoards').insertOne({ _id: 'b_22222222' as never, name: 'Two', roots: ['AAA-1'], queries: [], interval: '1m', order: '3' });
    await db.collection('jiraRepos').insertOne({ project: 'ZZZ', paths: ['/z'], order: '3' });
    const created = await repo.writeSkill({ name: 'New', prompt: 'p' });
    const board2 = await repo.writeBoard(writeInput('New board'));
    await repo.writeRepos('NEW', ['/n']);
    expect((await db.collection('jiraSkills').findOne({ _id: created.id as never }))?.order).toBe(2);
    expect((await db.collection('jiraBoards').findOne({ _id: board2.id as never }))?.order).toBe(1);
    expect((await db.collection('jiraRepos').findOne({ project: 'NEW' }))?.order).toBe(1);
  });
});

// Every sweep, route and dispatch reads the settings, so a warning per READ filled the log with one line for as long as the document stayed bad (#1049).
describe('a bad document is logged once', () => {
  const BAD_BOARD = { _id: 'b_22222222' as never, name: '', roots: ['AAA-1'], queries: [], interval: '1m', order: 5 };
  const col = (name: string) => app.get<Connection>(getConnectionToken()).collection(name);
  const lines = () => warn.mock.calls.map((c) => String(c[0]));

  // The repository remembers the previous read's faults for the life of the app, so each case starts from a read that found none.
  beforeEach(async () => {
    await readyStore(app, 'jira', { boards: [board('b_11111111', 'One')], skills: [skill('s_aaaaaaaa', 'A')], repos: { ABC: ['/a'] } });
    await repo.read();
    warn.mockClear();
  });

  it('three reads of one board with an empty name log one line, and every read omits only that board', async () => {
    await col('jiraBoards').insertOne(BAD_BOARD);
    for (let i = 0; i < 3; i += 1) expect((await repo.read()).boards.map((b) => b.id)).toEqual(['b_11111111']);
    expect(lines()).toEqual([expect.stringMatching(/^jiraBoards: .*b_22222222.* dropped — its name is empty$/)]);
  });

  it('a repaired document that breaks again the same way is logged again', async () => {
    await col('jiraBoards').insertOne(BAD_BOARD);
    await repo.read();
    await col('jiraBoards').updateOne({ _id: BAD_BOARD._id }, { $set: { name: 'Two' } });
    expect((await repo.read()).boards.map((b) => b.id)).toEqual(['b_11111111', 'b_22222222']);
    expect(lines()).toHaveLength(1);
    await col('jiraBoards').updateOne({ _id: BAD_BOARD._id }, { $set: { name: '' } });
    await repo.read();
    expect(lines()).toHaveLength(2);
    expect(lines()[1]).toBe(lines()[0]);
  });

  it('a second bad document logs its own line only, while the first stays bad', async () => {
    await col('jiraBoards').insertOne(BAD_BOARD);
    await repo.read();
    warn.mockClear();
    await col('jiraSkills').insertOne({ _id: 's_bbbbbbbb' as never, name: 'B', prompt: '', group: 'run', order: 5 });
    await repo.read();
    expect(lines()).toEqual([expect.stringMatching(/^jiraSkills: .*s_bbbbbbbb.* dropped — its prompt is empty$/)]);
  });

  it('a repos document with no project is logged once over two reads', async () => {
    await col('jiraRepos').insertOne({ paths: ['/x'] });
    await repo.read();
    expect((await repo.read()).repos).toEqual({ ABC: ['/a'] });
    expect(lines()).toEqual([expect.stringMatching(/^jiraRepos: document .* dropped — it has no usable key$/)]);
  });
});
