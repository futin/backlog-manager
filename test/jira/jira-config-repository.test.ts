import type { INestApplication } from '@nestjs/common';
import { getConnectionToken } from '@nestjs/mongoose';
import { Test } from '@nestjs/testing';
import type { Connection } from 'mongoose';

import { AppModule } from '../../server/src/app.module';
import { DatabaseUnavailableError } from '../../server/src/database/database-unavailable.error';
import { JiraSkillOrderStaleError, JiraUnknownIdError } from '../../server/src/jira/config.util';
import { JiraConfigRepository } from '../../server/src/jira/jira-config.repository';
import { SettingsRepository } from '../../server/src/settings/settings.repository';
import { readyStore, withMongoDown } from '../helpers/mongo';

// The Jira settings against Mongo: the importer (file order becomes `order`, unplaced entries and unknown keys are kept) and the repository's writers (one entry
// merged, every other kept; a new board reads last; the reorder is all or nothing). The per-entry validators are covered in jira-config.test.ts.

let app: INestApplication;
let repo: JiraConfigRepository;

beforeAll(async () => {
  const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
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
});
