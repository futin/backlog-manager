import { getConnectionToken } from '@nestjs/mongoose';
import { Test } from '@nestjs/testing';
import type { INestApplication } from '@nestjs/common';
import type { Connection } from 'mongoose';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

import { AppModule } from '../../server/src/app.module';
import { DatabaseUnavailableError } from '../../server/src/database/database-unavailable.error';
import { MigrationService } from '../../server/src/database/migration.service';
import type { MigrationDoc } from '../../server/src/database/migration.schemas';
import { MIGRATION_MODEL } from '../../server/src/database/migration.schemas';
import { JiraMentionsRepository } from '../../server/src/jira/mentions.repository';
import { JIRA_MENTION_DISMISSAL_MODEL, JIRA_MENTION_DRAFT_MODEL, JIRA_MENTION_MARK_MODEL } from '../../server/src/jira/mentions.schemas';
import { JiraPollerService } from '../../server/src/jira/poller.service';
import { JiraMentionsStore, PRUNE_GRACE_MS, jiraMentionsFile } from '../../server/src/jira/mentions.store';
import type { JiraDismissal, JiraDraftEntry } from '../../server/src/jira/mentions.store';
import { REGISTRY_FILE } from '../../server/src/registry/registry.service';
import { JIRA_MENTIONS_WINDOW_DAYS } from '../../shared/types';
import { listenLoopback } from '../helpers/app';
import { readyStore, testMongoUrl, withMongoDown } from '../helpers/mongo';
import { mongoProxy, setGeneralLimit } from '../helpers/mongo-proxy';
import { makeRegistry } from '../helpers/store';

/**
 * The mentions store on Mongo (Task 8): dismissals and drafts are held in memory and written BEFORE the swap, so a write that fails throws the 503 error with
 * memory exactly as it was. What these cases assert on Mongo is what a RESTART would load.
 */

const DAY = 86_400_000;
const apps: INestApplication[] = [];
const iso = (ageDays: number): string => new Date(Date.now() - ageDays * DAY).toISOString();
const entry = (commentId: string, key = 'ABC-1', ageDays = 1) => ({ commentId, key, created: iso(ageDays), dismissedAt: iso(0) });
const draft = (text = 'Thanks, done.', ageDays = 0, sessionId = 'sess-1') => ({ text, sessionId, at: iso(ageDays) });
const file = (dismissed: unknown[], drafts?: unknown[]) => ({ version: 1, dismissed, ...(drafts === undefined ? {} : { drafts }) });

async function build(raw?: unknown): Promise<{ app: INestApplication; store: JiraMentionsStore; conn: Connection }> {
  const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).overrideProvider(REGISTRY_FILE).useValue(makeRegistry([])).compile();
  const app = moduleRef.createNestApplication();
  apps.push(app);
  await app.init();
  await listenLoopback(app);
  await readyStore(app, 'jira-mentions', raw);
  return { app, store: app.get(JiraMentionsStore), conn: app.get<Connection>(getConnectionToken()) };
}

const dismissalDocs = (conn: Connection) => conn.model<JiraDismissal>(JIRA_MENTION_DISMISSAL_MODEL).find().lean();
const draftDocs = (conn: Connection) => conn.model<JiraDraftEntry>(JIRA_MENTION_DRAFT_MODEL).find().lean();
const ids = (docs: JiraDismissal[]) => docs.map((d) => d.commentId).sort();
/** What a restart loads, from Mongo alone. */
const reloaded = (app: INestApplication) => app.get(JiraMentionsRepository).loadAll();

beforeEach(() => {
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
});
afterEach(async () => {
  jest.restoreAllMocks();
  await Promise.all(apps.splice(0).map((a) => a.close()));
});

describe('jiraMentionsFile', () => {
  it('defaults under ~/.backlog-manager/settings', () => {
    expect(jiraMentionsFile({})).toBe(join(homedir(), '.backlog-manager', 'settings', 'jira-mentions.json'));
  });
  it('lets BM_JIRA_MENTIONS_FILE win', () => {
    expect(jiraMentionsFile({ BM_JIRA_MENTIONS_FILE: '/x/y.json' })).toBe('/x/y.json');
  });
});

describe('JiraMentionsStore', () => {
  it('starts empty and ready with no file, and writes nothing', async () => {
    const { store, conn } = await build();
    expect(store.ready()).toBe(true);
    expect(store.dismissed()).toEqual([]);
    expect(await dismissalDocs(conn)).toEqual([]);
  });

  it('dismisses, writes the documents, and answers isDismissed; a restart loads them', async () => {
    const { app, store, conn } = await build();
    await store.dismiss([entry('1'), entry('2')]);
    expect(store.isDismissed('1')).toBe(true);
    expect(store.isDismissed('9')).toBe(false);
    expect(ids(await dismissalDocs(conn))).toEqual(['1', '2']);
    expect((await reloaded(app)).dismissed.map((d) => d.commentId).sort()).toEqual(['1', '2']);
  });

  it('replaces an entry with the same commentId rather than duplicating it, in memory and in Mongo', async () => {
    const { store, conn } = await build();
    await store.dismiss([entry('1', 'ABC-1')]);
    await store.dismiss([entry('1', 'ABC-2')]);
    expect(store.dismissed()).toHaveLength(1);
    expect(store.dismissed()[0].key).toBe('ABC-2');
    const docs = await dismissalDocs(conn);
    expect(docs).toHaveLength(1);
    expect(docs[0].key).toBe('ABC-2');
  });

  it('drops an entry missing its commentId at import and keeps its siblings', async () => {
    const { store } = await build(file([{ key: 'ABC-1', created: iso(1), dismissedAt: iso(0) }, entry('7')]));
    expect(store.dismissed().map((d) => d.commentId)).toEqual(['7']);
  });

  it('records a bad file as bad and starts empty and ready, leaving the file where it was', async () => {
    const path = process.env.BM_JIRA_MENTIONS_FILE as string;
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, '{ not json');
    const saved = process.env.BM_MONGO_URL;
    const url = new URL(testMongoUrl());
    url.pathname = `/${url.pathname.slice(1)}-m-bad`;
    process.env.BM_MONGO_URL = url.toString();
    try {
      const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).overrideProvider(REGISTRY_FILE).useValue(makeRegistry([])).compile();
      const app = moduleRef.createNestApplication();
      apps.push(app);
      await app.init();
      await app.get(MigrationService).whenReady('jira-mentions');
      const store = app.get(JiraMentionsStore);
      expect(store.ready()).toBe(true);
      expect(store.dismissed()).toEqual([]);
      const row = await app.get<Connection>(getConnectionToken()).model<MigrationDoc>(MIGRATION_MODEL).findById('jira-mentions').lean();
      expect(row?.status).toBe('bad');
      expect(readFileSync(path, 'utf8')).toBe('{ not json');
    } finally {
      process.env.BM_MONGO_URL = saved;
    }
  });

  it('prunes a dismissal whose comment is older than the window plus the grace on write, from Mongo too', async () => {
    const { store, conn } = await build(file([entry('old', 'ABC-1', 32), entry('new', 'ABC-1', 29)]));
    expect(store.dismissed()).toHaveLength(2); // a load does not prune
    await store.dismiss([entry('x')]);
    expect(store.dismissed().map((d) => d.commentId).sort()).toEqual(['new', 'x']);
    expect(ids(await dismissalDocs(conn))).toEqual(['new', 'x']);
  });

  it('keeps a dismissal whose comment just crossed the window: the route proved it against a check judged before the crossing', async () => {
    const { store, conn } = await build();
    const now = Date.now();
    const window = JIRA_MENTIONS_WINDOW_DAYS * DAY;
    jest.spyOn(Date, 'now').mockReturnValue(now);
    const at = (ms: number, commentId: string) => ({ commentId, key: 'ABC-1', created: new Date(now - ms).toISOString(), dismissedAt: new Date(now).toISOString() });
    await store.dismiss([at(window + 60_000, 'crossed'), at(window + PRUNE_GRACE_MS, 'edge'), at(window + PRUNE_GRACE_MS + 1, 'gone')]);
    expect(store.isDismissed('crossed')).toBe(true);
    expect(store.dismissed().map((d) => d.commentId)).toEqual(['crossed', 'edge']);
    expect(ids(await dismissalDocs(conn))).toEqual(['crossed', 'edge']);
  });

  it('restore drops every entry of a key and returns the count; none means 0 and no write', async () => {
    const { app, store, conn } = await build();
    const write = jest.spyOn(app.get(JiraMentionsRepository), 'writeDismissals');
    expect(await store.restore('ABC-1')).toBe(0);
    expect(write).not.toHaveBeenCalled();
    await store.dismiss([entry('1', 'ABC-1'), entry('2', 'ABC-1'), entry('3', 'ABC-2')]);
    expect(await store.restore('ABC-1')).toBe(2);
    expect(store.dismissed().map((d) => d.commentId)).toEqual(['3']);
    expect(ids(await dismissalDocs(conn))).toEqual(['3']);
  });

  it('restore also deletes a document of the key that memory never held — a dismiss that committed but answered 503', async () => {
    const { app, store, conn } = await build();
    await store.dismiss([entry('1', 'ABC-1'), entry('3', 'ABC-2')]);
    // The committed-then-timed-out dismiss: Mongo holds it, memory does not (the write-before-swap never swapped).
    await conn.model(JIRA_MENTION_DISMISSAL_MODEL).create(entry('2', 'ABC-1'));
    expect(await store.restore('ABC-1')).toBe(1);
    expect(ids(await dismissalDocs(conn))).toEqual(['3']);
    // What a restart loads: the restored ticket stays restored.
    expect((await reloaded(app)).dismissed.map((d) => d.commentId)).toEqual(['3']);
  });

  it('a failed write throws DatabaseUnavailableError and leaves memory unchanged; the next write after recovery lands', async () => {
    const { app, store, conn } = await build();
    await store.dismiss([entry('1', 'ABC-1')]);
    await withMongoDown(app, async () => {
      await expect(store.dismiss([entry('2')])).rejects.toBeInstanceOf(DatabaseUnavailableError);
      await expect(store.restore('ABC-1')).rejects.toBeInstanceOf(DatabaseUnavailableError);
      expect(store.dismissed().map((d) => d.commentId)).toEqual(['1']);
      expect(store.isDismissed('1')).toBe(true);
    });
    await store.dismiss([entry('2')]);
    expect(ids(await dismissalDocs(conn))).toEqual(['1', '2']);
  });

  it('refuses every write with the 503 error until the store has loaded', async () => {
    const { store, app } = await build();
    jest.spyOn(app.get(MigrationService), 'isReady').mockReturnValue(false);
    jest.spyOn(app.get(MigrationService), 'assertReady').mockImplementation(() => {
      throw new DatabaseUnavailableError();
    });
    await expect(store.dismiss([entry('1')])).rejects.toBeInstanceOf(DatabaseUnavailableError);
    await expect(store.setDraft('PAY-1', draft())).rejects.toBeInstanceOf(DatabaseUnavailableError);
    expect(store.ready()).toBe(false);
  });
});

describe('JiraMentionsStore drafts (plan ruling R5)', () => {
  it('a file with no drafts loads with no drafts and its dismissals intact', async () => {
    const { store } = await build(file([entry('1')]));
    expect(store.draftFor('ABC-1')).toBeNull();
    expect(store.dismissed().map((d) => d.commentId)).toEqual(['1']);
  });

  it('setDraft then a reload returns it, and a second setDraft replaces it', async () => {
    const { app, store, conn } = await build();
    const d = draft();
    await store.setDraft('PAY-1', d);
    expect((await reloaded(app)).drafts).toEqual([{ key: 'PAY-1', ...d }]);
    await store.setDraft('PAY-1', draft('Second.'));
    expect(store.draftFor('PAY-1')?.text).toBe('Second.');
    expect(await draftDocs(conn)).toHaveLength(1);
  });

  it('a dismiss keeps the drafts and a draft keeps the dismissals', async () => {
    const { app, store } = await build();
    await store.setDraft('PAY-1', draft());
    await store.dismiss([entry('1')]);
    expect((await reloaded(app)).drafts).toHaveLength(1);
    await store.setDraft('PAY-2', draft());
    expect((await reloaded(app)).dismissed.map((d) => d.commentId)).toEqual(['1']);
  });

  it('drops a malformed draft alone and keeps the rest', async () => {
    const ok = { key: 'PAY-1', text: 'fine', sessionId: 'a', at: iso(0) };
    const { store } = await build(
      file(
        [entry('1')],
        [{ ...ok, key: 'PAY-2', text: '' }, { ...ok, key: 'PAY-3', at: 'not a date' }, { ...ok, key: 'PAY-4', sessionId: 7 }, { ...ok, key: 'PAY-5', sessionId: 'a b' }, 'junk', ok]
      )
    );
    expect(['PAY-2', 'PAY-3', 'PAY-4', 'PAY-5'].map((k) => store.draftFor(k))).toEqual([null, null, null, null]);
    expect(store.draftFor('PAY-1')).toEqual({ text: 'fine', sessionId: 'a', at: ok.at });
    expect(store.dismissed()).toHaveLength(1);
  });

  it('prunes a draft older than the window plus the grace on write, and keeps one exactly the window old', async () => {
    const { store, conn } = await build();
    await store.setDraft('PAY-1', draft('old', JIRA_MENTIONS_WINDOW_DAYS + 1 + 0.01));
    expect(store.draftFor('PAY-1')).toBeNull();
    expect(await draftDocs(conn)).toEqual([]);
    await store.setDraft('PAY-2', draft('edge', JIRA_MENTIONS_WINDOW_DAYS));
    expect(store.draftFor('PAY-2')?.text).toBe('edge');
    expect(PRUNE_GRACE_MS).toBe(DAY);
  });

  it('dropDraft of a missing key writes nothing; of a present one, leaves another key as it was', async () => {
    const { app, store, conn } = await build();
    await store.setDraft('PAY-1', draft());
    const write = jest.spyOn(app.get(JiraMentionsRepository), 'writeDrafts');
    expect(await store.dropDraft('PAY-9')).toBe(false);
    expect(write).not.toHaveBeenCalled();
    await store.setDraft('PAY-2', draft('two'));
    expect(await store.dropDraft('PAY-1')).toBe(true);
    expect(store.draftFor('PAY-1')).toBeNull();
    expect(store.draftFor('PAY-2')?.text).toBe('two');
    expect((await draftDocs(conn)).map((d) => d.key)).toEqual(['PAY-2']);
  });

  it('a failed write throws DatabaseUnavailableError and leaves the drafts unchanged', async () => {
    const { app, store } = await build();
    await store.setDraft('PAY-1', draft('kept'));
    await withMongoDown(app, async () => {
      await expect(store.setDraft('PAY-1', draft('lost'))).rejects.toBeInstanceOf(DatabaseUnavailableError);
      await expect(store.dropDraft('PAY-1')).rejects.toBeInstanceOf(DatabaseUnavailableError);
      expect(store.draftFor('PAY-1')?.text).toBe('kept');
    });
  });
});

/**
 * Fix round 1: writes to one list are serialised. Each builds its next state from memory WHEN ITS TURN COMES, so two overlapping calls cannot each build from
 * the same stale list and swap one over the other (a probe left memory ["2"] with Mongo ["1","2"]).
 */
describe('JiraMentionsStore concurrent writes', () => {
  it('two concurrent dismisses end with both, in memory and in Mongo', async () => {
    const { store, conn } = await build();
    await Promise.all([store.dismiss([entry('1')]), store.dismiss([entry('2')])]);
    expect(store.dismissed().map((d) => d.commentId).sort()).toEqual(['1', '2']);
    expect(ids(await dismissalDocs(conn))).toEqual(['1', '2']);
  });

  it('a dismiss racing a restore of another key keeps the right entries in both places', async () => {
    const { store, conn } = await build(file([entry('1', 'ABC-1')]));
    await Promise.all([store.dismiss([entry('2', 'ABC-2')]), store.restore('ABC-1')]);
    expect(store.dismissed().map((d) => d.commentId)).toEqual(['2']);
    expect(ids(await dismissalDocs(conn))).toEqual(['2']);
  });

  it('setDraft A plus setDraft B keeps both drafts, in memory and in Mongo', async () => {
    const { store, conn } = await build();
    await Promise.all([store.setDraft('A-1', draft('a')), store.setDraft('B-1', draft('b'))]);
    expect(store.draftFor('A-1')?.text).toBe('a');
    expect(store.draftFor('B-1')?.text).toBe('b');
    expect((await draftDocs(conn)).map((d) => d.key).sort()).toEqual(['A-1', 'B-1']);
  });

  it('a setDraft racing a dropDraft of another key keeps the set one and drops the other', async () => {
    const { store, conn } = await build();
    await store.setDraft('A-1', draft('old'));
    const [, dropped] = await Promise.all([store.setDraft('B-1', draft('new')), store.dropDraft('A-1')]);
    expect(dropped).toBe(true);
    expect(store.draftFor('A-1')).toBeNull();
    expect(store.draftFor('B-1')?.text).toBe('new');
    expect((await draftDocs(conn)).map((d) => d.key)).toEqual(['B-1']);
  });

  it('a failed write does not break the chain: the writes queued behind it still run, and the failed one changed nothing', async () => {
    const { store, conn } = await build();
    const repo = app0(store);
    jest.spyOn(repo, 'writeDismissals').mockRejectedValueOnce(new Error('boom'));
    const results = await Promise.allSettled([store.dismiss([entry('1')]), store.dismiss([entry('2')])]);
    expect(results[0].status).toBe('rejected');
    expect((results[0] as PromiseRejectedResult).reason).toBeInstanceOf(DatabaseUnavailableError);
    expect(results[1].status).toBe('fulfilled');
    expect(store.dismissed().map((d) => d.commentId)).toEqual(['2']);
    expect(ids(await dismissalDocs(conn))).toEqual(['2']);
  });
});

describe('JiraMentionsStore after a lost volume (bug #757)', () => {
  it('dismissals, drafts and marks deleted from Mongo under a running app are all back after resync, and a dismissal saved meanwhile lands once', async () => {
    const { app, store, conn } = await build();
    await store.dismiss([entry('1')]);
    await store.setDraft('ABC-1', draft('kept'));
    const poller = app.get(JiraPollerService) as unknown as { answeredAt: Map<string, string>; syncMarks(): void; marks: { flush(): Promise<void> } };
    const answered = iso(0);
    poller.answeredAt.set('ABC-9', answered);
    poller.syncMarks();
    await poller.marks.flush();

    // The volume goes; memory, the truth, does not.
    await conn.model(JIRA_MENTION_DISMISSAL_MODEL).deleteMany({});
    await conn.model(JIRA_MENTION_DRAFT_MODEL).deleteMany({});
    await conn.model(JIRA_MENTION_MARK_MODEL).deleteMany({});

    await Promise.all([app.get(JiraMentionsRepository).resync(), store.dismiss([entry('2')])]);
    expect(store.dismissed().map((d) => d.commentId).sort()).toEqual(['1', '2']);
    expect(ids(await dismissalDocs(conn))).toEqual(['1', '2']);
    const back = await reloaded(app);
    expect(back.dismissed.map((d) => d.commentId).sort()).toEqual(['1', '2']);
    expect(back.drafts.map((d) => [d.key, d.text])).toEqual([['ABC-1', 'kept']]);
    expect(back.marks).toEqual([{ key: 'ABC-9', answeredAt: answered }]);
  });

  it('a resend that fails rejects, so the repair records nothing', async () => {
    const { app, store } = await build();
    await store.dismiss([entry('1')]);
    jest.spyOn(app0(store), 'writeDismissals').mockRejectedValueOnce(new Error('boom'));
    await expect(app.get(JiraMentionsRepository).resync()).rejects.toBeInstanceOf(DatabaseUnavailableError);
  });

  it('a mark written after the loss and then dropped, whose remove failed, is gone from Mongo after the resend (#879)', async () => {
    const { app, conn } = await build();
    const poller = app.get(JiraPollerService) as unknown as { answeredAt: Map<string, string>; syncMarks(): void; marks: { flush(): Promise<void> } };
    poller.answeredAt.set('ABC-9', iso(0));
    poller.syncMarks();
    await poller.marks.flush();
    expect(await conn.model(JIRA_MENTION_MARK_MODEL).countDocuments()).toBe(1);

    jest.spyOn(app.get(JiraMentionsRepository), 'removeMarks').mockRejectedValueOnce(new Error('boom'));
    poller.answeredAt.delete('ABC-9');
    poller.syncMarks();
    await expect(poller.marks.flush()).rejects.toThrow('boom');

    await app.get(JiraMentionsRepository).resync();
    expect(await conn.model(JIRA_MENTION_MARK_MODEL).countDocuments()).toBe(0);
  });

  it('a resend slower than the general limit lands with the limit it is given, and a live save keeps the general one: 503 (#879)', async () => {
    const saved = process.env.BM_MONGO_URL;
    const proxy = await mongoProxy(testMongoUrl());
    const restoreLimit = setGeneralLimit(1_000);
    process.env.BM_MONGO_URL = proxy.url;
    try {
      const { app, store, conn } = await build();
      await store.dismiss([entry('1')]);
      await store.setDraft('ABC-1', draft('kept'));
      const poller = app.get(JiraPollerService) as unknown as { answeredAt: Map<string, string>; syncMarks(): void; marks: { flush(): Promise<void> } };
      poller.answeredAt.set('ABC-9', iso(0));
      poller.syncMarks();
      await poller.marks.flush();
      await conn.model(JIRA_MENTION_DISMISSAL_MODEL).deleteMany({});
      await conn.model(JIRA_MENTION_DRAFT_MODEL).deleteMany({});
      await conn.model(JIRA_MENTION_MARK_MODEL).deleteMany({});

      proxy.slow('update', 1_500);
      await app.get(JiraMentionsRepository).resync(20_000);
      const back = await reloaded(app);
      expect(back.dismissed.map((d) => d.commentId)).toEqual(['1']);
      expect(back.drafts.map((d) => d.key)).toEqual(['ABC-1']);
      expect(back.marks.map((m) => m.key)).toEqual(['ABC-9']);

      await expect(store.dismiss([entry('2')])).rejects.toBeInstanceOf(DatabaseUnavailableError);
    } finally {
      restoreLimit();
      process.env.BM_MONGO_URL = saved;
      await Promise.all(apps.splice(0).map((a) => a.close()));
      await proxy.close();
    }
  }, 30_000);
});

/** The store's repository, which a case spies on to fail one write. */
const app0 = (store: JiraMentionsStore): JiraMentionsRepository => (store as unknown as { repo: JiraMentionsRepository }).repo;
