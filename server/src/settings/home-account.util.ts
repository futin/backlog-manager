/**
 * The picked Home account, as the `dashboards` settings document stores it: `home.accountId`, the dashboard's own `accountUuid`. Pure, and here in `settings/`
 * rather than beside the rest of that document's rules in `agents/dashboards/`, because the runs route (`orchestrator/`) needs the pick too and nothing outside
 * `agents/` may import from it (`test/guards/server-layering.test.ts`).
 */

/**
 * Letters, digits and dashes, at most 64. Deliberately wider than a uuid: the id is the dashboard's, and this server only has to know that it is safe to put in a
 * query string and in a hold's FILE NAME (`usage-hold-<id>.json`) — no separator, no dot, no whitespace. `orchestrate.mjs` and `tick-hold.mjs` hold the
 * same rule by hand, pinned to this one by `test/guards/usage-hold-twin.test.ts`.
 */
const ACCOUNT_ID = /^[A-Za-z0-9-]{1,64}$/;

export function isAccountId(v: unknown): v is string {
  return typeof v === 'string' && ACCOUNT_ID.test(v);
}

const isPlainObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);

/** The picked account's id from the RAW stored document, or `null` when nothing (or nothing valid) is picked. */
export function pickedAccountId(rawDashboardsDocument: unknown): string | null {
  if (!isPlainObject(rawDashboardsDocument) || !isPlainObject(rawDashboardsDocument.home)) return null;
  const { accountId } = rawDashboardsDocument.home;
  return isAccountId(accountId) ? accountId : null;
}
