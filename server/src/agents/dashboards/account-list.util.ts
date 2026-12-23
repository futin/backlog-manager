import { isAccountId } from '../../settings/home-account.util';
import { raceDeadline, releaseBody, startDeadline } from '../../outbound.util';
import { authHeaders, type AgentsConfig } from '../config.util';

/** The bound every outbound read of the dashboards settings keeps (`USAGE_TIMEOUT_MS`, `OFFERS_TIMEOUT_MS`): a sheet opens on this answer. */
export const ACCOUNTS_TIMEOUT_MS = 5_000;

/** One account as the dashboard lists it. `usage` stays as received: `UsageService`'s window reader needs its `resetsAt`, the sheet only the two percentages. */
export interface AccountEntry {
  id: string;
  name: string;
  plan: string | null;
  signedIn: boolean;
  usageStatus: string | null;
  usage: unknown;
}

/**
 * The list, or why there is none. `absent` is a 404 — a dashboard too old to know more than one account — and is kept apart from `failed` because the two mean
 * opposite things to the tick's usage route: the first still has one account whose limits can be read the old way, the second says nothing at all.
 */
export type AccountList = { kind: 'ok'; entries: AccountEntry[]; defaultId: string | null } | { kind: 'absent' } | { kind: 'off' } | { kind: 'failed' };

const isRecord = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);

/**
 * The one fetch of a dashboard's `GET /api/accounts`. Never throws: a failed outbound read is data here, as in `UsageService`. An entry is rebuilt field by field,
 * so whatever else the dashboard sends (a badge, and anything a later version adds) stops in this function; one without a valid id or a name is dropped, because
 * the id goes into spawn bodies and file names and the name is the only thing a person can tell two accounts apart by.
 */
export async function fetchAccountList(cfg: AgentsConfig): Promise<AccountList> {
  if (!cfg.enabled) return { kind: 'off' };
  const deadline = startDeadline(ACCOUNTS_TIMEOUT_MS, () => new Error(`/api/accounts timed out after ${ACCOUNTS_TIMEOUT_MS / 1000} s`));
  const request = (async (): Promise<AccountList> => {
    const res = await fetch(`${cfg.url}/api/accounts`, { headers: authHeaders(cfg), signal: deadline.signal });
    if (!res.ok) {
      await releaseBody(res);
      return { kind: res.status === 404 ? 'absent' : 'failed' };
    }
    return readList((await res.json()) as unknown);
  })();
  try {
    return await raceDeadline(request, deadline);
  } catch {
    return { kind: 'failed' };
  } finally {
    deadline.clear();
  }
}

function readList(body: unknown): AccountList {
  if (!isRecord(body) || !Array.isArray(body.accounts)) return { kind: 'failed' };
  const entries = body.accounts.flatMap((raw: unknown): AccountEntry[] => {
    if (!isRecord(raw) || !isAccountId(raw.accountUuid) || typeof raw.name !== 'string' || raw.name.trim() === '') return [];
    return [
      {
        id: raw.accountUuid,
        name: raw.name.trim(),
        plan: typeof raw.plan === 'string' && raw.plan !== '' ? raw.plan : null,
        signedIn: raw.signedIn === true,
        usageStatus: typeof raw.usageStatus === 'string' ? raw.usageStatus : null,
        usage: raw.usage ?? null
      }
    ];
  });
  return { kind: 'ok', entries, defaultId: isAccountId(body.defaultAccountUuid) ? body.defaultAccountUuid : null };
}
