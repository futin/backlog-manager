import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * A fresh `BM_JIRA_LINKS_FILE` before every test (a `setupFilesAfterEnv` entry, so `beforeEach` exists). The file is only the link store's first-boot import source
 * now (the store is Mongo), but the import reads it and renames it once imported, so a path shared by the whole process would hand the first case's file to
 * whichever case imports next. Registered before any suite hook, so a suite that sets the variable itself in its own `beforeEach` still wins. The directory does
 * not exist yet: a missing file is a recorded `none`, and a case that wants a file makes the directory itself. This helper opens no connection.
 */
const base = mkdtempSync(join(tmpdir(), 'bm-jira-links-'));
let n = 0;

beforeEach(() => {
  const dir = join(base, `case-${n++}`);
  process.env.BM_JIRA_LINKS_FILE = join(dir, 'jira-links.json');
  // The mentions store (Tasks 5-6 build the real one) gets the same per-case isolation, so no suite writes the developer's ~/.backlog-manager/settings/.
  process.env.BM_JIRA_MENTIONS_FILE = join(dir, 'jira-mentions.json');
});
