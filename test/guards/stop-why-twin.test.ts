import { STOP_WHY_MAX, readStopped } from '../../server/src/tracker/claim-state';
import { runMjs } from '../helpers/mjs-twin';

/**
 * A stop reason is cut twice: `backlog.mjs` cuts it before it sends, so a huge file cannot make the release too big to accept, and the server cuts again with
 * `readStopped` because it is what stores it. A skill's `tools/` imports nothing from the server, so the tool's copy is hand-written and this is what holds the
 * two together. A red case means the copies disagree — change both.
 */
describe('the stop reason is cut the same way by the server and by backlog.mjs', () => {
  const inputs = [
    'x',
    `  \n padded \t `,
    '   ',
    '',
    'x'.repeat(STOP_WHY_MAX),
    'x'.repeat(STOP_WHY_MAX + 1),
    `  ${'x'.repeat(STOP_WHY_MAX)}  `,
    // Two UTF-16 code units each, so a copy that counted characters as a person does would cut elsewhere.
    '😀'.repeat(STOP_WHY_MAX)
  ];
  const tool = runMjs<{ max: number; cut: string[] }>(
    { backlog: 'skills/backlog/tools/backlog.mjs' },
    'return { max: m.backlog.STOP_WHY_MAX, cut: input.map((why) => m.backlog.cutStopWhy(why)) };',
    inputs
  );

  it('holds the same maximum', () => {
    expect(tool.max).toBe(STOP_WHY_MAX);
  });

  it('cuts every case the same', () => {
    expect(tool.cut).toEqual(inputs.map((why) => readStopped({ why })?.why ?? ''));
  });
});
