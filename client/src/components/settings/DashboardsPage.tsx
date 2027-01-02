import { useState } from 'react';
import type { ReactNode } from 'react';

import { REQUEST_IN_FLIGHT, useAction } from '../../hooks/useAction';
import { useAgents } from '../../hooks/useAgents';
import { useDashboards } from '../../hooks/useDashboards';
import { useMachines } from '../../hooks/useMachines';
import { useMountedRef } from '../../hooks/useMountedRef';
import { writeFailure } from '../../lib/agents';
import { deleteEntry, HOME_MACHINE, machineIds, pickSelected, saveEntry, saveHome, saveSuggestion, setEntryEnabled, statusFor } from '../../lib/dashboards';
import { dispatchDotTone } from '../../../../shared/agent';
import { DASHBOARD_MAX_REMOTES, type DashboardsView } from '../../../../shared/types';
import { Chip } from '../ui/Chip';
import { Confirm } from '../ui/Confirm';
import { Sheet } from '../ui/Sheet';
import { SettingsErrorRow, SettingsGroup, SettingsRow } from '../ui/SettingsRow';
import { Switch } from '../ui/Switch';
import { DashboardDetail } from './DashboardDetail';
import { DashboardSheet } from './DashboardSheet';
import { DashboardsList, type ListMachine } from './DashboardsList';
import { AgentsStatusLines, DispatchSetupSteps } from './DispatchStatus';
import { SuggestCard } from './SuggestCard';

/**
 * Settings › Dashboards (spec 2026-10-23; multi-dashboard spec "Settings" before it; drawn to `.claude/DESIGN.md` §8.6 — `Sheet`s and `SettingsGroup`s, their
 * rows and the 36 px control family, under the band `SettingsView` draws). The page body: the Suggest card, the machine list beside the selected machine's
 * detail, and a footer. Every value on it is stored on the API host (its database) or in that host's environment, so a phone and a laptop that open this
 * board are editing the same list. The page is the scope (§8.6), so nothing per-device is on it.
 *
 * **What the page draws.** The machines in prefer order — home first until the person moves it — each as one list row that reads at a glance (its place in
 * the order, its health dot, its name, its account, its two usage meters) and, for the selected one, a detail: what it is (URLs, the machine name a claim's
 * `host` must equal, the models and efforts it may run as pills) and one fact for its token. Home's URL is `BM_AGENTS_URL` and its token `BM_AGENTS_TOKEN`:
 * the env var's NAME and, for the URL, its value are shown and neither is editable here; a remote's token var is `BM_AGENTS_TOKEN_<NAME>`. Above both: the
 * three suggestion strategies as a radio group and the threshold (`SuggestCard`).
 *
 * **Home's status line is this machine's dispatch report** (`DispatchStatus.tsx`) — the status that was the `Claude Agents` card before it was folded into
 * the Dashboards card (this page's predecessor), since that card reported the very dashboard this page lists as Home — and the setup steps open under
 * it while it is unhealthy. It is read by `useAgents`, not from the dashboards view, so it is drawn even while `GET /api/dashboards` has not answered or
 * has failed (the null-view card below). Home's dot reads the same status through `dispatchDotTone`, so a green dot can never sit over open setup steps.
 *
 * **Health and usage are a separate read, and never block the config.** `useMachines` asks `GET /api/dashboards/machines` — a health probe of every remote
 * plus each machine's usage, up to two outbound budgets on the server — on mount, on focus, every minute, and at once after every successful write here.
 * The list, the detail's facts and every control draw from `GET /api/dashboards` alone, at its speed; the dots stay quiet, the meters absent and the usage
 * area says `checking…` until that answer lands, so a slow or dead remote can never hold the page hostage. The answer is matched to the list by machine id
 * (`statusFor`) and its own order is ignored — the list is `machineIds(view)`, always — so a machine the view lacks is never drawn and one the answer lacks
 * reads as not answered yet. The browser still never talks to a dashboard: the server makes every one of those calls.
 *
 * **Each remote has a switch, and "off" is read from the view, never from the machines read.** Off, the server neither asks the machine anything nor offers
 * it, so one that is down stops costing every launch sheet a timeout; what is stored on it, its place in the order included, stays. `answerFor` is the one
 * place the two reads meet: it hands out no answer for a machine that is off, so an answer taken just before the switch cannot draw a health or a usage the
 * page no longer asks for. Home has no switch — `BM_AGENTS` is Home's, and it turns the whole feature off.
 *
 * **Selection is page state, never stored.** `wanted` is the id the person last picked (or moved, or saved through the sheet); `pickSelected` draws it while
 * it is listed and the first machine otherwise, so a reorder keeps the selection on the machine rather than on the position, a rename through Edit follows
 * the new name, an Add selects the new machine once the server's answer contains it, and a Remove falls back with nothing to do.
 *
 * **A token is never on this page, in any form.** The payload carries a boolean (`tokenSet`) and the var's name, and the fact says `✓ set` or `not set —
 * needed only if that dashboard does not trust this machine`: a dashboard that trusts its tailnet (or, for home, loopback) takes a call with no token at
 * all, so an unset one is the common, working case and is not drawn as a fault. There is no field to enter one, because a value typed into a browser would
 * have to be stored somewhere the server reads it from, and the env var is that place already; everything is drawn from named fields, never by spreading an
 * entry, so a field a future payload grows cannot reach the DOM by accident.
 *
 * **Home's models and efforts are drawn and editable, and narrow nothing.** They are what a remote launch would be limited to if home were one, kept so a
 * home entry reads like the others; home's own launch sheets behave exactly as before (the server drops an unknown model on home silently), so neither this
 * page nor the sheet puts a hint beside them that suggests otherwise.
 *
 * **Add and Edit open a sheet** (`DashboardSheet`, §8.7) — one at a time, over the page rather than in place in the detail, where a seven-field form read as
 * more of the page. What each field sends, the placeholders that show the server's defaults and the same-name hold are that file's header. Remove stays
 * inline: it is one question about one machine, asked through `Confirm` in place of the detail head's controls.
 *
 * **Every write answers the whole fresh view** (`lib/dashboards.ts`) and the page draws that, never an optimistic copy; a refusal (400 with the field's
 * sentence, 404 for a row another tab removed, 503 `database unavailable`) is shown in the server's own words under the control that sent it — `form` in the
 * sheet, `list` under the detail head, `suggest` in the Suggest card — and changes nothing locally. One write is in flight at a time — the guard is a ref
 * and `busy` is the rendering, both `useAction`'s (bug-19, #822), so a double click cannot send an add twice.
 *
 * **Only a 4xx is a refusal** (`writeFailure`, #1024, #1142). After a 5xx, a dropped connection or an answer that is no view, the write may have landed, so
 * the view is read again and `busy` holds until that read settles: the sentence then stands over what the server really has. When that read shows that the
 * machine being edited is gone under its old name, its sheet closes and the sentence moves under the detail head.
 *
 * **The threshold's commit-on-blur and its re-seed after a refusal** are the field's own (`ui/NumberField.tsx`); `SuggestCard.tsx`'s header says so.
 *
 * The view is read as the card read it — `useDashboards` on mount, again on a clock only while it has nothing to draw or a write is in doubt, deliberately no
 * focus trigger, plus each write's answer — so another tab's edit shows on the next reload.
 */

type Scope = 'form' | 'list' | 'suggest';
type Editing = { kind: 'home' } | { kind: 'new' } | { kind: 'edit'; name: string } | null;
type Remote = DashboardsView['dashboards'][number];

export function DashboardsPage() {
  const { view, error, install, reread } = useDashboards();
  const { status } = useAgents();
  const { machines, reload: reloadMachines } = useMachines();
  const mounted = useMountedRef();
  // `useAction`'s guard and `busy` (#822); the refusal goes to `notice` rather than its error slot, because each write names where its sentence shows.
  const { busy, run } = useAction();
  const [editing, setEditing] = useState<Editing>(null);
  const [asking, setAsking] = useState<string | null>(null);
  const [notice, setNotice] = useState<{ scope: Scope; message: string } | null>(null);
  // The machine the person last picked; `null` until they pick one, and `pickSelected` falls back to the first while it is not listed.
  const [wanted, setWanted] = useState<string | null>(null);

  if (view === null) {
    return (
      <div className="dash-page">
        <SettingsGroup title="Dashboards" pill="this machine">
          <SettingsRow
            name="Dispatch"
            hint={
              <>
                dispatch <AgentsStatusLines status={status} />
              </>
            }
          />
          <DispatchSetupSteps status={status} />
          <SettingsRow
            name={error === null ? 'Dashboards' : 'Unavailable'}
            hint={
              error === null ? 'checking…' : `Could not read the dashboards — ${error}. This page will fill in once the API answers GET /api/dashboards again.`
            }
          />
        </SettingsGroup>
      </div>
    );
  }

  const locked = busy;

  /**
   * One write at a time. `landed` runs when the server stored it and the page is still mounted; the sentence for a failure goes where `scope` says.
   * The second read after a doubtful write is part of the action, so `busy` covers it and the sentence comes with the fresh view.
   * A write while one is out sends nothing, leaves the notice on screen as it is and answers `false`; one that started answers `true`.
   */
  function write(scope: Scope, send: () => Promise<DashboardsView>, on: { landed?: () => void } = {}): boolean {
    return run(
      async () => {
        setNotice(null);
        try {
          return await send();
        } catch (e) {
          if (mounted.current && !writeFailure(e).refused) {
            void reloadMachines();
            await reread();
          }
          throw e;
        }
      },
      {
        onSuccess: (fresh) => {
          if (mounted.current) {
            install(fresh);
            on.landed?.();
          }
          // A write can add, rename or remove a machine, so health and usage are asked again now rather than at the next minute.
          void reloadMachines();
        },
        onError: (e) => {
          if (mounted.current) setNotice({ scope, message: writeFailure(e).message });
          return true;
        }
      }
    );
  }

  const remotes = new Map(view.dashboards.map((d) => [d.name, d]));
  // The machine being edited is no longer listed under that name. Cleared, not only hidden, so its sheet cannot come back over a later view that has the name.
  if (editing?.kind === 'edit' && !remotes.has(editing.name)) setEditing(null);
  const ids = machineIds(view);
  const selected = pickSelected(ids, wanted);
  const isOff = (id: string): boolean => remotes.get(id)?.enabled === false;
  const answerFor = (id: string) => (isOff(id) ? null : statusFor(machines, id));

  // One row per id, every value picked by name. Home's health is `useAgents`' status — the one its status line reads; a remote's is the machines read's.
  const rows: ListMachine[] = ids.map((id, at) => {
    const remote = id === HOME_MACHINE ? null : (remotes.get(id) as Remote);
    const health = remote === null ? status : answerFor(id);
    return {
      id,
      label: remote === null ? view.home.label : remote.name,
      order: at + 1,
      // A second entry of this machine wears Home's `this machine` pill: the list says where a machine is, and it is here.
      home: remote === null || remote.local,
      account: remote === null ? view.home.account : (remote.account ?? null),
      off: isOff(id),
      tone: dispatchDotTone(health) ?? undefined,
      usage: answerFor(id)?.usage ?? null
    };
  });

  const move = (id: string, by: -1 | 1): void => {
    const at = ids.indexOf(id);
    const next = [...ids];
    [next[at], next[at + by]] = [next[at + by], next[at]];
    // By id, so the selection follows the machine to its new place — `wanted` may still be `null` from load.
    setWanted(id);
    write('list', () => saveSuggestion({ order: next }));
  };

  const remove = (name: string): void => {
    const started = write('list', () => deleteEntry(name), { landed: () => setEditing((cur) => (cur?.kind === 'edit' && cur.name === name ? null : cur)) });
    // A Remove the guard dropped was not sent, so its question stays (#1043).
    if (started) setAsking(null);
  };

  const choose = (id: string): void => {
    setWanted(id);
    setAsking(null);
    // A failed move, remove or edit is about the machine it was sent for; it does not follow the selection to another one.
    setNotice((n) => (n?.scope === 'suggest' ? n : null));
  };

  // `inForm` draws the sentence as a bare line under the sheet's buttons, where a padded row would sit oddly in a footer.
  const noticeFor = (scope: Scope, inForm = false): ReactNode =>
    notice?.scope === scope &&
    (inForm ? (
      <span className="set-error" role="alert">
        {notice.message}
      </span>
    ) : (
      <SettingsErrorRow>{notice.message}</SettingsErrorRow>
    ));

  const controlsFor = (id: string, label: string): ReactNode => {
    const at = ids.indexOf(id);
    if (asking === id) {
      return (
        <Confirm
          label={`Remove ${label}`}
          acceptLabel="Remove"
          dismissLabel="Keep"
          testId={`dashboard-delete-${id}`}
          held={busy ? REQUEST_IN_FLIGHT : null}
          onAccept={() => remove(id)}
          onDismiss={() => setAsking(null)}
        >
          Remove {label}? Launches can no longer go there; its token stays in .env.
        </Confirm>
      );
    }
    return (
      <>
        {id !== HOME_MACHINE && (
          // Keyed by machine: one element reused across them would slide its thumb on a mere selection, as if it had been pressed.
          <Switch
            key={id}
            label={`Use ${label}`}
            checked={!isOff(id)}
            disabled={locked}
            onChange={(on) => write('list', () => setEntryEnabled(id, on))}
          />
        )}
        <Chip size={28} variant="flat" aria-label={`Move ${label} up`} disabled={locked || at === 0} onClick={() => move(id, -1)}>
          ↑
        </Chip>
        <Chip size={28} variant="flat" aria-label={`Move ${label} down`} disabled={locked || at === ids.length - 1} onClick={() => move(id, 1)}>
          ↓
        </Chip>
        <Chip
          size={28}
          aria-label={`Edit ${label}`}
          onClick={() => {
            setNotice(null);
            setEditing(id === HOME_MACHINE ? { kind: 'home' } : { kind: 'edit', name: id });
          }}
        >
          Edit
        </Chip>
        {id !== HOME_MACHINE && (
          <Chip size={28} variant="danger" aria-label={`Remove ${label}`} disabled={locked} onClick={() => setAsking(id)}>
            Remove
          </Chip>
        )}
      </>
    );
  };

  const closeForm = (): void => {
    setEditing(null);
    setNotice(null);
  };

  const full = view.dashboards.length >= DASHBOARD_MAX_REMOTES; // the server's cap, read from shared (#778) only to disable `Add dashboard`; the server still enforces it
  const current = rows.find((r) => r.id === selected) as ListMachine;
  const currentRemote = selected === HOME_MACHINE ? null : (remotes.get(selected) as Remote);

  return (
    <div className="dash-page">

      <SuggestCard
        strategy={view.strategy}
        threshold={view.threshold}
        locked={locked}
        onStrategy={(s) => write('suggest', () => saveSuggestion({ strategy: s }))}
        onThreshold={(v) => write('suggest', () => saveSuggestion({ threshold: v }))}
        notice={noticeFor('suggest')}
      />

      <div className="dash-page-cols">
        <DashboardsList
          machines={rows}
          selected={selected}
          onSelect={choose}
          add={
            <Chip
              size={28}
              icon="+"
              disabled={full}
              title={full ? `at most ${DASHBOARD_MAX_REMOTES} dashboards` : undefined}
              onClick={() => {
                setNotice(null);
                setEditing({ kind: 'new' });
              }}
            >
              Add dashboard
            </Chip>
          }
        />
        <DashboardDetail
          machine={current}
          home={view.home}
          remote={currentRemote}
          agents={status}
          status={answerFor(selected)}
          controls={controlsFor(selected, current.label)}
          // A `form` sentence whose sheet has closed would otherwise be lost (the header's rule on a 5xx).
          notice={noticeFor('list') || (editing === null && noticeFor('form'))}
        />
      </div>

      <div className="dash-page-foot">
        <span className="set-hint">
          Stored in the API host's database
        </span>
        <span className="set-hint">
          Listed in prefer order — move a machine with ↑ ↓. Tokens are never entered here: each is an environment variable, set in .env.
        </span>
      </div>

      {editing?.kind === 'home' && (
        <DashboardSheet
          kind="home"
          view={view}
          busy={busy}
          onClose={closeForm}
          onSave={(patch) => write('form', () => saveHome(patch), { landed: closeForm })}
          error={noticeFor('form', true)}
        />
      )}
      {(editing?.kind === 'new' || (editing?.kind === 'edit' && remotes.has(editing.name))) && (
        <DashboardSheet
          kind="remote"
          initial={editing.kind === 'edit' ? (remotes.get(editing.name) as Remote) : null}
          homeUrl={view.home.url}
          taken={view.dashboards.map((d) => d.name).filter((n) => editing.kind !== 'edit' || n !== editing.name)}
          busy={busy}
          onClose={closeForm}
          onSave={(entry) =>
            write('form', () => saveEntry(entry, editing.kind === 'edit' ? editing.name : undefined), {
              landed: () => {
                closeForm();
                // An Add or a rename: the fresh view the write answered already lists this name, so the selection lands on it.
                setWanted(entry.name);
              }
            })
          }
          error={noticeFor('form', true)}
        />
      )}
    </div>
  );
}
