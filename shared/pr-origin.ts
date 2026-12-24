// Reader for the origin stamp a skill writes into a PR body (writer: skills/backlog/tools/origin-stamp.mjs):
//
//   <!-- backlog-manager:origin session=<id> [machine=<name>] [item=<id>:<session>…] -->
//
// The parsed session id ends up in an href the CLIENT builds, so the rule here is strict: anything outside the grammar yields null (or drops that one key),
// never a sanitised or partial value. The grammar regexes mirror the writer's; shared/ is TypeScript consumed by server and client and cannot import a
// skill's .mjs, so the two are kept equal by hand and by the stamp tests.

export interface PrOrigin {
  session: string;
  machine: string | null;
  items: Array<{ id: string; session: string }>;
}

const ITEM_ID = /^[A-Za-z0-9-]{1,64}$/;
const SESSION_ID = /^[A-Za-z0-9-]{1,128}$/;
const MACHINE = /^[A-Za-z0-9._-]{1,64}$/;
const MAX_ITEMS = 50;
const STAMP_LINE = /^<!-- backlog-manager:origin (.*) -->$/;

/**
 * The origin of a PR from its body, or null. Only a whole trimmed line counts, so a stamp quoted inline in prose is ignored, and a line inside a fenced block
 * (an odd number of ``` lines above it) is ignored too — a PR body can quote a stamp as an example. The LAST such line is the one parsed even when it is
 * malformed: falling back to an earlier stamp would let a stale one outvote the one the opener actually wrote last.
 */
export function parseOriginStamp(body: string | null): PrOrigin | null {
  if (!body) return null;
  let fences = 0;
  let last: string | null = null;
  for (const raw of body.split(/\r?\n/)) {
    const line = raw.trim();
    if (line.startsWith('```')) {
      fences++;
      continue;
    }
    if (fences % 2 !== 0) continue;
    const m = STAMP_LINE.exec(line);
    if (m) last = m[1];
  }
  if (last === null) return null;

  let session: string | null = null;
  let sessionSeen = false;
  let machine: string | null = null;
  let machineSeen = false;
  const items: PrOrigin['items'] = [];
  const seen = new Set<string>();
  for (const token of last.split(/\s+/)) {
    const eq = token.indexOf('=');
    if (eq < 0) continue;
    const key = token.slice(0, eq);
    const value = token.slice(eq + 1);
    if (key === 'session') {
      // Two session keys are ambiguous about which one the board should link, so the whole stamp is void.
      if (sessionSeen) return null;
      sessionSeen = true;
      session = SESSION_ID.test(value) ? value : null;
    } else if (key === 'machine') {
      // Same ambiguity as a second session key, whether or not either value is valid.
      if (machineSeen) return null;
      machineSeen = true;
      machine = MACHINE.test(value) ? value : null;
    } else if (key === 'item') {
      if (seen.size >= MAX_ITEMS) continue;
      const parts = value.split(':');
      if (parts.length !== 2 || !ITEM_ID.test(parts[0]) || !SESSION_ID.test(parts[1]) || seen.has(parts[0])) continue;
      seen.add(parts[0]);
      items.push({ id: parts[0], session: parts[1] });
    }
  }
  if (session === null) return null;
  return { session, machine, items };
}

/** The slice of `DashboardsView` the resolver reads. `local` marks a second entry of this machine, which the resolver treats as no dashboard at all. */
export interface OriginView {
  home: { label: string; machine: string | null };
  dashboards: Array<{ name: string; host: string; url: string; local?: boolean }>;
}

export type OriginTarget = { kind: 'home'; label: string } | { kind: 'remote'; label: string; linkBase: string } | null;

/**
 * Which dashboard a PR's origin session lives on. A non-empty machine name that matches nothing is never guessed into Home: a wrong link opens another
 * machine's session list, which is worse than no link. The one guess allowed is a stamp with no machine when Home is the only dashboard there is.
 *
 * A second entry of this machine (`local`) is skipped throughout: its sessions run on Home's dashboard and stamp Home's machine name, so no stamp is its, and
 * it is not "another dashboard" that would make a machine-less stamp ambiguous.
 */
export function resolveOrigin(origin: PrOrigin, view: OriginView | null): OriginTarget {
  if (view === null) return null;
  const m = origin.machine;
  const remotes = view.dashboards.filter((d) => !d.local);
  if (m && view.home.machine && m === view.home.machine) return { kind: 'home', label: view.home.label };
  if (m) {
    const hit = remotes.find((d) => d.host === m || d.name === m);
    if (hit) return { kind: 'remote', label: hit.name, linkBase: hit.url };
  }
  if (m === null && remotes.length === 0) return { kind: 'home', label: view.home.label };
  return null;
}
