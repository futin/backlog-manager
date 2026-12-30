import { actComponent, actGuardMessage, isActWarning } from '../helpers/act-guard';

/*
  The act guard's pure parts (#668). `test/helpers/act-guard.ts` is registered in `jest.config.ts`'s `setupFilesAfterEnv` and fails any test that logs a React
  `not wrapped in act(...)` warning; these cases pin what it counts as one, which component it names, and the message a failing test reads. The red run that
  proved it detects real warnings is recorded on the PR; this suite keeps the recogniser honest without needing jsdom.
*/

// React 18's shape: the format string first, behind a `Warning: ` prefix, the component for its `%s` second, the component stack third.
const ACT = ['Warning: An update to %s inside a test was not wrapped in act(...).\n\nWhen testing, code that causes React state updates…', 'JiraLaunchSheet', ''];
// React 19's, the installed one: no prefix and no stack argument.
const ACT_19 = ['An update to %s inside a test was not wrapped in act(...).\n\nWhen testing, code that causes React state updates…', 'JiraLaunchSheet'];

describe('isActWarning', () => {
  it('recognises React’s act warning', () => {
    expect(isActWarning(ACT)).toBe(true);
  });

  it('leaves every other React warning alone', () => {
    expect(isActWarning(['Warning: Encountered two children with the same key, `%s`…', 'x'])).toBe(false);
  });

  it('is false for a non-string first argument and for no arguments', () => {
    expect(isActWarning([new Error('boom')])).toBe(false);
    expect(isActWarning([])).toBe(false);
    expect(isActWarning([42])).toBe(false);
  });
});

describe('React 19’s act warning', () => {
  it('is recognised without the `Warning:` prefix, and its component is named', () => {
    expect(isActWarning(ACT_19)).toBe(true);
    expect(actComponent(ACT_19)).toBe('JiraLaunchSheet');
  });
});

describe('actComponent', () => {
  it('names the component React passed for the `%s`', () => {
    expect(actComponent(ACT)).toBe('JiraLaunchSheet');
  });

  it('is null for a call that is not an act warning', () => {
    expect(actComponent(['Warning: Encountered two children with the same key, `%s`…', 'x'])).toBeNull();
  });

  it('is null for an act warning whose second argument is not a string', () => {
    expect(actComponent([ACT[0], 42])).toBeNull();
  });
});

describe('actGuardMessage', () => {
  it('is null when nothing was recorded', () => {
    expect(actGuardMessage([])).toBeNull();
  });

  it('counts per component in first-seen order, names an unnamed one, and points at the remedy', () => {
    expect(actGuardMessage(['JiraLaunchSheet', null, 'JiraLaunchSheet'])).toBe(
      '3 React act() warning(s) in this test: JiraLaunchSheet ×2, unknown component ×1 — await what the background fetch renders, or settle it (test/helpers/settle.ts)'
    );
  });

  it('says where, when the check is not the per-test one', () => {
    expect(actGuardMessage(['BoardView'], 'after the last check in this file')).toMatch(/^1 React act\(\) warning\(s\) after the last check in this file: BoardView ×1 — /);
  });
});
