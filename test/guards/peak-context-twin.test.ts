import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { runMjs } from '../helpers/mjs-twin';

/**
 * #657: how much context one transcript event carried — input + cache read + cache creation — is written twice, as `contextTokensOf` in
 * `skills/backlog-orchestrate/tools/orchestrate.mjs` (its `readSessionUsage` takes the max as `peakContextTokens`, which `fix-mode` gates a fix loop on) and in
 * `skills/backlog-retro/tools/lib/sessions.mjs` (its `readSession` builds the retro's `context.peak` and `floor` from it). One skill's `tools/` never imports
 * another's, so both are hand copies; before #657 they also differed — the retro counted a truthy non-object `usage` as a zero-token event, the runner did not
 * — so the run and its retro could disagree about which sessions were long.
 *
 * Two checks: both functions over the same events, every answer stated by hand in `EVENTS`; and both readers over one newline-terminated transcript, which must
 * give the same peak. Their LINE FRAMING differs on purpose (the runner drops an unterminated final line because it reads a live stream; the retro reads every
 * line), so the fixture ends in a newline — the one framing on which the two peaks are defined to agree. A red case means the copies disagree — change BOTH,
 * never only the side this suite reads.
 */
const assistant = (usage: unknown) => ({ type: 'assistant', message: { usage } });

const EVENTS: Array<[string, unknown, number | null]> = [
  ['all three terms', assistant({ input_tokens: 10, cache_read_input_tokens: 200, cache_creation_input_tokens: 3000 }), 3210],
  ['cache creation missing', assistant({ input_tokens: 10, cache_read_input_tokens: 200 }), 210],
  ['only input', assistant({ input_tokens: 7 }), 7],
  ['output tokens are not context', assistant({ input_tokens: 5, output_tokens: 900 }), 5],
  ['a non-finite term counts 0', assistant({ input_tokens: 5, cache_read_input_tokens: 'lots', cache_creation_input_tokens: null }), 5],
  ['an empty usage object', assistant({}), 0],
  ['no usage', { type: 'assistant', message: {} }, null],
  ['no message', { type: 'assistant' }, null],
  ['a non-object usage', assistant(42), null],
  ['a user event', { type: 'user', message: { usage: { input_tokens: 10 } } }, null],
  ['a result event', { type: 'result', usage: { input_tokens: 10 } }, null],
  ['null', null, null],
];

const TRANSCRIPT = [
  JSON.stringify({ type: 'system', subtype: 'init', session_id: 's-1' }),
  JSON.stringify(assistant({ input_tokens: 10, cache_read_input_tokens: 1000, cache_creation_input_tokens: 500 })),
  'not json at all',
  JSON.stringify(assistant({ input_tokens: 4, cache_read_input_tokens: 9000, cache_creation_input_tokens: 2000 })),
  JSON.stringify({ type: 'user', message: { usage: { input_tokens: 999999 } } }),
  JSON.stringify(assistant({ input_tokens: 1, cache_read_input_tokens: 3000 })),
  JSON.stringify({ type: 'result', session_id: 's-1', usage: { input_tokens: 15 } }),
].join('\n') + '\n';

const TRANSCRIPT_PEAK = 4 + 9000 + 2000;

describe('peak context is one rule in orchestrate.mjs and the retro', () => {
  const file = join(mkdtempSync(join(tmpdir(), 'peak-context-twin-')), 'item.jsonl');
  writeFileSync(file, TRANSCRIPT);

  const tools = runMjs<{ orchestrate: Array<number | null>; retro: Array<number | null>; runPeak: unknown; retroPeak: unknown }>(
    { orchestrate: 'skills/backlog-orchestrate/tools/orchestrate.mjs', retro: 'skills/backlog-retro/tools/lib/sessions.mjs' },
    `return {
       orchestrate: input.events.map((e) => m.orchestrate.contextTokensOf(e)),
       retro: input.events.map((e) => m.retro.contextTokensOf(e)),
       runPeak: m.orchestrate.readSessionUsage(input.file)?.peakContextTokens ?? null,
       retroPeak: m.retro.readSession(input.file, null).context?.peak ?? null,
     };`,
    { events: EVENTS.map(([, event]) => event), file }
  );

  it.each(EVENTS.map(([name, , want], i) => [name, want, i] as const))('%s carries %s on both sides', (_name, want, i) => {
    expect({ orchestrate: tools.orchestrate[i], retro: tools.retro[i] }).toEqual({ orchestrate: want, retro: want });
  });

  it('both readers find the same peak in one newline-terminated transcript', () => {
    expect({ run: tools.runPeak, retro: tools.retroPeak }).toEqual({ run: TRANSCRIPT_PEAK, retro: TRANSCRIPT_PEAK });
  });
});
