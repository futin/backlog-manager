import { useId, useState } from 'react';
import type { ReactNode } from 'react';

import { EFFORTS, MODELS, defaultBoardUrl } from '../../../../shared/agent';
import { isThisMachine } from '../../../../shared/local-dashboard';
import {
  DASHBOARD_ACCOUNT_MAX,
  DASHBOARD_HOST_MAX,
  DASHBOARD_LABEL_MAX,
  DASHBOARD_NAME_MAX,
  dashboardAccountProblem,
  dashboardHostProblem,
  dashboardLabelProblem,
  dashboardNameProblem,
  dashboardUrlProblem,
  type DashboardEntryInput,
  type DashboardHomePatch,
  type DashboardsView
} from '../../../../shared/types';
import { useFetched } from '../../hooks/useFetched';
import { fetchHomeAccounts } from '../../lib/dashboards';
import { DEFAULT_ACCOUNT, homeAccountOptions, NO_ACCOUNT_LIST } from '../../lib/home-accounts';
import { Chip } from '../ui/Chip';
import { FormSheet } from '../ui/FormSheet';
import { Select } from '../ui/Select';

/**
 * DashboardSheet — the Dashboards page's add and edit forms (`.claude/DESIGN.md` §8.7 "Sheet", `FormSheet`'s fifth composer; the fields are §8.6's 36 px
 * family). One sheet, three shapes: `Add dashboard`, a remote's `Edit`, and Home's `Edit`. They used to open in place, under the row they edited, and a form
 * of seven fields inside a list of machines read as part of the list — it was hard to see where the form ended, which fields were the entry's and which were
 * the next row's lines. A sheet puts the whole entry in one place with the list out of the way behind the scrim, and its Save and Cancel pinned in a footer
 * that never scrolls off.
 *
 * The sheet owns the fields' state and nothing else: every write still goes through `DashboardsPage`'s one-at-a-time `write`, which answers the fresh view,
 * and the page closes the sheet only when the server stored it. A refusal stays open with what was typed, and the server's sentence (`error`, drawn by the
 * page) sits under the footer's buttons. Escape and the scrim are the shell's (`useDialogEscape`, one of the stack's ten dialogs), and `busy` holds them, ✕ and
 * Cancel while the write is out: a sheet closed over a save that is then refused loses the whole form with nothing said (#880).
 *
 * Only Name and Dashboard URL are required: a blank Board URL or Machine name is sent as absent and the server stores its default (`validateEntry`), which the
 * field shows as its placeholder — `defaultBoardUrl` of the URL typed so far, and the name — so what the form promises is what the file gets. Models and
 * efforts are checkboxes; every box ticked is sent as NO list (home: `null`, which clears it), because absent means "the whole list" on the server and a stored
 * full list would silently stop following `MODELS` the day it grows. None ticked disables Save with the reason — the server would refuse an empty list, and a
 * button that can only fail is the silent no-op this page avoids. A new entry whose name already exists is held here too: the server treats a same-name POST
 * as an UPDATE (that is how Save on an edit works), so without the hold `Add dashboard` would overwrite a row in silence.
 * A name, URL or machine name the server would refuse holds Save as well (#824, #884), with the server's sentence in the footer: `dashboardNameProblem`,
 * `dashboardUrlProblem` and `dashboardHostProblem` are the functions `validateEntry` itself calls, asked in its order. All judge the trimmed value, the one
 * sent, and none is asked about a blank field: a blank Name or Dashboard URL is `needs a Name and a Dashboard URL`, a blank Board URL means the default one,
 * and a blank Machine name means "use the name".
 *
 * **Home's models and efforts are editable, and narrow nothing.** They are what a remote launch would be limited to if home were one, kept so a home entry
 * reads like the others; home's own launch sheets behave exactly as before, so this sheet puts no hint beside them that suggests otherwise.
 *
 * **Home's Account is a pick when there is something to pick from.** With two or more Claude accounts on Home's dashboard, or one already picked, it is a
 * select of them and Save sends the id only when it changed (or to retire a name typed before there was a pick), so a label edit saves while the dashboard is down and never moves the pick. Otherwise it is the
 * free text it always was, and a remote's always is: this board cannot choose the account of another machine's sessions. The list is read when the sheet
 * opens and never by the page, and a failed read is "no list", not an error: everything else in the sheet still saves.
 *
 * **An entry on this machine picks its account the same way.** While the Dashboard URL typed is Home's own (`isThisMachine`, the server's own test), the
 * entry is this machine with another Claude account: Account is Home's select, read from Home's list, and Save sends `accountId` only when the pick
 * changed — as Home's does, so a rename saves while the dashboard is down — and never the free text, which the server refuses on such an entry. Where
 * Home's sheet would draw its text field (no list to pick from, nothing picked) there is no Account field at all. Board URL and Machine name are hidden and
 * sent blank: nothing reads them on this machine, whose board and claims are Home's. Typing another machine's URL brings them back, blank.
 */

type Remote = DashboardsView['dashboards'][number];

type Common = { busy: boolean; error: ReactNode; onClose: () => void };

/** An empty list from a stub or an older server means "no narrowing" — the whole list, ticked. */
export function ticked(list: string[], all: readonly string[]): string[] {
  return list.length === 0 ? [...all] : list;
}

/**
 * The length rules the server's `/home` and `/entries` validators apply (#778), by the functions they call (#935), so Save is held before the 400 rather than after it.
 * The inputs' `maxLength` stops typing at the limit; this covers a value that is already longer — a paste (browsers differ on truncating one) or a stored value
 * seeded from a time the limit was higher. Trimmed, because the sheet sends the trimmed value and the server measures what it is sent. A blank label is not
 * asked about: it is sent as `null`, which goes back to the default. `label` is `null` on a remote's sheet, which has none.
 */
function lengthWhy(label: string | null, account: string): string | null {
  const shown = label === null ? '' : label.trim();
  return (shown === '' ? null : dashboardLabelProblem(shown)) ?? dashboardAccountProblem(account.trim());
}

export function DashboardSheet(
  props: Common &
    (
      | { kind: 'home'; view: DashboardsView; onSave: (patch: DashboardHomePatch) => void }
      | {
          kind: 'remote';
          /** `null` for `Add dashboard`. */
          initial: Remote | null;
          /** Home's dashboard URL: a Dashboard URL that is this machine's turns the sheet into the local entry's. */
          homeUrl: string;
          /** The OTHER entries' names — the ones this form's name may not repeat. */
          taken: string[];
          onSave: (entry: DashboardEntryInput) => void;
        }
    )
) {
  return props.kind === 'home' ? <HomeSheet {...props} /> : <RemoteSheet {...props} />;
}

function HomeSheet({ view, busy, error, onClose, onSave }: Common & { view: DashboardsView; onSave: (patch: DashboardHomePatch) => void }) {
  const [label, setLabel] = useState(view.home.label);
  const [account, setAccount] = useState(view.home.account ?? '');
  const [models, setModels] = useState(ticked(view.home.models, MODELS));
  const [efforts, setEfforts] = useState(ticked(view.home.efforts, EFFORTS));
  const storedId = view.home.accountId ?? DEFAULT_ACCOUNT;
  const [accountId, setAccountId] = useState(storedId);
  const read = useFetched(fetchHomeAccounts, []);
  const loading = read.status === 'pending';
  const options = homeAccountOptions(
    read.value ?? NO_ACCOUNT_LIST,
    view.home.accountId === null ? null : { id: view.home.accountId, name: view.home.account }
  );
  const asText = !loading && options === null;
  // A name typed before there was a pick, now behind a select that reads `Dashboard default`: no launch runs on it and no field is left to clear it in, so Save
  // retires it (`accountId: null` clears both). Not while the list loads — the text field may be what comes back.
  const staleName = !loading && !asText && view.home.accountId === null && view.home.account !== null;
  const why = lengthWhy(label, asText ? account : '') ?? (models.length === 0 ? 'tick at least one model' : efforts.length === 0 ? 'tick at least one effort' : null);

  return (
    <FormSheet
      label={`Edit ${view.home.label}`}
      title={
        <>
          <span className="sheet-kicker">edit home</span>
          <span className="sheet-title">{view.home.label}</span>
        </>
      }
      busy={busy}
      onClose={onClose}
      footer={
        <Footer
          canSave={why === null}
          busy={busy}
          note={why ?? 'this machine — its URL and token come from .env'}
          error={error}
          onCancel={onClose}
          onSave={() =>
            // At most one of `account` (the text field) and `accountId` (the select) is sent, and neither while nothing about the account changed.
            onSave({
              label: label.trim() === '' ? null : label.trim(),
              ...(asText ? { account: account.trim() === '' ? null : account.trim() } : {}),
              ...(accountId === storedId && !staleName ? {} : { accountId: accountId === DEFAULT_ACCOUNT ? null : accountId }),
              models: models.length === MODELS.length ? null : models,
              efforts: efforts.length === EFFORTS.length ? null : efforts
            })
          }
        />
      }
    >
      <Field
        label="Label"
        hint="What a card and a launch sheet call this machine. Empty goes back to Home."
        value={label}
        onChange={setLabel}
        maxLength={DASHBOARD_LABEL_MAX}
        disabled={busy}
      />
      {asText ? (
        <Field
          label="Account"
          hint="Optional — the plan or login this machine runs on, shown beside the label."
          value={account}
          onChange={setAccount}
          maxLength={DASHBOARD_ACCOUNT_MAX}
          disabled={busy}
        />
      ) : (
        <AccountSelect
          options={loading ? null : options}
          value={accountId}
          onChange={setAccountId}
          disabled={busy}
          hint="New sessions this board starts on Home run on this account."
        />
      )}
      <Checks legend="Models" all={MODELS} value={models} onChange={setModels} disabled={busy} />
      <Checks legend="Efforts" all={EFFORTS} value={efforts} onChange={setEfforts} disabled={busy} />
    </FormSheet>
  );
}

function RemoteSheet({
  initial,
  homeUrl,
  taken,
  busy,
  error,
  onClose,
  onSave
}: Common & { initial: Remote | null; homeUrl: string; taken: string[]; onSave: (entry: DashboardEntryInput) => void }) {
  // A stored local entry's Board URL, Machine name and account text are defaults or leftovers nothing reads, so they start blank: typing another machine's
  // URL then brings the usual fields back empty rather than filled with this machine's values.
  const wasLocal = initial?.local === true;
  const [name, setName] = useState(initial?.name ?? '');
  const [url, setUrl] = useState(initial?.url ?? '');
  const [bmUrl, setBmUrl] = useState(wasLocal ? '' : (initial?.bmUrl ?? ''));
  const [host, setHost] = useState(wasLocal ? '' : (initial?.host ?? ''));
  const [account, setAccount] = useState(wasLocal ? '' : (initial?.account ?? ''));

  const local = isThisMachine(url.trim(), homeUrl);
  const stored = wasLocal && initial.accountId !== null ? { id: initial.accountId, name: initial.account ?? null } : null;
  const storedId = stored?.id ?? DEFAULT_ACCOUNT;
  const [accountId, setAccountId] = useState(storedId);
  // Read only while the URL is this machine's: a remote's sheet never asks Home for its accounts.
  const read = useFetched(local ? fetchHomeAccounts : null, [local]);
  const loading = local && read.status !== 'ok' && read.status !== 'failed';
  const options = local ? homeAccountOptions(read.value ?? NO_ACCOUNT_LIST, stored) : null;
  const picks = local && (loading || options !== null);
  const [models, setModels] = useState(ticked(initial?.models ?? [], MODELS));
  const [efforts, setEfforts] = useState(ticked(initial?.efforts ?? [], EFFORTS));

  const trimmed = name.trim();
  // A NEW entry that repeats an existing name would be an UPDATE of it on the server (the same-name POST is how Save on an edit works), so it is held here;
  // a case-only clash with another entry the server refuses itself, with its own sentence, and that sentence is shown.
  const clash = initial === null && taken.some((n) => n === trimmed);
  const machine = host.trim();
  const dashboard = url.trim();
  const board = bmUrl.trim();
  const why = clash
    ? `a dashboard named "${trimmed}" already exists`
    : ((trimmed === '' ? null : dashboardNameProblem(trimmed)) ??
      (dashboard === '' ? null : dashboardUrlProblem('url', dashboard)) ??
      (local || board === '' ? null : dashboardUrlProblem('bmUrl', board)) ??
      (local || machine === '' ? null : dashboardHostProblem(machine)) ??
      lengthWhy(null, local ? '' : account) ??
      (models.length === 0 ? 'tick at least one model' : efforts.length === 0 ? 'tick at least one effort' : null));
  const complete = trimmed !== '' && dashboard !== '';

  return (
    <FormSheet
      label={initial === null ? 'Add dashboard' : `Edit dashboard ${initial.name}`}
      title={
        <>
          <span className="sheet-kicker">{initial === null ? 'add dashboard' : 'edit dashboard'}</span>
          <span className="sheet-title">{initial === null ? 'New dashboard' : initial.name}</span>
        </>
      }
      busy={busy}
      onClose={onClose}
      footer={
        <Footer
          canSave={complete && why === null}
          busy={busy}
          note={why ?? (complete ? null : 'needs a Name and a Dashboard URL')}
          error={error}
          onCancel={onClose}
          onSave={() => {
            // A blank Board URL or Machine name is left out, and the server stores the default the placeholder shows.
            const entry: DashboardEntryInput = { name: trimmed, url: url.trim() };
            if (local && initial !== null && !wasLocal) {
              // A row that opened as a remote may still store a pick the view never shows (the reader ignores it rather than dropping it), and an absent key
              // would keep it. Moved to Home's address, the save says what the sheet shows: the pick made here, else the dashboard's default.
              entry.accountId = picks && !loading && accountId !== DEFAULT_ACCOUNT ? accountId : null;
            } else if (local) {
              // Only a changed pick, and never while the list loads: an unchanged one is kept by the server without asking Home's dashboard.
              if (picks && !loading && accountId !== storedId) entry.accountId = accountId === DEFAULT_ACCOUNT ? null : accountId;
            } else {
              if (bmUrl.trim() !== '') entry.bmUrl = bmUrl.trim();
              if (machine !== '') entry.host = machine;
              if (account.trim() !== '') entry.account = account.trim();
            }
            // Every box ticked is NO list: absent means the whole list, and follows `MODELS` when it grows.
            if (models.length !== MODELS.length) entry.models = models;
            if (efforts.length !== EFFORTS.length) entry.efforts = efforts;
            onSave(entry);
          }}
        />
      }
    >
      <Field
        label="Name"
        hint={
          <>
            Letters, digits and underscores, starting with a letter.{' '}
            {local ? (
              "This machine: uses Home's token."
            ) : (
              <>
                Its token is <code>BM_AGENTS_TOKEN_{trimmed === '' ? '<NAME>' : trimmed.toUpperCase()}</code>.
              </>
            )}
          </>
        }
        value={name}
        onChange={setName}
        placeholder="Pro"
        maxLength={DASHBOARD_NAME_MAX}
        disabled={busy}
      />
      <Field
        label="Dashboard URL"
        hint="The claude-agents-dashboard on that machine."
        value={url}
        onChange={setUrl}
        placeholder="http://pro.tailnet.ts.net:4173"
        disabled={busy}
      />
      {!local && (
        <>
          <Field
            label="Board URL"
            hint="Optional — the backlog-manager on that machine. Blank is the dashboard's host on the board's default port."
            value={bmUrl}
            onChange={setBmUrl}
            placeholder={defaultBoardUrl(url.trim()) ?? 'http://pro.tailnet.ts.net:5177'}
            disabled={busy}
          />
          <Field
            label="Machine name"
            hint={
              <>
                Optional — blank is the name. Must equal <code>BM_MACHINE_NAME</code> in that machine's shell environment — it is how a claim says where it
                runs.
              </>
            }
            value={host}
            onChange={setHost}
            placeholder={trimmed === '' ? 'Pro' : trimmed}
            maxLength={DASHBOARD_HOST_MAX}
            disabled={busy}
          />
          <Field
            label="Account"
            hint="Optional — the plan or login that machine runs on, shown beside its name."
            value={account}
            onChange={setAccount}
            maxLength={DASHBOARD_ACCOUNT_MAX}
            disabled={busy}
          />
        </>
      )}
      {picks && (
        <AccountSelect
          options={loading ? null : options}
          value={accountId}
          onChange={setAccountId}
          disabled={busy}
          hint="New sessions started on this entry run on this account."
        />
      )}
      <Checks legend="Models" all={MODELS} value={models} onChange={setModels} disabled={busy} />
      <Checks legend="Efforts" all={EFFORTS} value={efforts} onChange={setEfforts} disabled={busy} />
    </FormSheet>
  );
}

/** A labelled text field and, under it, the sentence that says what to put in it. */
function Field({
  label,
  hint,
  value,
  onChange,
  placeholder,
  maxLength,
  disabled
}: {
  label: string;
  hint?: ReactNode;
  value: string;
  onChange: (v: string) => void;
  placeholder?: string;
  /** Stops typing past a server limit (#778); the sheet's `why` gate still covers a value already longer. */
  maxLength?: number;
  disabled: boolean;
}) {
  const id = useId();
  return (
    <div className="dash-field">
      <label className="set-name" htmlFor={id}>
        {label}
      </label>
      <input
        id={id}
        className="set-text dash-text"
        type="text"
        value={value}
        placeholder={placeholder}
        maxLength={maxLength}
        disabled={disabled}
        aria-describedby={hint ? `${id}-hint` : undefined}
        onChange={(e) => onChange(e.target.value)}
      />
      {hint && (
        <span className="set-hint" id={`${id}-hint`}>
          {hint}
        </span>
      )}
    </div>
  );
}

/**
 * Home's account as a pick — Home's own or a local entry's: `Field`'s caption and hint around a `Select`. `options` is `null` while the list is on its way.
 */
function AccountSelect({
  options,
  value,
  onChange,
  disabled,
  hint
}: {
  options: { value: string; label: string; disabled?: boolean }[] | null;
  value: string;
  onChange: (v: string) => void;
  disabled: boolean;
  hint: string;
}) {
  const id = useId();
  return (
    <div className="dash-field dash-pick">
      <label className="set-name" htmlFor={id}>
        Account
      </label>
      <Select
        id={id}
        describedBy={`${id}-hint`}
        value={options === null ? '' : value}
        options={options ?? [{ value: '', label: 'Loading accounts…' }]}
        onChange={onChange}
        disabled={disabled || options === null}
      />
      <span className="set-hint" id={`${id}-hint`}>
        {hint}
      </span>
    </div>
  );
}

/** A group of checkboxes over one fixed list (`MODELS` / `EFFORTS`). */
function Checks({
  legend,
  all,
  value,
  onChange,
  disabled
}: {
  legend: string;
  all: readonly string[];
  value: string[];
  onChange: (v: string[]) => void;
  disabled: boolean;
}) {
  return (
    <fieldset className="dash-checks" disabled={disabled}>
      <legend className="set-name">{legend}</legend>
      {all.map((item) => (
        <label key={item} className="dash-check">
          <input
            type="checkbox"
            checked={value.includes(item)}
            onChange={(e) => onChange(all.filter((x) => (x === item ? e.target.checked : value.includes(x))))}
          />
          {item}
        </label>
      ))}
    </fieldset>
  );
}

/**
 * The pinned footer: a note on the left — why Save is off when it is, otherwise what this sheet is about — then Cancel and Save, and the server's refusal
 * under them (`error`, drawn by the group). Save reads `saving…` while the write is out.
 */
function Footer({
  canSave,
  busy,
  note,
  onSave,
  onCancel,
  error
}: {
  canSave: boolean;
  busy: boolean;
  note: string | null;
  onSave: () => void;
  onCancel: () => void;
  error: ReactNode;
}) {
  return (
    <div className="dash-sheet-foot">
      <div className="dash-actions">
        <span className="dash-sheet-note">{note}</span>
        <Chip size={28} variant="flat" disabled={busy} onClick={onCancel}>
          Cancel
        </Chip>
        <Chip size={28} variant="ink" disabled={!canSave || busy} onClick={onSave}>
          {busy ? 'saving…' : 'Save'}
        </Chip>
      </div>
      {error}
    </div>
  );
}
