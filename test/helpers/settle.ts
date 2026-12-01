import { act } from '@testing-library/react';

/**
 * Lets a component's on-mount fetches land inside `act()`, so their `setState`s do not trip the act guard (`test/helpers/act-guard.ts`, #668).
 *
 * Reach for it ONLY when the test does not otherwise await something the background fetch renders. Awaiting that (`findBy…` on the text the fetch produces,
 * or `waitFor` on the mocked `fetch` having been called for the URL and the text it leads to) is always the better fix: it also proves the fetch happened.
 * `settle()` is for a fetch the test is not about — a provider's read in a suite about some other group, an agent-status read in a test about a form — and
 * the right place for it is once, inside the suite's own render helper, never a blanket call after every render.
 *
 * One empty async `act` is the whole of it: a mocked `fetch → res.json() → setState` chain is two microtask hops, and one `act` drained every chain in the
 * nine suites that needed this (measured when it was written — a second and third flush changed nothing). A fetch the suite leaves pending forever never
 * resolves and so never warns — `settle()` does not wait for it, and does not need to.
 */
export async function settle(): Promise<void> {
  await act(async () => {});
}
