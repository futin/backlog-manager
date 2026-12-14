import type { INestApplication } from '@nestjs/common';
import { getConnectionToken } from '@nestjs/mongoose';
import { Test } from '@nestjs/testing';
import type { Connection } from 'mongoose';

import { AppModule } from '../../server/src/app.module';
import { JiraSkillOrderStaleError, JiraUnknownIdError, isJiraId } from '../../server/src/jira/config.util';
import { JiraConfigRepository } from '../../server/src/jira/jira-config.repository';
import { REGISTRY_FILE } from '../../server/src/registry/registry.service';
import type { JiraBoardWrite } from '../../shared/types';
import { readyStore } from '../helpers/mongo';
import { makeRegistry } from '../helpers/store';

// The writers' behaviour cases, ported from the file-medium suite (jira-config-write.test.ts before the move to Mongo) to the repository. The file's "keep every other
// entry" rule is now by construction (one document per entry), so each case asserts the neighbours' DOCUMENTS are unchanged, read raw from the collection.

let app: INestApplication;
let repo: JiraConfigRepository;
let db: Connection;

beforeAll(async () => {
  // A temp registry, as every other AppModule suite: without it the boot would read the developer's real ~/.backlog-manager/registry.json.
  app = (await Test.createTestingModule({ imports: [AppModule] }).overrideProvider(REGISTRY_FILE).useValue(makeRegistry([])).compile()).createNestApplication();
  await app.init();
  repo = app.get(JiraConfigRepository);
  db = app.get<Connection>(getConnectionToken());
});
afterAll(() => app.close());

let warn: jest.SpyInstance;
beforeEach(() => {
  warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
});
afterEach(() => warn.mockRestore());

const raw = (collection: string, id: string) => db.collection(collection).findOne({ _id: id as never });
const input = (over: Partial<JiraBoardWrite> = {}): JiraBoardWrite => ({ id: null, name: 'Payments', roots: ['PAY-1'], queries: [], interval: '1m', ...over });

const b1 = { id: 'b_11111111', name: 'One', roots: ['AAA-1'], queries: [], interval: '1m' };
const b2 = {
  id: 'b_22222222',
  name: 'Two',
  roots: ['BBB-2'],
  queries: [
    { id: 'q_aaaaaaaa', label: 'A', jql: 'a = 1' },
    { id: 'q_bbbbbbbb', label: 'B', jql: 'b = 2' }
  ],
  interval: '5m'
};
const sk1 = { id: 's_00000001', name: 'Review', prompt: 'Review {key}', group: 'run' as const };
const sk2 = { id: 's_00000002', name: 'Ship', prompt: 'Ship {key}: {summary}', group: 'run' as const };
const sk3 = { id: 's_00000003', name: 'Third', prompt: 'p', group: 'run' as const };

describe('writeBoard', () => {
  beforeEach(() => readyStore(app, 'jira', {}));

  it('creates a board with fresh ids, ignoring a client query id, and returns what the reader reads', async () => {
    const board = await repo.writeBoard(input({ queries: [{ id: 'q_deadbeef', label: 'mine', jql: 'x = 1' }] }));
    expect(board.id).toMatch(/^b_[0-9a-f]{8}$/);
    expect(board.queries[0].id).toMatch(/^q_[0-9a-f]{8}$/);
    expect(board.queries[0].id).not.toBe('q_deadbeef');
    expect((await repo.read()).boards).toEqual([board]);
  });

  it('ignores a client id on create', async () => {
    const board = await repo.writeBoard(input({ id: null }));
    expect((await repo.read()).boards.map((b) => b.id)).toEqual([board.id]);
  });

  it('updates in place: keeps a held query id, mints for the rest, drops the unsent one, keeps the position and the neighbour untouched', async () => {
    await readyStore(app, 'jira', { boards: [b1, b2] });
    const before = await raw('jiraBoards', 'b_11111111');
    const board = await repo.writeBoard(
      input({
        id: 'b_22222222',
        name: 'Two!',
        queries: [
          { id: 'q_bbbbbbbb', label: 'B2', jql: 'b = 2' },
          { id: null, label: 'C', jql: 'c = 3' },
          { id: 'q_cccccccc', label: 'D', jql: 'd = 4' }
        ]
      })
    );
    expect(board.id).toBe('b_22222222');
    expect(board.queries.map((q) => q.label)).toEqual(['B2', 'C', 'D']);
    expect(board.queries[0].id).toBe('q_bbbbbbbb');
    expect(isJiraId('q', board.queries[1].id)).toBe(true);
    expect(isJiraId('q', board.queries[2].id)).toBe(true);
    expect(board.queries[2].id).not.toBe('q_cccccccc');
    expect(board.queries.map((q) => q.id)).not.toContain('q_aaaaaaaa');
    expect(new Set(board.queries.map((q) => q.id)).size).toBe(3);
    const read = (await repo.read()).boards;
    expect(read.map((b) => b.id)).toEqual(['b_11111111', 'b_22222222']);
    expect(read[1].name).toBe('Two!');
    expect(await raw('jiraBoards', 'b_11111111')).toEqual(before);
  });

  it('gives a second query that repeats a held id a new one', async () => {
    await readyStore(app, 'jira', { boards: [b2] });
    const board = await repo.writeBoard(
      input({
        id: 'b_22222222',
        queries: [
          { id: 'q_aaaaaaaa', label: 'A', jql: 'a' },
          { id: 'q_aaaaaaaa', label: 'A again', jql: 'a' }
        ]
      })
    );
    expect(board.queries[0].id).toBe('q_aaaaaaaa');
    expect(board.queries[1].id).not.toBe('q_aaaaaaaa');
  });

  it('keeps a key it does not know on the updated entry, and leaves a malformed neighbour, repos, skills and jira-extra alone', async () => {
    await readyStore(app, 'jira', {
      boards: [b1, { ...b2, futureField: { keep: 1 } }, { id: 'b_33333333', name: '' }],
      repos: { PAY: ['/a'] },
      skills: [sk1],
      note: 'mine'
    });
    const bad = await raw('jiraBoards', 'b_33333333');
    await repo.writeBoard(input({ id: 'b_22222222', name: 'Renamed' }));
    expect(await raw('jiraBoards', 'b_22222222')).toMatchObject({ name: 'Renamed', futureField: { keep: 1 } });
    expect(await raw('jiraBoards', 'b_33333333')).toEqual(bad);
    const read = await repo.read();
    expect(read.repos).toEqual({ PAY: ['/a'] });
    expect(read.skills.map((s) => s.id)).toEqual(['s_00000001']);
  });

  it('refuses an update naming an id the store does not hold (kind board), writing nothing', async () => {
    await readyStore(app, 'jira', { boards: [b1] });
    const before = await db.collection('jiraBoards').find().toArray();
    const err = await repo.writeBoard(input({ id: 'b_12345678' })).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(JiraUnknownIdError);
    expect((err as JiraUnknownIdError).kind).toBe('board');
    expect((err as Error).message).toBe('no board with id b_12345678');
    expect(await db.collection('jiraBoards').find().toArray()).toEqual(before);
  });

  it('refuses an update against an empty store, and does not update a stored document the reader would skip', async () => {
    await expect(repo.writeBoard(input({ id: 'b_12345678' }))).rejects.toBeInstanceOf(JiraUnknownIdError);
    await readyStore(app, 'jira', { boards: [{ id: 'b_33333333', name: '' }] });
    await expect(repo.writeBoard(input({ id: 'b_33333333' }))).rejects.toBeInstanceOf(JiraUnknownIdError);
  });
});

describe('deleteBoard', () => {
  it('removes the entry and keeps the rest in order and every other key; an unknown id keeps its board kind', async () => {
    await readyStore(app, 'jira', { boards: [b1, b2], repos: { PAY: ['/a'] } });
    await repo.deleteBoard('b_22222222');
    const read = await repo.read();
    expect(read.boards.map((b) => b.id)).toEqual(['b_11111111']);
    expect(read.repos).toEqual({ PAY: ['/a'] });
    const err = await repo.deleteBoard('b_12345678').catch((e: unknown) => e);
    expect((err as JiraUnknownIdError).kind).toBe('board');
    expect((err as Error).message).toBe('no board with id b_12345678');
  });
});

describe('writeSkill', () => {
  beforeEach(() => readyStore(app, 'jira', {}));

  it('writes group run literally on a create without one, stores review when asked, and appends after the stored skills', async () => {
    await readyStore(app, 'jira', { skills: [sk1] });
    const a = await repo.writeSkill({ name: 'A', prompt: 'p' });
    const b = await repo.writeSkill({ name: 'B', prompt: 'p', group: 'review' });
    expect(a).toEqual({ id: expect.stringMatching(/^s_[0-9a-f]{8}$/), name: 'A', prompt: 'p', group: 'run' });
    expect(b.group).toBe('review');
    expect(await raw('jiraSkills', a.id)).toMatchObject({ group: 'run' });
    expect((await repo.read()).skills.map((s) => s.id)).toEqual(['s_00000001', a.id, b.id]);
  });

  it('an update without group keeps a stored review; one with group run changes it; id and position never move', async () => {
    const rev = { id: 's_00000009', name: 'Rev', prompt: 'p', group: 'review' as const };
    await readyStore(app, 'jira', { skills: [sk1, rev, sk2] });
    const kept = await repo.writeSkill({ id: rev.id, name: 'Rev2', prompt: 'q' });
    expect(kept).toEqual({ ...rev, name: 'Rev2', prompt: 'q' });
    expect((await repo.read()).skills).toEqual([sk1, kept, sk2]);
    const changed = await repo.writeSkill({ id: rev.id, name: 'Rev2', prompt: 'q', group: 'run' });
    expect(changed.group).toBe('run');
    expect((await repo.read()).skills).toEqual([sk1, changed, sk2]);
  });

  it('updates in place with name and prompt trimmed, and keeps a key the code does not know', async () => {
    await readyStore(app, 'jira', { skills: [{ ...sk1, extra: 1 }, sk2] });
    const skill = await repo.writeSkill({ id: 's_00000001', name: ' Renamed ', prompt: ' New {url} ' });
    expect(skill).toEqual({ id: 's_00000001', name: 'Renamed', prompt: 'New {url}', group: 'run' });
    expect(await raw('jiraSkills', 's_00000001')).toMatchObject({ extra: 1, name: 'Renamed' });
    expect((await repo.read()).skills.map((s) => s.id)).toEqual(['s_00000001', 's_00000002']);
  });

  it('stores model and effort on a create, and an update that omits them $unsets both from the document; one that sends only effort leaves model absent', async () => {
    const made = await repo.writeSkill({ name: 'M', prompt: 'p', model: 'opus', effort: 'high' });
    expect(made.model).toBe('opus');
    expect(made.effort).toBe('high');
    expect((await repo.read()).skills.find((s) => s.id === made.id)?.model).toBe('opus');
    const cleared = await repo.writeSkill({ id: made.id, name: 'M', prompt: 'p' });
    expect(cleared).not.toHaveProperty('model');
    expect(cleared).not.toHaveProperty('effort');
    expect(await raw('jiraSkills', made.id)).not.toHaveProperty('model');
    expect(await raw('jiraSkills', made.id)).not.toHaveProperty('effort');
    const effortOnly = await repo.writeSkill({ id: made.id, name: 'M', prompt: 'p', effort: 'high' });
    expect(effortOnly).toMatchObject({ effort: 'high' });
    expect(effortOnly).not.toHaveProperty('model');
    expect(await raw('jiraSkills', made.id)).toMatchObject({ effort: 'high' });
    expect(await raw('jiraSkills', made.id)).not.toHaveProperty('model');
    expect((await repo.read()).skills.find((s) => s.id === made.id)).toEqual(effortOnly);
  });

  it('mints an id nothing stored holds, whatever kind of entry holds it', async () => {
    await readyStore(app, 'jira', { boards: [b1], skills: [sk1] });
    const ids = new Set<string>();
    for (let i = 0; i < 20; i++) ids.add((await repo.writeSkill({ name: `n${i}`, prompt: 'p' })).id);
    expect(ids.size).toBe(20);
    expect(ids.has('s_00000001')).toBe(false);
  });

  it('refuses an unknown id with the skill kind, an id only a board holds, and a skipped (malformed) document', async () => {
    await readyStore(app, 'jira', { boards: [b1], skills: [sk1, { id: 's_0000000a', name: '' }] });
    const err = await repo.writeSkill({ id: 's_12345678', name: 'n', prompt: 'p' }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(JiraUnknownIdError);
    expect((err as JiraUnknownIdError).kind).toBe('skill');
    expect((err as Error).message).toBe('no skill with id s_12345678');
    await expect(repo.writeSkill({ id: 'b_11111111', name: 'n', prompt: 'p' })).rejects.toBeInstanceOf(JiraUnknownIdError);
    await expect(repo.writeSkill({ id: 's_0000000a', name: 'n', prompt: 'p' })).rejects.toBeInstanceOf(JiraUnknownIdError);
  });
});

describe('deleteSkill', () => {
  it('removes the entry, keeping the rest in order and every other key; refuses an unknown id and a board id with the skill kind', async () => {
    await readyStore(app, 'jira', { skills: [sk1, sk2], boards: [b1], note: 'mine' });
    await repo.deleteSkill('s_00000002');
    const read = await repo.read();
    expect(read.skills.map((s) => s.id)).toEqual(['s_00000001']);
    expect(read.boards.map((b) => b.id)).toEqual(['b_11111111']);
    const err = await repo.deleteSkill('s_12345678').catch((e: unknown) => e);
    expect((err as JiraUnknownIdError).kind).toBe('skill');
    await expect(repo.deleteSkill('b_11111111')).rejects.toBeInstanceOf(JiraUnknownIdError);
  });
});

describe('writeSkillOrder', () => {
  const STALE = 'the skill list changed since this page loaded — reload and try again; nothing was written';

  it('rewrites the order, keeping each entry\'s extra keys', async () => {
    await readyStore(app, 'jira', { skills: [{ ...sk1, x: 1 }, sk2, sk3] });
    await repo.writeSkillOrder(['s_00000003', 's_00000001', 's_00000002']);
    expect((await repo.read()).skills.map((s) => s.id)).toEqual(['s_00000003', 's_00000001', 's_00000002']);
    expect(await raw('jiraSkills', 's_00000001')).toMatchObject({ x: 1 });
  });

  it.each([
    ['a missing id', ['s_00000001', 's_00000002']],
    ['an extra id', ['s_00000001', 's_00000002', 's_00000003', 's_0000000f']],
    ['an unknown id in place of a stored one', ['s_00000001', 's_00000002', 's_0000000f']]
  ])('refuses %s as stale, changing nothing', async (_what, ids) => {
    await readyStore(app, 'jira', { skills: [sk1, sk2, sk3] });
    const err = await repo.writeSkillOrder(ids).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(JiraSkillOrderStaleError);
    expect((err as Error).message).toBe(STALE);
    expect((await repo.read()).skills.map((s) => s.id)).toEqual(['s_00000001', 's_00000002', 's_00000003']);
  });

  it('never asks for a skipped entry and keeps it after the ordered ones; asking for it is stale', async () => {
    await readyStore(app, 'jira', { skills: [sk1, { id: 's_00000009', name: '', prompt: 'p' }, sk2] });
    await repo.writeSkillOrder(['s_00000002', 's_00000001']);
    const stored = (await db.collection('jiraSkills').find().sort({ order: 1 }).toArray()).map((d) => d._id as unknown as string);
    expect(stored).toEqual(['s_00000002', 's_00000001', 's_00000009']);
    await expect(repo.writeSkillOrder(['s_00000001', 's_00000002', 's_00000009'])).rejects.toBeInstanceOf(JiraSkillOrderStaleError);
  });

  it('an order already stored writes nothing, and an empty store with an empty order is fine', async () => {
    await readyStore(app, 'jira', { skills: [sk1, sk2] });
    const before = await db.collection('jiraSkills').find().toArray();
    await repo.writeSkillOrder(['s_00000001', 's_00000002']);
    expect(await db.collection('jiraSkills').find().toArray()).toEqual(before);
    await readyStore(app, 'jira', {});
    await repo.writeSkillOrder([]);
  });
});

describe('writeRepos and writeRepoDefaults', () => {
  it('writeRepos sets one key and leaves every other, hand-written invalid ones included; an empty list removes the key', async () => {
    await readyStore(app, 'jira', { repos: { OTH: ['/o'] }, boards: [b1] });
    await repo.writeRepos('PAY', ['/a', '/b']);
    expect((await repo.read()).repos).toEqual({ OTH: ['/o'], PAY: ['/a', '/b'] });
    await repo.writeRepos('PAY', []);
    const read = await repo.read();
    expect(read.repos).toEqual({ OTH: ['/o'] });
    expect(read.boards.map((b) => b.id)).toEqual(['b_11111111']);
  });

  it('writeRepos on an empty store creates the entry', async () => {
    await readyStore(app, 'jira', {});
    await repo.writeRepos('PAY', ['/a']);
    expect((await repo.read()).repos).toEqual({ PAY: ['/a'] });
  });

  it('writeRepoDefaults adds a path beside the others, replaces one it holds whole, and leaves every other collection alone', async () => {
    await readyStore(app, 'jira', { boards: [b1], repos: { PAY: ['/r'] }, skills: [sk1], repoDefaults: { '/a': { base: 'a' } }, mystery: { keep: true } });
    await repo.writeRepoDefaults('/r', { base: 'develop', namePattern: '{KEY}-{slug}' });
    expect((await repo.read()).repoDefaults).toEqual({ '/a': { base: 'a' }, '/r': { base: 'develop', namePattern: '{KEY}-{slug}' } });
    await repo.writeRepoDefaults('/r', { namePattern: '{key}-{slug}' });
    const read = await repo.read();
    expect(read.repoDefaults).toEqual({ '/a': { base: 'a' }, '/r': { namePattern: '{key}-{slug}' } });
    expect(read.boards).toHaveLength(1);
    expect(read.repos).toEqual({ PAY: ['/r'] });
    expect(read.skills).toHaveLength(1);
  });

  it('writeRepoDefaults with nothing set deletes the entry, keeps the others, and a path never there is a no-op', async () => {
    await readyStore(app, 'jira', { repoDefaults: { '/a': { base: 'a' }, '/r': { base: 'x', namePattern: '{key}-{slug}' } } });
    await repo.writeRepoDefaults('/r', {});
    expect((await repo.read()).repoDefaults).toEqual({ '/a': { base: 'a' } });
    await repo.writeRepoDefaults('/a', {});
    await repo.writeRepoDefaults('/never-there', {});
    expect((await repo.read()).repoDefaults).toEqual({});
  });
});

describe('writeBuiltinModels', () => {
  beforeEach(() => readyStore(app, 'jira', {}));

  it('stores one document per built-in and reads them back as the pair, a null field left out', async () => {
    await repo.writeBuiltinModels('execute', { model: 'opus', effort: 'high' });
    await repo.writeBuiltinModels('review', { model: 'sonnet' });
    expect((await repo.read()).builtinModels).toEqual({ execute: { model: 'opus', effort: 'high' }, review: { model: 'sonnet' } });
    expect(await db.collection('jiraBuiltinModels').countDocuments()).toBe(2);
  });

  it('replaces a built-in\'s pair whole, so a field the new write omits is gone', async () => {
    await repo.writeBuiltinModels('execute', { model: 'opus', effort: 'high' });
    await repo.writeBuiltinModels('execute', { effort: 'low' });
    expect((await repo.read()).builtinModels).toEqual({ execute: { effort: 'low' } });
  });

  it('an empty pair deletes the document and keeps the other built-ins; one never stored is a no-op', async () => {
    await repo.writeBuiltinModels('execute', { model: 'opus' });
    await repo.writeBuiltinModels('context', { effort: 'low' });
    await repo.writeBuiltinModels('execute', {});
    await repo.writeBuiltinModels('review', {});
    expect((await repo.read()).builtinModels).toEqual({ context: { effort: 'low' } });
    expect(await db.collection('jiraBuiltinModels').findOne({ builtin: 'execute' })).toBeNull();
  });

  it('reads a stored value outside the lists as absent, keeps the entry for its other field, and ignores a built-in that has no pair', async () => {
    await db.collection('jiraBuiltinModels').insertMany([
      { builtin: 'execute', value: { model: 'gpt-4', effort: 'low' } },
      { builtin: 'context', value: { model: 'gpt-4', effort: 'huge' } },
      { builtin: 'reply', value: { model: 'opus', effort: 'high' } }
    ] as never);
    expect((await repo.read()).builtinModels).toEqual({ execute: { effort: 'low' } });
  });

  it('touches no other collection', async () => {
    await readyStore(app, 'jira', { boards: [b1], skills: [sk1], repoDefaults: { '/a': { base: 'a' } } });
    await repo.writeBuiltinModels('execute', { model: 'opus' });
    const read = await repo.read();
    expect(read.boards).toHaveLength(1);
    expect(read.skills).toHaveLength(1);
    expect(read.repoDefaults).toEqual({ '/a': { base: 'a' } });
  });
});
