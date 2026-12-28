import type { ReactNode } from 'react';

import { noUsageText, resetClockText, usagePercent, usageTone } from '../../lib/dashboards';
import { EFFORTS, MODELS } from '../../../../shared/agent';
import type { AgentsStatus, DashboardsView, MachineStatus } from '../../../../shared/types';
import { Meter } from '../ui/Meter';
import { Pill } from '../ui/Pill';
import { Sheet } from '../ui/Sheet';
import { ticked } from './DashboardSheet';
import { AgentsStatusLines, DispatchSetupSteps } from './DispatchStatus';
import { MachineIdentity, type ListMachine } from './DashboardsList';
import { useTimeZone } from '../../hooks/TimeZoneContext';

/**
 * The selected machine's detail on Settings › Dashboards (spec 2026-10-23 "The page" › Detail; a `Sheet`, `.claude/DESIGN.md` §8.2 and §8.6, with §7's
 * micro-labels for the model and effort pills). Top to bottom: the head (the list row's identity, then the page's switch and ↑ ↓ Edit Remove, or the Remove `Confirm`),
 * the `list`-scope refusal, the status line, the two usage windows, the Models and Efforts the machine may run, and the facts.
 *
 * **Two sources, never mixed in one reading.** Home's status line and setup steps read `useAgents` — the same status Home's dot reads, so a green dot can
 * never sit above open setup steps — and a remote's read its entry in `GET /api/dashboards/machines`. Usage, for Home too, is the machines read's. The
 * config half (head, lists, facts) reads `GET /api/dashboards` only, so it draws at once and the status half says `checking…` until its answer lands.
 *
 * **A remote's line is Home's ladder itself** (`AgentsStatusLines`, one component for both): `off`, `unreachable — <the server's error>`, `connected` with
 * the gaps that stop a launch or `· spawn on`, then the ceiling. Never a project count — the machines read does not carry `projectPaths`, so the ladder drops
 * that rung, and a line that drew `0 projects` would be a reading nobody took.
 *
 * **A machine that is switched off has one status line and no usage block.** The server asks it nothing, so there is no reading to draw: `checking…` would
 * promise an answer that is not coming, and an older answer would describe a machine this board no longer talks to. The config half stays as it is.
 *
 * **Models and efforts are facts, so they are `Pill`s, not `Chip`s** (the clickable primitive): every member of `MODELS` / `EFFORTS`, the allowed ones in
 * the normal look and the rest `off`, titled `not run on <label>`. "Allowed" is `ticked` — an empty list means "no narrowing", every member. Home's are drawn
 * the same way and, as on the old card, narrow nothing; no hint here says otherwise.
 *
 * **A token is never here.** The `Token` fact is the var's NAME and `✓ set`, or the not-set sentence — never drawn as a fault, because a dashboard that
 * trusts its tailnet (or, for Home, loopback) takes a call with no token, so an unset one is the common, working case. Every value is a named field.
 */

type Remote = DashboardsView['dashboards'][number];

/** The token's fact: the var's NAME (in `<code>`, like every other name-of-a-thing fact) and whether it is set, and nothing of its value — the payload never
 * carries one. */
function TokenLine({ tokenVar, set }: { tokenVar: string; set: boolean }) {
  return (
    <>
      <code>{tokenVar}</code>
      {set ? ' ✓ set' : ' not set — needed only if that dashboard does not trust this machine; then add it to .env and restart'}
    </>
  );
}

/**
 * Both windows as side-by-side tiles (stacked on a phone), each a meter with its reset as a clock time in the shared zone (#241) under it (`resetClockText` — absolute, unlike the launch sheet's
 * relative `fiveHourResetText`). No figure: one muted line, `noUsageText`'s — specific only where the server already knows (unreachable, stale).
 */
function Usage({ status, now }: { status: MachineStatus | null; now: number }) {
  const { zone } = useTimeZone();
  if (status === null) return <p className="dash-page-muted">checking…</p>;
  const { usage } = status;
  if (usage === null) return <p className="dash-page-muted">{noUsageText(status)}</p>;
  const windows = [
    { label: '5 h', w: usage.fiveHour },
    { label: 'week', w: usage.week }
  ];
  return (
    <>
      {windows.map(({ label, w }) => {
        const reset = resetClockText(w.resetsAt, now, zone);
        return (
          <span key={label} className="dash-page-tile">
            <Meter label={label} value={`${usagePercent(w.pct)}%`} fraction={w.pct / 100} tone={usageTone(w.pct)} width="fill" />
            {reset !== null && <span className="dash-page-muted">{reset}</span>}
          </span>
        );
      })}
    </>
  );
}

function Allowed({ list, all, label }: { list: string[]; all: readonly string[]; label: string }) {
  const allowed = ticked(list, all);
  return (
    <span className="dash-page-pills">
      {all.map((m) => {
        const on = allowed.includes(m);
        return (
          <Pill key={m} off={!on} title={on ? undefined : `not run on ${label}`}>
            {m}
          </Pill>
        );
      })}
    </span>
  );
}

export function DashboardDetail({
  machine,
  home,
  remote,
  agents,
  status,
  controls,
  notice
}: {
  machine: ListMachine;
  /** The view's Home entry — read for Home's own facts only. */
  home: DashboardsView['home'];
  /** The remote's entry, or `null` when `machine` is Home. */
  remote: Remote | null;
  /** `useAgents`' status — Home's status line and setup steps. */
  agents: AgentsStatus | null;
  /** This machine's entry in the machines read; `null` before it lands or when the answer lacks the machine. */
  status: MachineStatus | null;
  /** The head's right side: the page's switch and ↑ ↓ Edit Remove, or the Remove `Confirm` in their place. */
  controls: ReactNode;
  /** The `list`-scope refusal row, or nothing. */
  notice: ReactNode;
}) {
  const now = Date.now();
  const models = remote === null ? home.models : remote.models;
  const efforts = remote === null ? home.efforts : remote.efforts;
  return (
    <Sheet as="section" className="dash-page-detail">
      <div className="dash-page-head">
        <MachineIdentity machine={machine} account={false} />
        <span className="dash-page-controls">{controls}</span>
      </div>
      {notice}
      {remote === null ? (
        <>
          <p className="dash-page-status set-hint">
            dispatch <AgentsStatusLines status={agents} />
          </p>
          <DispatchSetupSteps status={agents} />
        </>
      ) : (
        <p className="dash-page-status set-hint">
          {/* A span of its own so `checking…` sits in an element, as Home's does behind its `dispatch` word. */}
          <span>
            {machine.off ? 'turned off — not contacted, and not offered for launches' : <AgentsStatusLines status={status} />}
          </span>
        </p>
      )}
      {!machine.off && (
        <div className="dash-page-usage">
          <Usage status={status} now={now} />
        </div>
      )}
      <dl className="dash-page-facts set-hint">
        <dt>Models</dt>
        <dd>
          <Allowed list={models} all={MODELS} label={machine.label} />
        </dd>
        <dt>Efforts</dt>
        <dd>
          <Allowed list={efforts} all={EFFORTS} label={machine.label} />
        </dd>
      </dl>
      <dl className="dash-page-facts set-hint">
        <dt>Dashboard</dt>
        {remote === null ? (
          <dd>
            <code>{home.url}</code> <Pill>BM_AGENTS_URL</Pill>
          </dd>
        ) : (
          <dd>
            <code>{remote.url}</code>
          </dd>
        )}
        {/* A second entry of this machine has no board or machine name of its own: both are Home's, so neither is drawn as if it were its own. */}
        {remote !== null && !remote.local && (
          <>
            <dt>Board</dt>
            <dd>{remote.bmUrl ? <code>{remote.bmUrl}</code> : '—'}</dd>
            <dt>Machine name</dt>
            <dd>{remote.host ? <code>{remote.host}</code> : '—'}</dd>
          </>
        )}
        <dt>Account</dt>
        <dd>{machine.account ? <Pill>{machine.account}</Pill> : '—'}</dd>
        <dt>Token</dt>
        <dd>
          {remote === null || remote.local ? (
            <TokenLine tokenVar={home.tokenVar} set={home.tokenSet} />
          ) : (
            <TokenLine tokenVar={remote.tokenVar} set={remote.tokenSet} />
          )}
        </dd>
      </dl>
    </Sheet>
  );
}
