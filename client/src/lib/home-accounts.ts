import { usagePercent } from './dashboards';
import type { HomeAccount, HomeAccounts } from '../../../shared/types';

/** "There is no list to read" — the server's own answer for a dashboard that is off, down or too old, and what a failed read of the route itself counts as. */
export const NO_ACCOUNT_LIST: HomeAccounts = { accounts: null, defaultId: null };

/** The option that names no account: the dashboard decides, as it did before a board could pick. */
export const DEFAULT_ACCOUNT = '';

/**
 * One account in the select's words, leaving out whatever the dashboard does not know. An account without a login says that INSTEAD of its figures: it cannot
 * be picked, and that is the only thing worth reading about it.
 */
function optionOf(account: HomeAccount): { value: string; label: string; disabled?: boolean } {
  if (!account.signedIn) return { value: account.id, label: `${account.name} · no login`, disabled: true };
  const parts = [
    account.name,
    account.plan,
    account.fiveHourPct === null ? null : `5 h ${usagePercent(account.fiveHourPct)}%`,
    account.weekPct === null ? null : `week ${usagePercent(account.weekPct)}%`
  ];
  return { value: account.id, label: parts.filter((part) => part !== null).join(' · ') };
}

/**
 * The Home sheet's `Account` options, or `null` for "draw the text field": one account, or no list, leaves nothing to pick.
 *
 * `stored` is the board's pick, and it is offered whatever the list says — signed out, gone from the list, or with no list at all — because a pick the sheet
 * does not show is one nobody can undo. Its stored name is used only when the list cannot name it: a rename in the dashboard shows here at once.
 */
export function homeAccountOptions(
  list: HomeAccounts,
  stored: { id: string; name: string | null } | null
): { value: string; label: string; disabled?: boolean }[] | null {
  const accounts = list.accounts ?? [];
  const pickable = accounts.length >= 2;
  if (!pickable && stored === null) return null;

  const defaultName = accounts.find((a) => a.id === list.defaultId)?.name;
  const options = [
    { value: DEFAULT_ACCOUNT, label: defaultName === undefined ? 'Dashboard default' : `Dashboard default · ${defaultName}` },
    ...accounts.filter((a) => pickable || a.id === stored?.id).map(optionOf)
  ];
  if (stored !== null && !accounts.some((a) => a.id === stored.id)) {
    const name = stored.name ?? stored.id;
    options.push({ value: stored.id, label: list.accounts === null ? name : `${name} · not found` });
  }
  return options;
}
