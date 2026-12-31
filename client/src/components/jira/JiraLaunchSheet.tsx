import { useEffect, useId, useState } from 'react';

import { useJiraContext } from '../../hooks/JiraContext';
import { useJiraSessionsContext } from '../../hooks/JiraSessionsContext';
import { errorMessage, useAction } from '../../hooks/useAction';
import { useAgents } from '../../hooks/useAgents';
import { useCopy } from '../../hooks/useCopy';
import { useFetched } from '../../hooks/useFetched';
import { useLastReadConfig } from '../../hooks/useLastReadConfig';
import { useNow } from '../../hooks/useNow';
import { useSettings } from '../../hooks/useSettings';
import { EFFORT_OPTIONS, LAUNCH_SURFACE_OPTIONS, MODEL_OPTIONS, modelEffortFlags, sessionUrl } from '../../lib/agents';
import { AgentsRefusal, dispatchJira, fetchJiraDetail, fetchJiraPrompt } from '../../lib/jira-api';
import { jiraUnreadLine } from '../../lib/jira-config';
import {
  branchDispatchFields,
  displayPath,
  editedPromptProblem,
  lastJiraLink,
  launchFootLine,
  prefilledLine
} from '../../lib/jira-branch-choice';
import { defaultModeFor, jiraWritesStand } from '../../lib/jira-actions';
import { actionModelEffort, deriveModelEffort } from '../../lib/jira-model-effort';
import { transitionOptions } from '../../lib/jira-moves';
import { projectLabel } from '../../lib/project-label';
import { reviewHalfLabel } from '../../lib/review-copy';
import { clampMode, modesUpTo, projectDispatchGate } from '../../../../shared/agent';
import { JIRA_BUILTIN_TILE_LABELS, JIRA_PROMPT_MAX, jiraActionParam } from '../../../../shared/types';
import type { GitlabMr, JiraAction, JiraDispatchResult, JiraIssue, JiraIssueDetail, JiraLink, LaunchSurface, PermissionMode, ReviewHalf, ReviewSkillMr } from '../../../../shared/types';
import { Chip } from '../ui/Chip';
import { FormSheet } from '../ui/FormSheet';
import { GlyphTile } from '../ui/GlyphTile';
import { JiraBranchSection, useBranchState } from './JiraBranchSection';
import { Segmented } from '../ui/Segmented';
import { Select } from '../ui/Select';
import { Switch } from '../ui/Switch';

/**
 * How long a typed branch choice must stand still before the preview asks about it (final review, I1). Every `GET /api/jira/prompt` is a refs read of several
 * git spawns, and was a fresh issue read too — three Jira calls against the same 429 budget the board's poller lives on, so a request per keystroke turned a
 * 30-character name into ~90 of them, until the server came to remember the ticket for a minute (#882). 350 ms sits inside the 300–400 ms band where a
 * steady typist's next key lands first and a pause reads as done; it is exported so the suite advances the clock by the constant, never by a copy of it.
 */
export const PREVIEW_SETTLE_MS = 350;

/**
 * JiraLaunchSheet — the one extra tap between a ticket and a running Claude (Jira phase 5, spec §7; DESIGN.md §8.7 Sheet, §8.9 — the board's `LaunchSheet` is
 * its sibling and this mirrors its shape). Dispatch is not a read: an `execute` launch edits code in another repo with no human at a terminal, so the sheet is
 * where the prompt is read before it is sent, where the permission mode is chosen inside the ceiling the host allows, and where "the dashboard cannot see this
 * repository" surfaces before anything spawns. It is composed from `FormSheet`, so Escape and the scrim are the shell's and nothing here binds a key (Escape
 * has one owner).
 *
 * **The prompt box is editable, and only an edit is sent.** Untouched, Start sends no `prompt` and the server composes it after its writes, exactly as the
 * preview did; once the reader types, the box holds their text (`edited`), Start sends it as `prompt` and Copy copies it, a `Reset` puts the generated text
 * back, and a later preview never overwrites the edit — the meta line says the generated prompt changed instead. The session stays the ticket's either way:
 * the link, the worktree choice and both writes follow the other fields, not the text. Start's last reason is then the route's own refusal of that text.
 *
 * **The preview is the server's prompt, not this file's.** `GET /api/jira/prompt` composes what Start sends (and what Copy prompt copies) — one
 * composition behind three readers — so the sheet never builds a prompt, and a refusal (`unknown skill s_…` for a skill deleted since the menu was drawn,
 * `prompt too long`) is drawn where the prompt would be, with Start disabled: a sentence the server refused is not one to launch. It is keyed on the
 * action, the repository and the branch choice through `useFetched`, so a superseded answer never lands over the one the reader is looking at — and a
 * typed choice is asked about only once it has stood still for `PREVIEW_SETTLE_MS`, because every preview is a git read, and three Jira calls when the server
 * does not remember the ticket.
 *
 * **The branch choice is the Branch section's** (`JiraBranchSection`, spec §5.3): this sheet holds its state, because the preview, Copy prompt and Start all
 * carry it — the preview on its query, Start as the five flat fields. Until the section has seeded from the chosen repository's refs nothing is asked: a
 * preview of the previous repository's branch is a sentence nobody chose. A choice the section refuses asks for no preview either, so Copy prompt has nothing
 * to copy and Start carries the refusal as its reason — the server would refuse the same choice with the same sentence.
 *
 * **Two reads, one sheet.** The ticket's transitions and assignee come from `GET /api/jira/issue/:key` on open — the board card carries neither — and
 * the agents status (`useAgents`) is asked on open too, never inherited from the board, because the board's copy may be minutes old.
 * The ticket is read AGAIN after a Start whose Jira writes landed and whose session did not (#880): the transitions held then belong to the status the ticket
 * has just left, and sending one of them is a 400. While that read is out `Move to` offers `leave as is` alone and the last assignee read stays on screen.
 *
 * **Start is gated by one function.** `projectDispatchGate(status, repo)` is the board's own gate: `hidden` (agents off, dashboard unreachable) draws no
 * Start at all — Copy prompt is the whole point of the sheet then — and `disabled` draws it with the gate's reason as its title. No Start is drawn before
 * the status lands, rather than a dead one that is enabled a moment later. Copy prompt never waits on the gate: it needs the preview and a clipboard.
 *
 * **Permissions are derived, never the last launch.** The mode the select shows is the reader's pick if there is one, else `defaultModeFor(action,
 * settings.jiraDefaultPermission)` — the per-device Settings default when one is set, for every action, else the per-action ladder — clamped to the
 * ceiling at render (`clampMode`). Changing the action drops the pick, so the default re-seeds (per action: `context` `plan`, `execute` `acceptEdits`) —
 * and a ceiling that has not landed yet is the floor (`modesUpTo(null)`), never the top. Model and effort are derived the same way, per field: the reader's
 * pick (the select's `default` option is a pick), else the CURRENT action's stored pair — the skill's own, or the built-in's from the status's `builtinModels` (a review sheet reads the review skill's, or the
 * bot's `review` entry) — else Settings. Never the last launch (LaunchSheet's rule: a sticky `max` from last week is the failure a per-launch control exists
 * to prevent). A pick survives a tile switch, which re-derives only an untouched field.
 *
 * **Two writes ride along, both opt-in and both off.** `Assign to me` (disabled with a reason when the ticket is already the reader's, or `me` is not
 * known) and `Move to` (`leave as is` is `transitionId: null`). Neither is applied by this file: the server does it BEFORE the spawn — assign, then
 * transition, then the session — so a write that landed stands if the spawn then fails, and the refusal says so (`jiraWritesStand`).
 *
 * **Open in: Dashboard | Desktop** is the board `LaunchSheet`'s control (the §8.2/§8.6 pill `Segmented`), drawn only while home's dashboard says
 * `desktopAvailable`, for any action, and preselected from the ticket's last linked session's `surface` when it names one, else from the dashboard's
 * `launchSurfaceDefault` — seeded once, the first render the status is known, never from this board's Settings. Without it no `surface` is sent. The
 * dashboard runs a desktop launch's first turn headless and then hands it to the app, so permissions, model and effort still apply to that turn; only remote
 * control does not (the dashboard forces it off), so its Switch is disabled and reads Off. The session still has an id and a live entry, so the started state
 * links to it like any other.
 *
 * **No machine picker.** Start stays Home-only under multi-dashboard and `dispatch-jira` takes no `machine`: the mapped repository is a path in this machine's
 * Jira settings and means nothing on another.
 *
 * **A ticket that already had a session opens from that session's setup** (#503): Open in, the repository and the branch (Continue on its branch), each
 * resolved on its own against live state — the repository only when the project still maps it, Open in only while the control is drawn, the branch only
 * when the chosen repository is that session's and its refs still list the branch (`useBranchState`'s `preferredApplied`). The link is the server's Jira link store, read
 * through the shell's `useJiraSessionsContext()` — no storage of this sheet's own, so a phone opens the same sheet a laptop does — and it is frozen the first
 * render that payload is known, so a later sessions poll can never move a field under the reader. Model, effort, permissions and the execute finish are NOT
 * taken from it: those stay "never the last launch". Reusing the other three is not that hazard: they are this ticket's own, each is checked against live state
 * first, and they decide only where the work happens, while those four spend or widen. A review sheet takes
 * nothing from it — the MR fixes its repository and branch and its own rule seeds Desktop. One `.sheet-note` says the sheet was prefilled, only when a field
 * was actually taken.
 *
 * **The settings store going down under an open sheet takes nothing the reader typed** (#1025): the sheet goes on drawing the settings it last read
 * (`useLastReadConfig`), with the sentence at the top. Start waits, and so do the two reads the server would refuse meanwhile: no preview is asked for, and
 * another repository, whose branches could not be listed, cannot be picked.
 */
export function JiraLaunchSheet({
  issue,
  initialAction,
  review,
  onClose,
  onStarted,
  onWrote
}: {
  issue: JiraIssue;
  initialAction: JiraAction;
  /**
   * Set by an MR's CodeRabbit button (spec §5.4): the sheet is then the review's, with `initialAction` `'review'`. One pressed tile in place of the three, the
   * repository one of `repos` (the MR's candidates — not every path the project maps), the branch locked to Continue on `mr.sourceBranch`, and the MR and the
   * half carried on the preview's query and Start's body. Absent, the sheet is exactly what it was. The `{ skill }` variant is a review SKILL's (Jira review
   * skills spec §6) on one MR: the same locked sheet, its tile the skill's name, the MR's five values on the query and in the body and no half.
   */
  review?: { half: ReviewHalf; mr: { project: string; iid: number; sourceBranch: string }; repos: string[] } | { skill: string; mr: GitlabMr; repos: string[] };
  onClose: () => void;
  onStarted: () => void;
  onWrote: () => void;
}) {
  const { settings } = useSettings();
  const { data } = useJiraContext();
  const { config, stale } = useLastReadConfig();
  const { status: agents } = useAgents();
  const { busy, error, run } = useAction();

  // Why the repositories and the skills are not known, or `null` once they were read (#916). It is drawn where they would be, and it holds Start — a review's
  // too, whose repository the MR names: the skill, the branch defaults and the model pair behind it are still unread, and the server refuses the launch.
  // `live` is the state as of now, `config` the one drawn: with the store down under an open sheet they differ, and only what is `known` was ever read.
  const live = stale ?? config;
  const unread = live.state === 'ready' ? null : live.state === 'unreadable' ? jiraUnreadLine(live.reason) : 'Jira settings have not loaded';
  const known = config.state === 'ready';
  const skills = config.state === 'ready' ? config.skills : [];
  const me = data?.me ?? null;
  const paths = review !== undefined ? review.repos : config.state === 'ready' ? (config.repos[issue.project.key] ?? []) : [];
  // What the server is told about the MR: its project and iid only — the source branch is the sheet's own, sent as the Continue choice.
  // A review skill's wire is the MR's five values from the `GitlabMr` the row was drawn from (the server re-checks them against its cache); the bot's is two.
  const skillReview = review !== undefined && 'skill' in review ? review : null;
  const skillMr: ReviewSkillMr | null =
    skillReview === null
      ? null
      : { project: skillReview.mr.project, iid: skillReview.mr.iid, url: skillReview.mr.webUrl, source: skillReview.mr.sourceBranch, target: skillReview.mr.targetBranch };
  const botReview = review !== undefined && 'half' in review ? review : null;
  // The half is the sheet's own state, not the prop's: a request Start that finds a session live on the MR's branch is answered 409 `half: 'trigger'` (spec
  // §5, "409 switch"), and the same sheet then becomes the trigger-only one without closing. It starts as the half the button named.
  const [half, setHalf] = useState<ReviewHalf | null>(botReview?.half ?? null);
  const trigger = botReview !== null && half === 'trigger';
  const reviewWire = botReview === null || half === null ? undefined : { half, mr: { project: botReview.mr.project, iid: botReview.mr.iid } };
  const previewReview = skillMr !== null ? { skillMr } : reviewWire;

  const [action, setAction] = useState<JiraAction>(initialAction);
  // The ticket's last session (#503), frozen the first render the sessions payload is known: `undefined` until then, `null` for a ticket with none and for
  // every review sheet. Read through `link` below, which computes it in the very render the payload lands, so the Open in seed in that same render already
  // sees it. Frozen because every field it seeds is the reader's from then on, and a poll that brought a newer session must not move them.
  const { data: sessions } = useJiraSessionsContext();
  const [frozenLink, setFrozenLink] = useState<JiraLink | null | undefined>(undefined);
  const link = frozenLink !== undefined ? frozenLink : sessions !== null && review === undefined ? lastJiraLink(sessions.links, issue.key) : null;
  if (frozenLink === undefined && sessions !== null) setFrozenLink(link);
  // The last session's repository, only while the ticket's project still maps it: a worktree path or a mapping since removed seeds nothing.
  const linkRepo = link !== null && paths.includes(link.repo) ? link.repo : null;
  // '' is "not chosen": several mapped paths wait for a pick, and the preview waits with them rather than guessing a repository. A single path is
  // derived, not seeded — the mapping can arrive after mount (the status is the shell's, and may still be loading when the sheet opens), and a one-shot
  // `useState` seed would leave a statically shown path unselected with no control to fix it. The last session's repository is derived the same way and
  // for the same reason, ahead of the single path; a pick always wins over both. Once either has given one it is kept as a pick is, in the same render: the
  // branch fields and an edited prompt are written for it from then on, so a later mapping must not move them to another repository (#1025).
  const [pickedRepo, setRepo] = useState('');
  const repo = pickedRepo !== '' ? pickedRepo : (linkRepo ?? (paths.length === 1 ? paths[0] : ''));
  // Whether the last session gave the repository, recorded when it is kept, as `surfaceFromLink` is for Open in: a session that lands after a pick gives none,
  // though it names a mapped one. Only among several, since a single mapped path is the same either way.
  const [repoFromLink, setRepoFromLink] = useState(false);
  if (pickedRepo === '' && repo !== '') {
    setRepo(repo);
    setRepoFromLink(linkRepo !== null && paths.length > 1);
  }
  // Why the repository on screen can no longer be launched in, or `null`: a newer read of the settings maps the project without it (#1025). Asked of the
  // mapping and not of `paths`, since a review's are the merge request's candidates, handed in once at open. The repository, clicked or derived, is
  // kept and Start held, rather than dropped: dropping it would re-seed the branch fields, and with one path left would move an edited prompt to a
  // repository nobody chose.
  const mapped = config.state === 'ready' ? (config.repos[issue.project.key] ?? []) : null;
  const unmapped =
    mapped !== null && repo !== '' && !mapped.includes(repo) ? `${displayPath(repo, data?.home ?? null)} is not mapped to ${issue.project.key}` : null;
  // What the Repository control lists: a kept repository the project no longer maps still has to be its value, or none would look chosen.
  const listedRepos = repo === '' || paths.includes(repo) ? paths : [...paths, repo];
  const [pickedMode, setPickedMode] = useState<PermissionMode | null>(null);
  // Picks only (`null` = untouched, `''` = the explicit `default` option); what the selects show is derived below, after `action` is known.
  const [pickedModel, setModel] = useState<string | null>(null);
  const [pickedEffort, setEffort] = useState<string | null>(null);
  const [assign, setAssign] = useState(false);
  const [transitionId, setTransitionId] = useState('');
  // Raised to read the ticket again; see "Two reads, one sheet".
  const [revision, setRevision] = useState(0);
  const [remoteControl, setRemoteControl] = useState(true);
  // Seeded in render, not an effect, for the board sheet's reason: an effect would paint one frame of Dashboard on a sheet whose default is Desktop. `null`
  // until the status first lands — the shell's `useAgents` may still be loading when the sheet opens.
  const [pickedSurface, setSurface] = useState<LaunchSurface | null>(null);
  const [surfaceFromLink, setSurfaceFromLink] = useState(false);
  // A review launch seeds Desktop whenever it is offered, whatever `launchSurfaceDefault` says (spec §5.2/§6): a review session is one a person watches and
  // answers, so the Settings default for ordinary launches does not apply to it. Without Desktop available it seeds as any other sheet does. Any other
  // sheet takes the last session's surface first (#503) — only while the control is drawn, since without it nothing is sent — and a `null` one (a detected
  // session whose surface is unknown) falls through to the dashboard's default.
  if (pickedSurface === null && agents !== null) {
    const linked = agents.desktopAvailable === true && link !== null ? link.surface : null;
    setSurface(review !== undefined && agents.desktopAvailable === true ? 'desktop' : (linked ?? agents.launchSurfaceDefault ?? 'dashboard'));
    setSurfaceFromLink(linked !== null);
  }
  const offersDesktop = agents?.desktopAvailable === true;
  const desktop = offersDesktop && pickedSurface === 'desktop';
  // Where the launch that landed went — the answer alone cannot say, because today's dashboard answers a desktop launch with an id like any other.
  const [startedIn, setStartedIn] = useState<LaunchSurface>('dashboard');
  const [started, setStarted] = useState<JiraDispatchResult | null>(null);

  const actionKey = jiraActionParam(action);
  // The last session's branch is a preference only in that session's own repository: switching away re-seeds from the new repository's refs without it.
  const preferred = link !== null && link.repo === repo ? link.branch : null;
  const defaults = config.state === 'ready' ? config.repoDefaults?.[repo] : undefined;
  // The reader's own prompt, once they typed in the box: `text` is what Start sends and Copy copies, `base` the generated text the edit started from. `null`
  // is "not edited" — the server composes the prompt itself, as before the box was editable. A later preview (another repository, branch or
  // action) never overwrites an edit: it lands in `promptText`, and the box says the generated text moved on, with Reset one click away. Typing the edit back
  // to the generated text exactly drops it, so an untouched-looking box is never sent as a custom prompt.
  const [edited, setEdited] = useState<{ text: string; base: string } | null>(null);
  // Held while a Start is out or an edit stands: both already name the branch on screen, so a late sessions answer must not move it under them (#1025).
  const held = busy || edited !== null;
  const branch = useBranchState(action, repo, issue.key, issue.summary, defaults, review?.mr.sourceBranch ?? null, preferred, trigger, held);
  const branchSent = branch.ready && branch.refusal === null;
  // The hint is drawn only when a field was actually taken from the link. Each of the three reads what was recorded when its field was seeded, never whether
  // the link would seed it now: the sessions can land after the reader has chosen (#1025). `now` ticks a minute at a time only while there is a link to age.
  const prefilled = link !== null && (repoFromLink || (surfaceFromLink && offersDesktop) || (branch.ready && branch.preferredApplied));
  const now = useNow(link !== null);
  const choiceKey = JSON.stringify(branch.choice);
  // The choice the preview may be asked about — the live one once it has stood still (I1). Typing (a field or a switch inside the same mode) waits
  // `PREVIEW_SETTLE_MS`; the rest goes through at once, set during render like `useBranchState`'s re-seed so no frame asks about the old one: the first
  // ready choice (`settled` is cleared whenever the section is not ready, so a repository change lands here), an action change, and a mode switch. Those
  // are single clicks, never a burst, and making them wait would only delay a preview the reader is looking for. One edge waits anyway: an action change
  // whose re-seed keeps the mode but changes a field — the re-seed lands one render after the action, so that render reads as an edit. Nothing is lost:
  // the preview is 350 ms later, never wrong.
  const [settled, setSettled] = useState<{ action: string; mode: string; choice: string } | null>(null);
  if (!branch.ready) {
    if (settled !== null) setSettled(null);
  } else if (settled === null || settled.action !== actionKey || settled.mode !== branch.choice.mode) {
    setSettled({ action: actionKey, mode: branch.choice.mode, choice: choiceKey });
  }
  useEffect(() => {
    if (settled === null || settled.choice === choiceKey) return;
    const timer = setTimeout(() => setSettled({ ...settled, choice: choiceKey }), PREVIEW_SETTLE_MS);
    return () => clearTimeout(timer);
  }, [settled, choiceKey]);
  // Asked only while the settled choice IS the live one: during the wait the load is `null` — `idle`, no request, and `promptText` null so Start and
  // Copy prompt are disabled — and the moment it settles the key changes once, so `useFetched` starts exactly one request for it. Start can therefore
  // never send a choice other than the one the preview was composed for: any edit after the answer makes the key differ again and the answer reads stale.
  // Not while the settings are `stale` or the repository `unmapped` either: the server would refuse, and its refusal would stay on screen once either is over.
  const previewable = branchSent && settled !== null && settled.choice === choiceKey && stale === null && unmapped === null;
  const preview = useFetched(previewable ? (signal) => fetchJiraPrompt(issue.key, action, repo, branch.choice, previewReview, signal) : null, [
    issue.key,
    actionKey,
    repo,
    choiceKey,
    half
  ]);
  const detail = useFetched((signal) => fetchJiraDetail(issue.key, signal), [issue.key, revision]);
  // The last detail that landed, kept while a re-read is out or has failed: `useFetched` answers a new key with no value, and falling back to the card would
  // show the assignee from before the write.
  const [landed, setLanded] = useState<JiraIssueDetail | null>(null);
  if (detail.status === 'ok' && detail.value !== null && detail.value !== landed) setLanded(detail.value);

  const promptText = preview.status === 'ok' ? preview.value : null;
  const promptRefusal = preview.status === 'failed' ? (preview.error instanceof Error ? preview.error.message : String(preview.error)) : null;
  const editPrompt = (text: string): void => {
    // A trigger-only prompt is read-only (spec §5, "No edited prompt"): the server refuses an edited one, and the box is `readOnly`, so this is the second
    // lock.
    if (trigger) return;
    const base = edited?.base ?? promptText ?? '';
    setEdited(text === base ? null : { text, base });
  };
  const sentText = edited?.text ?? promptText;
  // Compared as text: the composition is deterministic for one choice, so only a different repository, branch or action moves it.
  const promptMoved = edited !== null && promptText !== null && promptText !== edited.base;

  const ceiling = agents?.spawnMaxPermission ?? null;
  const modes = modesUpTo(ceiling);
  const mode = clampMode(pickedMode ?? defaultModeFor(action, settings.jiraDefaultPermission), ceiling);
  // Derived like the mode above, so a pair arriving after mount (status loading late) lands and a tile switch re-derives an untouched field. A status that
  // failed or predates `builtinModels` is `{}` here — Settings, never a blocked sheet.
  const stored = actionModelEffort(action, skills, config.state === 'ready' ? config.builtinModels : undefined);
  const { model, effort } = deriveModelEffort({ model: pickedModel, effort: pickedEffort }, stored, settings);

  // The detail's assignee is the fresher copy, `null` (unassigned) included; the card's is what stands until one lands (or for good, if that read fails).
  const assignee = landed !== null && landed.key === issue.key ? landed.assignee : issue.assignee;
  const assignBlock =
    me === null ? 'your Jira identity is not known yet' : assignee !== null && assignee.accountId === me.accountId ? 'already assigned to you' : null;
  // A tick the ticket no longer needs is cleared, not only hidden: after a landed assign it would come back by itself the moment somebody else took the ticket.
  if (assign && detail.status === 'ok' && me !== null && assignee?.accountId === me.accountId) setAssign(false);
  const transitions = detail.value?.transitions ?? [];
  const detailFailure = detail.status === 'failed' ? (detail.error instanceof Error ? detail.error.message : String(detail.error)) : null;

  // Asked with `repo` even when it is `''`: `projectDispatchGate` reads the environment block before it looks at the path, so `hidden` (agents off, dashboard
  // unreachable) holds whatever has been picked, and Start is never drawn and then withdrawn the moment a repository is chosen.
  const gate = agents === null ? null : projectDispatchGate(agents, repo);
  const startDrawn = gate !== null && gate.control !== 'hidden';
  // The first reason that applies, in the order the reader can act on them: the settings that were not read, the repository, its mapping, the dashboard's view
  // of it, the branch, the prompt itself.
  const startBlock =
    unread !== null
      ? unread
      : repo === ''
        ? 'choose a repository'
        : unmapped !== null
          ? unmapped
          : gate?.control === 'disabled'
            ? gate.reason
            : !branch.ready
              ? 'the branches have not loaded'
              : branch.refusal !== null
                ? branch.refusal.text
                : edited !== null
                  ? editedPromptProblem(edited.text)
                  : promptText === null
                    ? (promptRefusal ?? 'the prompt has not loaded')
                    : null;
  // What the Switch DISPLAYS is what Start sends: a ticket that turns out to be the reader's already (the detail lands after a toggle) reads Off.
  const assignNow = assign && assignBlock === null;

  // Copy prompt: the button is absent without a clipboard API (the preview stays selectable text), reads `Copied` for 2 s, and a refused write says so — `useCopy`'s machine, this sheet's posture.
  const { canCopy, copied, refused: copyFailed, copy: copyText } = useCopy();
  const copy = (): void => {
    if (sentText !== null) copyText(sentText);
  };

  const start = (): void => {
    if (startBlock !== null) return;
    run(
      () =>
        dispatchJira({
          key: issue.key,
          repo,
          action,
          // A review names its MR and the half the sheet previewed; the server derives the half again and 409s a mismatch.
          ...(reviewWire !== undefined ? { mr: reviewWire.mr, half: reviewWire.half } : {}),
          ...(skillMr !== null ? { mr: skillMr } : {}),
          assign: assignNow,
          // `null` is "leave as is" — the server's own spelling, not an empty string it would have to refuse.
          transitionId: transitionId === '' ? null : transitionId,
          ...branchDispatchFields(branch.choice),
          ...modelEffortFlags(model, effort),
          permissionMode: mode,
          // What the Switch DISPLAYS: disabled and Off under Desktop, where the dashboard would force it off anyway.
          remoteControl: remoteControl && !desktop,
          ...(offersDesktop && pickedSurface !== null ? { surface: pickedSurface } : {}),
          // Only an edit is sent: without one the server composes the prompt AFTER its writes, so the session reads the status the ticket now has.
          ...(edited !== null && !trigger ? { prompt: edited.text } : {})
        }),
      {
        onSuccess: (result) => {
          setStartedIn(desktop ? 'desktop' : 'dashboard');
          setStarted(result);
          onStarted();
        },
        // Returns nothing, so the refusal still renders. A write that landed before the spawn failed has moved the ticket: the board is told (the same reload and
        // nudge a landed Start triggers) and `Move to` goes back to `leave as is`, and the ticket is read again: the transitions held here are those of
        // the status it has left, and a second Start sending one would be a 400 `transition not offered`. A refusal before any write carries no such sentence.
        onError: (err) => {
          // The 409's `half` names what the sheet should offer now. The edit is dropped with the switch — the server refuses an edited trigger prompt, and
          // the text was written for the other half — and the changed half re-keys the preview, so a new one is asked for before Start can fire again. The
          // error line still renders (nothing is returned), saying why the tile changed.
          if (err instanceof AgentsRefusal && err.half === 'trigger' && botReview !== null) {
            setHalf('trigger');
            setEdited(null);
          }
          if (!jiraWritesStand(errorMessage(err))) return;
          setTransitionId('');
          setRevision((n) => n + 1);
          onWrote();
        }
      }
    );
  };

  // The three tiles are one control over the same `action` state the select used to be: `End to end` and `Ticket loaded` are the two built-ins, `A skill`
  // is every `{ skill }` action. Pressing it with none picked takes the first skill, so the preview and Start are never asked about a half-chosen action.
  const skillAction = typeof action === 'string' ? null : action.skill;
  // A skill in no list reads by its id when the list was read, and `a skill` when it was not (#916, `runLabel`'s rule).
  const skillName = (id: string): string => skills.find((k) => k.id === id)?.name ?? (known ? `skill ${id}` : 'a skill');
  const pickAction = (next: JiraAction): void => {
    setAction(next);
    setPickedMode(null);
  };
  // Run skills only: a review skill starts from an MR's Review menu, never from here (spec §5), so it is neither counted nor offered.
  const runSkills = skills.filter((k) => k.group === 'run');
  const skillOptions = runSkills.map((k) => ({ value: `skill:${k.id}`, label: k.name }));
  // A skill the menu no longer lists (deleted since the action was chosen) still has to be the select's value, or React would show the first option
  // while the preview — and Start — carry another action. It is listed by its id, and the preview's refusal says what happened.
  if (skillAction !== null && !runSkills.some((k) => k.id === skillAction)) {
    skillOptions.push({ value: actionKey, label: known ? `skill ${skillAction}` : 'a skill' });
  }
  const skillSub = skillAction !== null ? skillName(skillAction) : known ? `${runSkills.length} on this machine` : 'not known';
  const tiles: { key: string; title: string; sub: string; glyph: 'play' | 'document' | 'sparkle'; on: boolean; disabled?: boolean; hint?: string; pick: () => void }[] = [
    { key: 'execute', title: JIRA_BUILTIN_TILE_LABELS.execute, sub: 'plan, change, test, PR', glyph: 'play', on: action === 'execute', pick: () => pickAction('execute') },
    { key: 'context', title: JIRA_BUILTIN_TILE_LABELS.context, sub: 'you drive', glyph: 'document', on: action === 'context', pick: () => pickAction('context') },
    {
      key: 'skill',
      title: 'A skill',
      sub: skillSub,
      glyph: 'sparkle',
      on: skillAction !== null,
      // Nothing to pick from: the tile stays drawn, so the machine's lack is visible, and says why it cannot be pressed.
      disabled: runSkills.length === 0 && skillAction === null,
      hint: runSkills.length === 0 && skillAction === null ? (known ? 'no skills on this machine' : (unread ?? undefined)) : undefined,
      pick: () => {
        if (skillAction === null && runSkills.length > 0) pickAction({ skill: runSkills[0].id });
      }
    }
  ];
  // A review replaces the three with the one tile it is: pressed, and inert — there is nothing else to pick, and pressing it again must not change the action.
  const shownTiles: typeof tiles =
    review === undefined
      ? tiles
      : [
          {
            key: 'review',
            title:
              skillReview !== null
                ? skillName(skillReview.skill)
                : reviewHalfLabel(half ?? 'request'),
            sub:
              skillReview !== null
                ? `on !${skillReview.mr.iid} · ${skillReview.mr.sourceBranch}`
                : `${trigger ? 'trigger only · ' : ''}mr-review-loop on !${review.mr.iid}`,
            glyph: 'play',
            on: true,
            pick: () => undefined
          }
        ];
  const tileIds = useId();

  // Two to four paths with distinct basenames read as a segmented control of those basenames (the full path is each button's title); anything else — five or
  // more, or two `api` checkouts a basename cannot tell apart — stays a select, whose options are the display paths.
  const segmentRepos = listedRepos.length >= 2 && listedRepos.length <= 4 && new Set(listedRepos.map(projectLabel)).size === listedRepos.length;
  const footLine = launchFootLine(repo === '' ? null : repo, branch.ready ? branch.choice : null);

  const footer = started !== null ? null : (
    <>
      {footLine !== null && <span className="launch-foot-line">{footLine}</span>}
      {canCopy && (
        <Chip size={28} variant="flat" disabled={sentText === null} onClick={copy}>
          {copied ? 'Copied' : 'Copy prompt'}
        </Chip>
      )}
      {startDrawn && (
        <Chip size={28} variant="ink" disabled={busy || startBlock !== null} title={startBlock ?? undefined} onClick={start}>
          {busy ? 'starting…' : 'Start session'}
        </Chip>
      )}
    </>
  );

  return (
    <FormSheet
      label={`run ${issue.key}`}
      title={
        <>
          <span className="sheet-kicker">run</span>
          <span className="sheet-title">
            {issue.key} · {issue.summary}
          </span>
        </>
      }
      onClose={onClose}
      /* The launched state ends the sheet's job, and a footer holding only a second exit beside the shell's own close would be two controls for one exit. */
      footer={footer}
    >
      {started !== null ? (
        /* The form is gone on purpose: the session exists, and a second Start would be a second one on the same ticket (the server refuses it, 409 — but
           the sheet never offers it). */
        !('sessionId' in started) ? (
          /* A dashboard from before the hand-over: the app minted the id, so there is nothing to link to and no strip on the card. */
          <>
            <div className="sheet-ok">Opened in the desktop app</div>
            <div className="sheet-note">Follow it there — its permission prompts wait in the app on this Mac, and the board cannot stop it.</div>
          </>
        ) : (
          <>
            <div className="sheet-ok">started · {started.sessionId}</div>
            <a className="sheet-link" href={sessionUrl(settings.linkBase, started.sessionId)} target="_blank" rel="noreferrer">
              open in dashboard ↗
            </a>
            <div className="sheet-note">
              {startedIn === 'desktop'
                ? 'Its first turn runs in the dashboard, then it opens in the desktop app on this Mac — follow it there after that.'
                : "Its questions appear there — and on your phone, if the dashboard's hooks are installed."}
            </div>
          </>
        )
      ) : (
        <>
          {stale !== null && <div className="sheet-blocked">{unread}</div>}
          {prefilled && link !== null && <div className="sheet-note">{prefilledLine(link.startedAt, now)}</div>}
          {/* A group of buttons, not a select: three picture tiles, so what Claude will do is seen before it is chosen. `aria-pressed` rather than a radiogroup,
              for Segmented's reason — each press applies at once. The name is the title; the sub-line is the description. */}
          <div className="sheet-field">
            <span className="set-name">Action</span>
            <div className="launch-tiles" role="group" aria-label="Action">
              {shownTiles.map((t) => (
                <button
                  key={t.key}
                  type="button"
                  className={review === undefined ? 'launch-tile' : 'launch-tile launch-tile-wide'}
                  aria-pressed={t.on}
                  aria-label={t.title}
                  aria-describedby={`${tileIds}-${t.key}`}
                  disabled={t.disabled === true}
                  title={t.hint}
                  onClick={t.pick}
                >
                  <GlyphTile glyph={t.glyph} tone={t.on ? 'ink' : 'neutral'} />
                  <span className="launch-tile-text">
                    <span className="launch-tile-title">{t.title}</span>
                    <span className="launch-tile-sub" id={`${tileIds}-${t.key}`}>
                      {t.sub}
                    </span>
                  </span>
                </button>
              ))}
            </div>
          </div>
          {/* Not on a review sheet: its one tile IS the action, and a review skill's sheet carries a `{ skill }` action too — the select drew there
              (2026-11-20 ui-verify) as `skill s_…` (no run skill matched it) and offered the run skills, any of which the server then refused with
              the MR attached (`<name> is a run skill and takes no MR`). */}
          {skillAction !== null && review === undefined && (
            <label className="sheet-field">
              <span className="set-name">Skill</span>
              <Select
                label="Skill"
                value={actionKey}
                onChange={(v) => pickAction({ skill: v.slice('skill:'.length) })}
                options={skillOptions}
              />
            </label>
          )}

          {/* A div, not a label, for the board sheet's reason: a label's click goes to its first labelable descendant, so clicking "Open in" would press
              Dashboard. The group names itself through its own aria-label. */}
          {offersDesktop && pickedSurface !== null && (
            <div className="sheet-field">
              <span className="set-name">Open in</span>
              <Segmented<LaunchSurface> skin="pill" label="Open in" value={pickedSurface} options={LAUNCH_SURFACE_OPTIONS} onChange={setSurface} />
            </div>
          )}

          <div className="sheet-field">
            <span className="set-name">Repository</span>
            {!known && paths.length === 0 ? (
              <div className={config.state === 'loading' ? 'sheet-note' : 'sheet-blocked'}>{config.state === 'loading' ? 'loading…' : unread}</div>
            ) : listedRepos.length === 1 ? (
              <span className="sheet-static" title={listedRepos[0]}>
                {displayPath(listedRepos[0], data?.home ?? null)}
              </span>
            ) : segmentRepos ? (
              // `repo` is `''` until a button is pressed, which matches no option: none starts pressed, as the select's `choose…` did, and the gate waits on it.
              <Segmented<string>
                label="Repository"
                value={repo}
                onChange={setRepo}
                disabled={stale !== null}
                options={listedRepos.map((p) => ({ value: p, label: projectLabel(p), title: p }))}
              />
            ) : (
              <Select
                label="Repository"
                value={repo}
                onChange={setRepo}
                disabled={stale !== null}
                options={[{ value: '', label: 'choose…' }, ...listedRepos.map((p) => ({ value: p, label: displayPath(p, data?.home ?? null) }))]}
              />
            )}
            {unmapped !== null && <div className="sheet-blocked">{unmapped}</div>}
          </div>

          {/* Not under unread settings: its `choose a repository first` would ask for a pick Repository does not offer then. */}
          {(known || repo !== '') && <JiraBranchSection branch={branch} action={action} repo={repo} home={data?.home ?? null} />}

          {/* A div, not a label: the Copy chip is a second control inside it, and a label would hand its click to the first one. The textarea names itself. */}
          <div className="sheet-field">
            <span className="set-name">Prompt</span>
            {sentText !== null ? (
              <div className="launch-code">
                <textarea
                  aria-label="Prompt"
                  className="sheet-prompt"
                  rows={8}
                  value={sentText}
                  readOnly={trigger}
                  onChange={(e) => editPrompt(e.target.value)}
                />
                {canCopy && (
                  // Same handler as the foot's Copy prompt. A fixed accessible name: the foot's chip carries the `Copied` state for a screen reader, and two
                  // buttons announcing it would be one fact said twice.
                  <Chip size={28} variant="flat" aria-label="Copy" onClick={copy}>
                    {copied ? 'Copied' : 'Copy'}
                  </Chip>
                )}
              </div>
            ) : promptRefusal !== null ? (
              <div className="sheet-blocked">{promptRefusal}</div>
            ) : (
              <div className="sheet-note">
                {unread !== null
                  ? 'the prompt waits on the Jira settings'
                  : repo === ''
                    ? 'choose a repository to see the prompt'
                    : unmapped !== null
                      ? 'map the repository to see the prompt'
                      : branch.refusal !== null
                        ? 'fix the branch above to see the prompt'
                        : 'loading…'}
              </div>
            )}
            {edited !== null && (
              // Drawn only for an edit: an untouched box is the server's text, which the server already holds to the cap. The count is the route's `.length`.
              <div className="launch-prompt-meta">
                <span className={edited.text.length > JIRA_PROMPT_MAX ? 'launch-prompt-count over' : 'launch-prompt-count'}>
                  edited · {edited.text.length} / {JIRA_PROMPT_MAX}
                </span>
                {promptMoved ? (
                  <span className="sheet-note">the generated prompt changed — Reset to take it</span>
                ) : promptRefusal !== null ? (
                  <span className="sheet-note">the generated prompt is refused ({promptRefusal}) — yours is sent as written</span>
                ) : null}
                <Chip size={28} variant="flat" onClick={() => setEdited(null)} disabled={promptText === null} title={promptText === null ? 'the generated prompt has not loaded' : undefined}>
                  Reset
                </Chip>
              </div>
            )}
          </div>

          <div className="sheet-row">
            <div className="sheet-field">
              <span className="set-name">Assign to me</span>
              <Switch
                checked={assignNow}
                onChange={setAssign}
                label="Assign to me"
                disabled={assignBlock !== null}
                title={assignBlock ?? undefined}
              />
            </div>
            <label className="sheet-field">
              <span className="set-name">Move to</span>
              <Select
                label="Move to"
                value={transitionId}
                onChange={setTransitionId}
                disabled={detail.status !== 'ok'}
                title={detailFailure ?? undefined}
                options={[{ value: '', label: 'leave as is' }, ...transitionOptions(transitions)]}
              />
            </label>
          </div>

          <div className="sheet-row">
            <label className="sheet-field">
              <span className="set-name">Model</span>
              <Select label="Model" value={model} onChange={setModel} options={MODEL_OPTIONS} />
            </label>
            <label className="sheet-field">
              <span className="set-name">Effort</span>
              <Select label="Effort" value={effort} onChange={setEffort} options={EFFORT_OPTIONS} />
            </label>
            <label className="sheet-field">
              <span className="set-name">Permissions</span>
              {/* Only what the host's ceiling can deliver: offering a mode the dashboard would clamp is a promise this app cannot keep. */}
              <Select<PermissionMode> label="Permissions" value={mode} onChange={setPickedMode} options={modes.map((m) => ({ value: m, label: m }))} />
            </label>
          </div>

          {/* A Switch, not a checkbox: §8's standing rule is that a raised control marks a STATE, and this one persists for the session it launches. */}
          <div className="sheet-check">
            <Switch checked={remoteControl && !desktop} onChange={setRemoteControl} label="Remote control" disabled={desktop} />
            <span>remote control — the Claude phone app can see and drive it</span>
          </div>
          {desktop && (
            <div className="sheet-note">Its first turn runs here with these settings, then it opens in the desktop app — remote control does not apply there.</div>
          )}

          {copyFailed && <div className="sheet-note">The clipboard refused — select the prompt above and copy it by hand.</div>}
          {error !== null && (
            <div className="sheet-error" role="alert">
              {error}
            </div>
          )}
        </>
      )}
    </FormSheet>
  );
}
