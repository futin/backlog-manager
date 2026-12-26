import { useEffect, useState } from 'react';

import {
  EXECUTE_FINISH_OPTIONS,
  LAUNCH_SURFACE_OPTIONS,
  dispatchAgent,
  fetchAgentPlan,
  fetchBranches,
  modelEffortFlags,
  reviewOverride,
  sessionUrl
} from '../../lib/agents';
import { useAction } from '../../hooks/useAction';
import { useFetched } from '../../hooks/useFetched';
import { useReviewPick } from '../../hooks/useReviewSetting';
import { useRunOn } from '../../hooks/useRunOn';
import { useSettings } from '../../hooks/useSettings';
import { prRequiredText } from '../../lib/dashboards';
import { staleTakeover } from '../../lib/tracker';
import { Chip } from '../ui/Chip';
import { FormSheet } from '../ui/FormSheet';
import { ReviewerFields } from '../ui/ReviewerFields';
import { RunOn } from '../ui/RunOn';
import { Segmented } from '../ui/Segmented';
import { Select } from '../ui/Select';
import { Switch } from '../ui/Switch';
import { clampMode, finishClause, modesUpTo } from '../../../../shared/agent';
import type { BacklogItem, ExecuteFinish, ItemDispatchResult, LaunchSurface, PermissionMode } from '../../../../shared/types';

/**
 * LaunchSheet — the one extra tap between a card and a running Claude.
 *
 * It exists because dispatch is not a read: an `execute` launch edits code in
 * another repo with no human at a terminal. The sheet is where the prompt can
 * be read before it is sent, where the permission mode is chosen inside the
 * ceiling the host allows, and where "the dashboard cannot see this project"
 * surfaces before anything spawns rather than as a failed launch.
 *
 * The plan is re-fetched on open rather than passed down from the board's
 * status: the board's read may be minutes old, and the item may have been
 * groomed or archived in a terminal since.
 *
 * An `execute` launch also picks how the session finishes — In place or PR, and under PR the base branch — and a read-only line under the prompt shows the
 * closing clause those picks append. The plan's prompt carries no such clause: the server appends it at dispatch from the `finish`/`base` this sheet sends,
 * through the same `finishClause` this file previews with, so what is shown is what is sent. Its selects are the 36 px family, `.claude/DESIGN.md` §8.2/§8.6,
 * like every other select on this sheet.
 *
 * A `groom` on the home machine picks its finish the same way, seeded from its own Settings default; a groom sent to another machine has no finish at all
 * (the server 400s one) and draws only the clause line, which then reads the commit rule the server appends. Under PR, for either action, two Switches —
 * auto-merge, and fix-if-it-fails beneath it — ride as booleans beside `finish`/`base` and change the clause line as they flip; an execute under PR draws a
 * third, "auto-merge if low-risk", beneath them, the alternative to auto-merge. They are the §8.2/§8.6 Switch row the remote-control toggle already uses.
 *
 * An execute or a groom on the home machine may open in the Claude desktop app instead of the dashboard's headless `claude`: an "Open in" Dashboard |
 * Desktop control, the §8.2/§8.6 pill `Segmented`, drawn only when the plan carries `launchSurface` — home's dashboard said `desktopAvailable` — and
 * preselected from it, the dashboard's own Shared default. It is hidden, and no `surface` sent, once a remote machine is picked: that dashboard's answer
 * describes only its own Mac, and one from before desktop launches would start a headless session while this sheet said Desktop. The app takes none of
 * permission mode, model, effort or remote control, so under Desktop those controls are disabled, not hidden, beside a line that says so. A desktop launch
 * comes back with no session id — the app mints its own — so the sheet says where it went instead of linking to a session.
 */
export function LaunchSheet({ item, onClose }: { item: BacklogItem; onClose: () => void }) {
  const { settings } = useSettings();
  // Takes no signal: the plan is a POST, and `sendJson` would use the signal in place of its own deadline.
  const fetchedPlan = useFetched(() => fetchAgentPlan(item.path), [item.path]);
  const plan = fetchedPlan.value;
  const planError =
    fetchedPlan.status === 'failed' ? (fetchedPlan.error instanceof Error ? fetchedPlan.error.message : String(fetchedPlan.error)) : null;
  const [prompt, setPrompt] = useState('');
  const [pickedMode, setMode] = useState<PermissionMode>('plan');
  // '' is the "default" option: no flag, so the CLI's own default stands.
  //
  // Seeded from Settings, and from nowhere else. The sheet still does not
  // remember your LAST pick — a sticky 'max' from last week quietly spending on
  // a trivial groom is the failure mode a per-launch control exists to prevent,
  // and that remains rejected. A default you set once, in a row you can go and
  // read, is the opposite arrangement: it is visible, it is stable, and nothing
  // moves it behind your back. `clampSettings` has already dropped anything
  // outside MODELS/EFFORTS, so this can only ever seed a value the selects
  // below actually offer.
  //
  // Both live in `useRunOn` now: picking a remote machine narrows them to its lists and writes the narrowed value back, which is state the hook owns. They are
  // still seeded from Settings and from nowhere else.
  //
  // `allowedModes` is the ladder up to Home's ceiling, so its last entry IS that ceiling; `null` before the plan lands, when nothing below is drawn. The mode
  // shown and sent is the pick clamped to the PICKED machine's ceiling (#884), derived rather than written back, so Home gets the pick back whole.
  const runOn = useRunOn(item.projectPath, plan?.allowedModes.at(-1) ?? null);
  const mode = clampMode(pickedMode, runOn.ceiling);
  const { model, setModel, effort, setEffort } = runOn;
  const [remoteControl, setRemoteControl] = useState(true);
  // The finish pick, seeded from Settings and from nowhere else, for the same reason as model/effort above — once per fetched plan, from the default for
  // that plan's action: execute's and groom's are two Settings rows, so a person who wants every execute to open a PR does not get a PR on every groom too.
  // `clampSettings` has already dropped anything outside EXECUTE_FINISHES, so the select can only be seeded with a value it offers. Seeded during render,
  // keyed on the plan object, rather than in the prompt/mode effect below: the action is unknown until the plan arrives, and an effect would commit one
  // frame of the execute default on a groom — its PR rows and toggles drawn, then taken away. The `useState` value only stands while no plan is rendered,
  // and no Finish row is drawn then.
  const [pickedFinish, setFinish] = useState<ExecuteFinish>(settings.executeDefaultFinish);
  const [finishSeededFor, setFinishSeededFor] = useState<typeof plan>(null);
  // The surface pick seeds alongside, from the plan's `launchSurface` — the dashboard's own default, never this board's Settings and never the last launch —
  // and for the same reason in render: an effect would paint one frame of Dashboard on a sheet whose default is Desktop.
  const [pickedSurface, setSurface] = useState<LaunchSurface>('dashboard');
  if (plan !== null && plan !== finishSeededFor) {
    setFinishSeededFor(plan);
    setFinish(plan.action === 'groom' ? settings.groomDefaultFinish : settings.executeDefaultFinish);
    setSurface(plan.launchSurface ?? 'dashboard');
  }
  // Never stored, never seeded from a previous launch: a base is a fact about one repository's branches, so every open starts on `'main'`.
  const [base, setBase] = useState<string>('main');
  const { busy, error, run } = useAction();
  // The answer names no machine, so where the session went is recorded beside it, as it stood when the launch was SENT: the cards stay clickable while the
  // request is out and the offers can be re-read after it, and neither may move the link of a session that already runs. `label` is `null` on home.
  const [launched, setLaunched] = useState<(ItemDispatchResult & { linkBase: string | null; label: string | null }) | null>(null);

  // `prompt` and `mode` are editable, so they are state seeded from the plan rather than read off it: once per fetched plan, keyed on the plan object
  // itself, so a re-render of the parent never overwrites what was typed. The stale-answer guard is `useFetched`'s.
  useEffect(() => {
    if (plan === null) return;
    setPrompt(plan.prompt);
    setMode(plan.defaultMode);
  }, [plan]);

  const isExecute = plan?.action === 'execute';
  const isGroom = plan?.action === 'groom';
  // Whether this launch takes a finish at all: every execute, and a groom only on the home machine — the server refuses a finish on a groom sent elsewhere.
  // A groom waits for the offers to answer, because until they do `runOn` reads home, and a suggested remote landing a moment later would take away a Finish
  // row (and a branch read) the person had just been shown.
  const hasFinish = isExecute || (isGroom && !runOn.remote && !runOn.loading);
  // A remote machine takes PR only for an execute, so Finish is DERIVED from the pick rather than overwritten by it: the person's own choice stays in
  // `pickedFinish` and comes back untouched when they switch to home (Review Focus 5). Derived in render, the way the Orchestrate sheet derives its merge mode.
  // A groom ignores the lock: it never reaches a remote machine with a finish, so the lock has nothing to say about it.
  const finish: ExecuteFinish = isExecute && runOn.lock.prOnly ? 'pr' : pickedFinish;
  const isPr = hasFinish && finish === 'pr';
  // Whether the Dashboard | Desktop control is drawn — and so whether `surface` is sent at all. Home only, and only once the offers have answered, the way a
  // groom's Finish row waits: a suggested remote landing a moment later would otherwise take away a control the person had already picked from.
  const offersDesktop = plan?.launchSurface !== undefined && !runOn.remote && !runOn.loading;
  const desktop = offersDesktop && pickedSurface === 'desktop';

  // Auto-merge and fix exist only under a PR finish. Each time the derived finish BECOMES PR — the open with a PR default, a pick, a switch to a remote
  // execute — both re-seed from Settings, and leaving PR clears both, so a toggle flipped under one PR visit never rides into the next. Fix seeds on only
  // beside auto-merge: Settings can hold `prFixDefault` true under a false `prAutoMergeDefault` (its row is disabled, not cleared), and the server refuses
  // fix without auto-merge. Adjusted during render, keyed on `isPr`, rather than in an effect: an effect would paint one frame of the previous visit's
  // toggles (and their clause line) before correcting it.
  const [autoMerge, setAutoMerge] = useState(false);
  const [fix, setFix] = useState(false);
  // "Auto-merge if low-risk" is the alternative to auto-merge and an execute-only choice, but it seeds on the same PR edge as the other two. Its stored value
  // is never rewritten while Auto-merge is on: the switch is merely DRAWN on and disabled then (display only), so turning Auto-merge back off shows and sends
  // whatever it held before — unlike Fix, which auto-merge off clears because Fix means nothing alone and this does.
  const [lowRisk, setLowRisk] = useState(false);
  const [seededPr, setSeededPr] = useState(false);
  if (seededPr !== isPr) {
    setSeededPr(isPr);
    setAutoMerge(isPr && settings.prAutoMergeDefault);
    setFix(isPr && settings.prAutoMergeDefault && settings.prFixDefault);
    setLowRisk(isPr && settings.prLowRiskAutoMergeDefault);
  }
  // Fix without auto-merge has nothing to wait on, so turning auto-merge off takes fix with it rather than leaving a disabled switch reading on.
  const pickAutoMerge = (v: boolean): void => {
    setAutoMerge(v);
    if (!v) setFix(false);
  };
  // Reviewer coverage task 11: an execute that finishes in a PR runs the skill's own review, so the sheet offers its reviewer — read from Settings only once
  // that finish is on screen (an in-place or groom launch never asks the server), seeded once, and sent only when changed (`reviewOverride`; never
  // `review: null`, which the server 400s). A groom's PR gets no reviewer: its diff is one plan, which the person reviews as the PR.
  const reviewerOffered = isExecute && isPr;
  const { seed: reviewSeed, pick: reviewPick, setPick: setReviewPick } = useReviewPick(reviewerOffered);
  const reviewer = reviewerOffered ? reviewOverride(reviewSeed, reviewPick) : {};
  // #509: the limit field reports whether its draft parses, and Launch waits while it does not — a red field beside a live Launch sent the last valid pick,
  // which the person was no longer looking at. Read only while the reviewer is offered; the field's unmount reports `true`, so leaving PR unlocks it anyway.
  const [limitInvalid, setLimitInvalid] = useState(false);
  const reviewerBlocked = reviewerOffered && limitInvalid;
  /**
   * The Base select's options — `GET /api/agents/branches`, the Orchestrate sheet's base picker's read (`useOrchestrateDraft.ts`, task-44), keyed on the
   * project so it runs once per sheet open and never again as Finish flips. Skipped (`null`) for a remote groom and for capture, which draw no picker.
   *
   * **A failure here leaves the select holding `'main'` alone and never blocks a launch** — the reasoning is that sheet's, unchanged: the list only offers
   * alternatives to the default, so losing it costs the alternatives and leaves the default, which is exactly what a launch that asked for nothing else
   * wants. `'main'` is unioned in rather than assumed present, because a repository whose trunk is named something else has no `main` branch at all and the
   * select still has to offer the value the launch will send; the server proves the base against real branches and refuses a missing one, which is the
   * honest answer.
   */
  const fetchedBranches = useFetched(hasFinish ? (signal) => fetchBranches(item.projectPath, signal) : null, [item.projectPath]);
  const fetchedList = fetchedBranches.status === 'ok' ? fetchedBranches.value! : [];
  const branches: string[] = fetchedList.includes('main') ? fetchedList : ['main', ...fetchedList];

  // Escape is `FormSheet`'s now (task-40), not this file's: one stack, one
  // window listener, topmost dialog only — see hooks/useDialogEscape.ts. The
  // shell binding it is what keeps bug-23's rule true of both sheets and the
  // item modal without any of the three remembering to.

  const launch = (): void => {
    // `reviewerBlocked` too: the chip is disabled on it, and this is the defence for any path that reaches `launch` without the chip.
    if (plan === null || reviewerBlocked) return;
    const sentTo = { linkBase: runOn.remote ? runOn.linkBase : settings.linkBase, label: runOn.label };
    run(
      () =>
        dispatchAgent({
          itemPath: item.path,
          // The server's derivation, echoed back — and re-derived there before
          // anything spawns. Sending it makes a stale sheet fail loudly ("this
          // item's next step is groom") instead of quietly doing the wrong work.
          action: plan.action,
          prompt,
          permissionMode: mode,
          // Spread, not `model: model || undefined` — see `modelEffortFlags`.
          ...modelEffortFlags(model, effort),
          remoteControl,
          // An execute, and a groom on home, always name their finish, even untouched — the server appends the closing clause from it, so an absent key
          // would read as in-place whatever the sheet showed. `base`, `autoMerge` and `fix` ride only under PR: a base or a toggle picked and then
          // abandoned must not reach an in-place launch, which the server refuses; under PR `autoMerge` and `fix` are always present (and, for an
          // execute, `lowRiskAutoMerge`), and `fix` is sent as `autoMerge && fix` so a fix the server would refuse cannot leave this sheet. A remote
          // groom and a capture send none of the five keys: the server 400s a finish on either, and a remote groom's clause is always the commit rule.
          // `reviewer` is `{}` unless an execute's PR pick differs from Settings, so every other launch's body is unchanged.
          ...(hasFinish
            ? finish === 'pr'
              ? {
                  finish,
                  base,
                  autoMerge,
                  fix: autoMerge && fix,
                  // Execute only, like the clause: a groom has no low-risk path and the server 400s `true` there, and an in-place launch sends no key. The
                  // explicit auto-merge wins, so the flag goes out false while it is on whatever the stored value is.
                  ...(isExecute ? { lowRiskAutoMerge: !autoMerge && lowRisk } : {}),
                  ...reviewer
                }
              : { finish }
            : {}),
          // Only a remote pick names its machine; home sends no key at all, so a home-only board's request is byte-identical to what it was before the
          // picker existed (Review Focus 1).
          ...runOn.request,
          // Only when the control was drawn: a sheet that offered no choice sends no key, so its spawn body is byte-identical to one from before the control.
          ...(offersDesktop ? { surface: pickedSurface } : {})
        }),
      { onSuccess: (answer) => setLaunched({ ...answer, ...sentTo }) }
    );
  };

  const blocked = plan?.blocked ?? planError;
  const form = launched === null && (blocked === null || blocked === undefined) && plan !== null;

  const takeover = staleTakeover(item, Date.now());

  return (
    <FormSheet
      label={`dispatch ${item.id}`}
      title={
        <>
          <span className="sheet-kicker">{plan === null ? 'dispatch' : plan.action}</span>
          <span className="sheet-title">
            {item.id} · {item.title}
          </span>
        </>
      }
      onClose={onClose}
      /* Only the form state has actions. A launched session's panel and a
         blocked one's message both end the sheet's job, and a footer holding
         nothing but a second `close` beside the shell's own would be two
         controls for one exit — and, in a suite, two buttons answering to the
         same accessible name. */
      footer={
        form ? (
          <>
            <Chip size={28} variant="flat" onClick={onClose}>
              cancel
            </Chip>
            <Chip size={28} variant="ink" disabled={busy || prompt.trim() === '' || runOn.blocked || reviewerBlocked} onClick={launch}>
              {busy ? 'launching…' : runOn.remote ? `Start on ${runOn.label}` : desktop ? 'open in desktop' : 'launch'}
            </Chip>
          </>
        ) : null
      }
    >
      {launched !== null && launched.surface === 'desktop' ? (
        /* No id to link to: the app mints its own. The dashboard's row appears on its next scan, and the session is the app's to follow and to stop —
           the board's Stop & release keys on a dispatch record, which a desktop launch never writes. */
        <>
          <div className="sheet-ok">Opened in the desktop app</div>
          <div className="sheet-note">
            Follow it there — the dashboard lists it in a few seconds. Its permission prompts wait in the app on this Mac, and the board cannot stop it.
          </div>
        </>
      ) : launched !== null ? (
        /* The form is gone on purpose: the session exists, and a second
           Launch would start a second one on the same item. A remote session is on that machine's dashboard only, so its link is that address or none:
           a wrong link opens another machine's session list, which is worse than no link (`shared/pr-origin.ts`). */
        <>
          <div className="sheet-ok">launched · {launched.sessionId}</div>
          {launched.linkBase !== null && (
            <a className="sheet-link" href={sessionUrl(launched.linkBase, launched.sessionId)} target="_blank" rel="noreferrer">
              {launched.label === null ? 'open in dashboard ↗' : `open in ${launched.label}'s dashboard ↗`}
            </a>
          )}
          <div className="sheet-note">
            Its questions appear {launched.linkBase === null ? `on ${launched.label}'s dashboard` : 'there'} — and on your phone, if the dashboard's hooks are
            installed.
          </div>
        </>
      ) : blocked !== null && blocked !== undefined ? (
        <div className="sheet-blocked">{blocked}</div>
      ) : plan === null ? (
        <div className="drawer-empty">loading…</div>
      ) : (
        <>
          {/* The picker leads the sheet (spec "The picker's look"): where this runs decides what Finish, Model and Effort below can be, so it is read first.
              `RunOn` draws nothing below two machines, which is a home-only board's whole sheet unchanged. */}
          {runOn.offers !== null && <RunOn offers={runOn.offers} value={runOn.machine} onChange={runOn.pick} />}
          {runOn.note !== null && <div className="sheet-note">{runOn.note}</div>}

          {/* A div, not the label the other fields use, the way JiraBranchSection wraps its Segmented: a label's click goes to its first labelable
              descendant, so clicking "Open in" would press Dashboard. The group names itself through its own aria-label. */}
          {offersDesktop && (
            <div className="sheet-field">
              <span className="set-name">Open in</span>
              <Segmented<LaunchSurface> skin="pill" label="Open in" value={pickedSurface} options={LAUNCH_SURFACE_OPTIONS} onChange={setSurface} />
            </div>
          )}

          <label className="sheet-field">
            <span className="set-name">Project</span>
            <span className="sheet-static">{plan.project}</span>
          </label>

          {/* #227: dispatch is offered over a stale hand claim, and the spawned session's `start` retires that claim as its first act. Said here, before
              Launch, because the item modal's Release claim is the other way to clear it and the user should know this one will. `staleTakeover` is
              null for anything else — a live claim never reaches this form (`progressBlock` blocks it). */}
          {takeover !== null && <div className="sheet-note">{takeover}</div>}

          <label className="sheet-field">
            <span className="set-name">Prompt</span>
            <textarea aria-label="Prompt" className="sheet-prompt" rows={5} value={prompt} onChange={(e) => setPrompt(e.target.value)} />
          </label>

          {/* The line the server will append to the prompt at launch — `finishClause`, the one function, so this cannot drift from what is sent. Read-only
              and outside the textarea on purpose: flipping Finish, Base or a toggle updates only this line, never the plan and never what was typed. A remote
              groom draws it too, with no finish to read: the server appends the commit rule to it, and `in-place` is what yields exactly that. */}
          {(isExecute || isGroom) && (
            <div className="sheet-note">
              {finishClause(isGroom ? 'groom' : 'execute', hasFinish ? finish : 'in-place', base, {
                autoMerge,
                fix,
                lowRiskAutoMerge: isExecute && !autoMerge && lowRisk,
                ...reviewer
              })}
            </div>
          )}

          {hasFinish && (
            <div className="sheet-row">
              <label className="sheet-field">
                <span className="set-name">Finish</span>
                <Select<ExecuteFinish>
                  label="Finish"
                  value={finish}
                  onChange={setFinish}
                  options={EXECUTE_FINISH_OPTIONS}
                  disabled={isExecute && runOn.lock.prOnly}
                />
                {runOn.remote && <span className="sheet-note">{prRequiredText(runOn.label!)}</span>}
              </label>

              {finish === 'pr' && (
                <label className="sheet-field">
                  <span className="set-name">Base</span>
                  <Select label="Base" value={base} onChange={setBase} options={branches.map((b) => ({ value: b, label: b }))} />
                </label>
              )}
            </div>
          )}

          {/* The PR finish's Switches (a third, "auto-merge if low-risk", for an execute), the remote-control row's §8.2/§8.6 shape. Fix is disabled, not
              hidden, while auto-merge is off: it only means something once GitHub is waiting to merge, and a dead control with its reason in `title` says that
              where a missing one would not. */}
          {isPr && (
            <>
              <div className="sheet-check">
                <Switch checked={autoMerge} onChange={pickAutoMerge} label="auto-merge" />
                <span>auto-merge — GitHub merges the PR once its checks pass</span>
              </div>
              <div className="sheet-check">
                <Switch
                  checked={fix}
                  onChange={setFix}
                  label="fix if it fails"
                  disabled={!autoMerge}
                  title={autoMerge ? undefined : 'Turn on auto-merge first: fixing only applies while GitHub waits to merge'}
                />
                <span>fix if it fails — the session stays and fixes failing checks and base conflicts</span>
              </div>
              {isExecute && (
                <div className="sheet-check">
                  <Switch
                    checked={autoMerge || lowRisk}
                    onChange={setLowRisk}
                    label="auto-merge if low-risk"
                    disabled={autoMerge}
                    title={autoMerge ? 'Auto-merge is on: every PR arms it' : undefined}
                  />
                  <span>auto-merge if low-risk — only a docs-only, tests-only or small-patch PR arms auto-merge and fix</span>
                </div>
              )}
              <div className="sheet-note">Needs Allow auto-merge on the GitHub repo; checked when the PR opens.</div>
            </>
          )}

          {/* The reviewer the PR's review runs on, drawn once the setting has landed: with no seed there is nothing to compare a pick against. */}
          {reviewerOffered && reviewPick !== null && (
            <ReviewerFields layout="sheet" value={reviewPick} onChange={setReviewPick} onLimitValidChange={(ok) => setLimitInvalid(!ok)} />
          )}

          {/* One row, three controls: "how should this run" is a single
              decision, and the dashboard's own launch panel groups the same
              three the same way. Stacked, they pushed Launch below the fold
              on a phone — the device this whole feature is aimed at. */}
          <div className="sheet-row">
            <label className="sheet-field">
              <span className="set-name">Permission mode</span>
              {/* The 36 px family (§8.2/§8.6), one component per control, so
                  this sheet cannot drift from a Settings row about what a
                  select looks like. Only what the picked machine's ceiling can
                  actually deliver: offering a mode the dashboard would clamp is a
                  promise this app cannot keep. */}
              <Select<PermissionMode>
                label="Permission mode"
                value={mode}
                onChange={setMode}
                options={modesUpTo(runOn.ceiling).map((m) => ({ value: m, label: m }))}
                disabled={desktop}
              />
            </label>

            {/* Same two pickers the dashboard's own launch panel offers, with
                the same "default" first option, because this sheet is a second
                front-end onto that one spawn. Neither list is clamped against
                a host ceiling the way the modes above are — there is none —
                so an unknown name costs the flag, not the launch. */}
            <label className="sheet-field">
              <span className="set-name">Model</span>
              <Select label="Model" value={model} onChange={setModel} options={runOn.modelOptions} disabled={desktop} />
            </label>

            <label className="sheet-field">
              <span className="set-name">Effort</span>
              <Select label="Effort" value={effort} onChange={setEffort} options={runOn.effortOptions} disabled={desktop} />
            </label>
          </div>
          {/* Disabled rather than dropped, and said here rather than left to a `title`: the picks stay as they were, so switching back to Dashboard
              launches with them, and the person sees before launching that the app will not read them. */}
          {desktop && <div className="sheet-note">The desktop app uses its own permission mode, model and effort — these and remote control do not apply.</div>}

          {/* A Switch, not a checkbox: §8's standing rule is that a raised
              control marks a STATE, and this is one that persists for the
              length of the session it launches. */}
          <div className="sheet-check">
            <Switch checked={remoteControl} onChange={setRemoteControl} label="remote control" disabled={desktop} />
            <span>remote control — the Claude phone app can see and drive it</span>
          </div>

          {error !== null && <div className="sheet-error">{error}</div>}
        </>
      )}
    </FormSheet>
  );
}
