import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { runMjs } from '../helpers/mjs-twin';

/**
 * #1029: "this session was cut off by the Claude usage limit" is decided twice — by `detectUsageLimit` in `skills/backlog-orchestrate/tools/orchestrate.mjs`
 * (which writes the hold and continues the item) and by `readSession` in `skills/backlog-retro/tools/lib/sessions.mjs` (whose `terminated` is what the retro
 * counts). One skill's `tools/` never imports another's, so the retro's is a hand copy, and before #1029 it had no such rule at all: every limit was counted as
 * an ordinary `error`.
 *
 * Both readers run over one table of transcripts, every answer stated by hand. `limited` has to be true exactly where `terminated` is `usage-limit`, with one
 * exception, `SPEND_LIMIT_WITH_429`: the runner holds on any 429, while the retro keeps a spend limit under its own name. A red case means the copies disagree
 * — change BOTH, never only the side this suite reads. Every transcript ends in a newline, because the two readers frame an unterminated last line differently
 * on purpose (see `peak-context-twin.test.ts`).
 */
const init = { type: 'system', subtype: 'init', session_id: 's-1' };
const assistant = (error?: unknown) => ({ type: 'assistant', message: { content: [{ type: 'text', text: 'x' }] }, ...(error === undefined ? {} : { error }) });
const result = (fields: Record<string, unknown>) => ({ type: 'result', session_id: 's-1', ...fields });

const SPEND_LIMIT_WITH_429 = 'a spend limit that also carries a 429';

const TRANSCRIPTS: Array<[string, unknown[], boolean, string | null]> = [
  ['a 429 with no assistant error', [assistant(), result({ is_error: true, api_error_status: 429 })], true, 'usage-limit'],
  ['a rate_limit assistant error with no status', [assistant('rate_limit'), result({ is_error: true })], true, 'usage-limit'],
  ['both signs', [assistant('rate_limit'), result({ is_error: true, api_error_status: 429 })], true, 'usage-limit'],
  [SPEND_LIMIT_WITH_429, [assistant('rate_limit'), result({ is_error: true, api_error_status: 429, result: "You've hit your spend limit" })], true, 'spend-limit'],
  ['a spend limit with no 429', [assistant(), result({ is_error: true, result: "You've hit your spend limit" })], false, 'spend-limit'],
  ['a 500', [assistant('server_error'), result({ is_error: true, api_error_status: 500 })], false, 'error'],
  ['a 429 written as text', [assistant(), result({ is_error: true, api_error_status: '429' })], false, 'error'],
  ['a rate_limit the session recovered from, then another error', [assistant('rate_limit'), assistant(), result({ is_error: true })], false, 'error'],
  ['a 429 on a result that is not an error', [assistant('rate_limit'), result({ is_error: false, api_error_status: 429 })], false, 'ok'],
  ['an is_error that is not exactly true', [assistant('rate_limit'), result({ is_error: 'yes', api_error_status: 429 })], false, 'error'],
  [
    'a limited segment and a resumed one that finished',
    [assistant('rate_limit'), result({ is_error: true, api_error_status: 429 }), assistant(), result({ is_error: false })],
    false,
    'ok'
  ],
  ['a healthy session', [assistant(), result({ is_error: false })], false, 'ok'],
  ['no result at all', [assistant('rate_limit')], false, null]
];

describe('the usage limit is one rule in orchestrate.mjs and the retro', () => {
  const dir = mkdtempSync(join(tmpdir(), 'usage-limit-twin-'));
  const files = TRANSCRIPTS.map(([, events], i) => {
    const file = join(dir, `task-${i}.jsonl`);
    writeFileSync(file, [init, ...events].map((event) => `${JSON.stringify(event)}\n`).join(''));
    return file;
  });

  const got = runMjs<Array<{ limited: boolean; terminated: string | null }>>(
    { orchestrate: 'skills/backlog-orchestrate/tools/orchestrate.mjs', retro: 'skills/backlog-retro/tools/lib/sessions.mjs' },
    `return input.map((file) => ({
       limited: m.orchestrate.detectUsageLimit(file).limited,
       terminated: m.retro.readSession(file, null).result?.terminated ?? null,
     }));`,
    files
  );

  it.each(TRANSCRIPTS.map(([name, , limited, terminated], i) => [name, limited, terminated, i] as const))(
    '%s: limited %s, terminated %s',
    (_name, limited, terminated, i) => {
      expect(got[i]).toEqual({ limited, terminated });
    }
  );

  it('a spend limit with a 429 is the only transcript the two sides name differently', () => {
    const differ = TRANSCRIPTS.filter((_row, i) => got[i].limited !== (got[i].terminated === 'usage-limit')).map(([name]) => name);
    expect(differ).toEqual([SPEND_LIMIT_WITH_429]);
  });
});
