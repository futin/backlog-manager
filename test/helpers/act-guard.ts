/**
 * Fails any test that logs a React `not wrapped in act(...)` warning, naming the component (a `setupFilesAfterEnv` entry, so `afterEach` exists).
 *
 * Why it exists: a component (or a provider it sits in) that fetches on mount gets its mocked `fetch` resolved a microtask later, and a test that awaits only
 * what it asserts ends with those `setState`s landing outside any `act()` scope while the tree is still mounted — Testing Library unmounts only after the test.
 * Before this file the jsdom suites logged 114 such warnings from 9 suites on every run (#668). Each one was benign, and that was the problem: a real act
 * warning — a genuine race, an update a test never waited for — was buried in a hundred identical ones, and nobody read any of them.
 *
 * Why it FAILS rather than filters: a console filter would hide the real warning too, which is the one this guard exists to surface. So every act warning is
 * still forwarded to the original `console.error`, where the log shows it, and the test that caused it fails in `afterEach` with the component named. The
 * remedy is in the message: await something the background fetch renders, or, when the test has nothing to await, `settle()` (`test/helpers/settle.ts`).
 *
 * Scope: act warnings ONLY. Every other `console.error` call is forwarded untouched — this is not a general "no console output" rule.
 *
 * The `afterAll` backstop is for a warning that lands after this file's `afterEach` has already run for its test (a microtask that resolves during Testing
 * Library's own cleanup hook): it would otherwise be recorded and never reported, and the file would end green with a warning in its log.
 */

const MARKER = 'not wrapped in act(';

/** True when a `console.error` call's arguments are React's act warning: a first argument that is a string carrying `not wrapped in act(`. */
export function isActWarning(args: unknown[]): boolean {
  return typeof args[0] === 'string' && args[0].includes(MARKER);
}

/** The component an act warning names — React 18 passes it as the second argument, for the message's `%s` — or `null` when there is none to read. */
export function actComponent(args: unknown[]): string | null {
  if (!isActWarning(args)) return null;
  return typeof args[1] === 'string' ? args[1] : null;
}

/** The failure message for one batch of recorded components, `null` when the batch is empty. Counted per component, in first-seen order. */
export function actGuardMessage(components: (string | null)[], where = 'in this test'): string | null {
  if (components.length === 0) return null;
  const counts = new Map<string, number>();
  for (const c of components) {
    const name = c ?? 'unknown component';
    counts.set(name, (counts.get(name) ?? 0) + 1);
  }
  const named = [...counts].map(([name, n]) => `${name} ×${n}`).join(', ');
  return (
    `${components.length} React act() warning(s) ${where}: ${named}` +
    ' — await what the background fetch renders, or settle it (test/helpers/settle.ts)'
  );
}

// `afterEach` is the marker that a test framework is installed: a plain node import of the pure parts above must not wrap `console.error`. Under jest the
// guard's own unit suite (`test/guards/act-guard.test.ts`) shares this setup file's module instance, so its import wraps nothing a second time.
if (typeof afterEach === 'function') {
  let recorded: (string | null)[] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => {
    if (isActWarning(args)) recorded.push(actComponent(args));
    original.apply(console, args);
  };

  const flush = (where?: string) => {
    const message = actGuardMessage(recorded, where);
    recorded = [];
    if (message) throw new Error(message);
  };

  afterEach(() => flush());
  afterAll(() => {
    flush('after the last check in this file');
    console.error = original;
  });
}
