import { useState } from 'react';

import { useFetched, type Fetched } from '../../hooks/useFetched';
import {
  branchChoiceOf,
  branchDraft,
  branchPickerOptions,
  continueOffTicket,
  displayPath,
  draftRefusal,
  fetchAgeLine,
  preferredBranchApplies,
  type BranchDraft
} from '../../lib/jira-branch-choice';
import { fetchJiraRefs } from '../../lib/jira-api';
import { jiraActionParam } from '../../../../shared/types';
import type { JiraAction, JiraBranchChoice, JiraRefBranch, JiraRepoDefaults, JiraRepoRefs } from '../../../../shared/types';
import { Chip } from '../ui/Chip';
import { Segmented } from '../ui/Segmented';
import { Select } from '../ui/Select';
import { Switch } from '../ui/Switch';

/** What the launch sheet reads off the Branch section: the choice Start and the preview carry, and whether it may be sent yet. */
export interface BranchState {
  refs: Fetched<JiraRepoRefs>;
  /** The refs to judge the draft against: the 200's, or `null` for a failed request — which the helpers read as "unread", the unavailable form's rules. */
  known: JiraRepoRefs | null;
  /** The draft was seeded from THIS repository's settled refs: before that the section shows `loading branches…` and nothing goes out. */
  ready: boolean;
  draft: BranchDraft;
  /** The person's edit of the draft. From then on a late `preferred` leaves the draft alone, until the next seed. */
  edit: (patch: Partial<BranchDraft>) => void;
  /** The draft on screen was seeded from the last session's branch — what the sheet's `Prefilled` note may claim. */
  preferredApplied: boolean;
  choice: JiraBranchChoice;
  refusal: { text: string; offerContinue: boolean } | null;
  /** A ready Continue on a branch without the issue's key (`continueOffTicket`): accepted, but its tree is listed only under the repository in Setup. */
  offTicket: boolean;
  /** The branch is the MR's, not the person's (a review, bot or skill): the section draws `Continue` and the branch as static values. */
  locked: boolean;
  /** A trigger-only review (spec §5): no checkout at all, so the section draws one static sentence instead of `Continue` and the branch. */
  noCheckout: boolean;
}

/**
 * The Branch section's state, held by the launch sheet (it sends the choice) and drawn by `JiraBranchSection` below.
 *
 * **When the defaults are recomputed.** On an action change, and on the first time the SELECTED repository's refs settle after it was picked — `ok` or
 * `failed`, since a failed read is the unavailable form and still has defaults (the stored base and pattern). Never otherwise: the person's edits are the
 * state from then on, and a later answer for the same repository must not overwrite what they picked.
 *
 * The seed is keyed on a VISIT, not on the repository's name: `visit` counts every change of the picked repository, and `seed.visit` is the visit whose
 * SETTLED refs fed the draft. The name would not do (Task 8 review, I1): A → B → A while B's refs are still out leaves the name where it was, so A's refs
 * landing again would not count as a change — an edit made in A would survive the round trip, and an action change inside the window (which seeds from no
 * refs and B's stored defaults) would leave B's pattern and base on A. Counting visits makes every null → loaded transition after a repo change re-seed,
 * however fast the switch, while a re-read of the SAME repository — same visit — never does. An action change while the refs are out seeds from no refs and
 * leaves `seed.visit` alone, so the refs landing still re-seed.
 *
 * The re-seed is a `setState` during render, React's own idiom for state derived from a changed input, rather than an effect: an effect would commit one frame
 * with the old draft, and the preview's `useFetched` would already have asked the server about the previous repository's branch by then.
 *
 * `preferred` is the ticket's last session's branch (#503), which the sheet passes only while the repository picked is that session's own — a branch of
 * another repository is not a ref of this one. It is read at each re-seed, never applied to a draft the person has already edited, so it is one more input
 * to the defaults and not a second writer of the draft. The sessions it comes from are a read of their own and may land after the refs: `preferred` then
 * goes from `null` to a branch under a seeded draft, which is seeded once more, so a late answer gives the sheet an early one gives (#1025). Only while the
 * person has not edited the draft, and never while the sheet says `held`, which is while the choice on screen is already spoken for: a Start that is out
 * carries it, and an edited prompt names its branch in text nothing here can rewrite, so moving the draft would send a prompt for one branch beside fields
 * for another. The seed waits rather than being dropped: it applies when the hold ends. `preferredApplied` is recorded at the seed and not asked again
 * later, because "it would apply now" and "it was applied" differ in exactly that case. Refs that were not read seed no `preferred`, early or late, and the
 * draft opens on the stored defaults. That is a choice, not a limit: Continue takes a typed branch there and the server accepts it, but nothing can say the
 * session's branch still exists (`preferredBranchApplies`), so naming it is left to the person.
 *
 * `noCheckout` is a trigger-only review's lock (spec §5): the choice is `none`, whatever the draft holds, because the server refuses a trigger with any other
 * mode. It outranks `locked`, so a sheet that opened on the request half (branch locked) and was switched to trigger by a 409 re-derives its choice here.
 */
export function useBranchState(
  action: JiraAction,
  repo: string,
  key: string,
  summary: string,
  defaults: JiraRepoDefaults | undefined,
  locked: string | null = null,
  preferred: string | null = null,
  noCheckout = false,
  held = false
): BranchState {
  const actionKey = jiraActionParam(action);
  const refs = useFetched(repo === '' ? null : (signal) => fetchJiraRefs(repo, key, signal), [repo, key]);
  const settled = refs.status === 'ok' || refs.status === 'failed';
  const known = refs.status === 'ok' ? refs.value : null;

  const [draft, setDraft] = useState<BranchDraft>(() => branchDraft(action, null, key, summary, defaults));
  const [visit, setVisit] = useState({ repo, n: 0 });
  if (visit.repo !== repo) setVisit({ repo, n: visit.n + 1 });
  const [seed, setSeed] = useState<{ action: string; visit: number | null; preferred: boolean }>({ action: actionKey, visit: null, preferred: false });
  const [touched, setTouched] = useState(false);
  const applies = preferredBranchApplies(action, known, preferred);
  const late = applies && !seed.preferred && !touched && !held;
  if (seed.action !== actionKey || (settled && seed.visit !== visit.n) || late) {
    setDraft(branchDraft(action, known, key, summary, defaults, preferred));
    setSeed({ action: actionKey, visit: settled ? visit.n : seed.visit, preferred: applies });
    setTouched(false);
  }
  const edit = (patch: Partial<BranchDraft>): void => {
    setDraft((d) => ({ ...d, ...patch }));
    setTouched(true);
  };

  const ready = repo !== '' && settled && seed.visit === visit.n;
  // A review's branch is the MR's own, never the person's (CodeRabbit spec §5.4): Continue on `locked`, MR switch off. The draft keeps seeding as it always
  // does — the section never draws it — and only what leaves this hook is overridden, so the preview, Copy and Start all carry the one choice.
  const effective: BranchDraft = noCheckout
    ? { ...draft, mode: 'none', openMr: false }
    : locked === null
      ? draft
      : { ...draft, mode: 'continue', continueBranch: locked, openMr: false };
  const choice = branchChoiceOf(effective, action);
  return {
    refs,
    known,
    ready,
    draft: effective,
    edit,
    preferredApplied: seed.preferred,
    choice,
    refusal: ready ? draftRefusal(effective, action, key, known) : null,
    offTicket: ready && continueOffTicket(choice, key),
    locked: locked !== null || noCheckout,
    noCheckout
  };
}

/**
 * JiraBranchSection — where the launch sheet's session will work (Jira repo/branch, spec §5.3, §5.6; DESIGN.md §8.7 Sheet for the `.sheet-*` field family
 * it sits in, §8.6 for its controls — `Segmented`, `Select`, `Switch` and `.set-text`, the 36 px family — and §8.9.5 for the sheet it is a field of).
 *
 * **Three modes, one draft.** New, Continue and No branch are a `Segmented` (three options seen at once are worth the width), and every mode keeps its own
 * fields in the draft, so flipping away and back returns what the person typed. No branch is not offered for `execute`: an execute with no worktree would
 * commit on whatever the mapped checkout holds, and the server refuses it.
 *
 * **The list is only as fresh as the last fetch, and the board never fetches** (the server writes no git), so the age of `FETCH_HEAD` is printed under the
 * modes. Refs the server could not read — or a request that failed — turn the selects into text fields under one `branches unavailable` line: the person
 * can still name a branch and a base, and `jira.mjs worktree` re-checks on the host what the board could not.
 *
 * **A Continue on a branch without the key is said, not refused** (M7): its tree is invisible to the card and the modal, which find trees by the key, so one
 * `.sheet-note` says where it is listed instead — under its repository in Setup.
 *
 * **Refusals are said before Start.** `draftRefusal` is the same rules the server and the tool apply; its sentence is drawn here and the sheet disables Start
 * and Copy prompt on it. A New name that already exists offers `switch to Continue` on that branch, the server's own remedy, one click away.
 *
 * **A review's branch is locked** (spec §5.4): `action === 'review'` draws `Continue` and the MR's source branch as two static values — no mode switch, no picker,
 * no Open MR switch, because the session works on the MR's branch and pushes to it, and a new branch or an MR of its own would be a second review target.
 *
 * **Open MR when done** is `execute`'s with a branch only, off on every open (spec §5.6). A skill's prompt is its template, with no commit rule for the switch
 * to amend. **Target** is asked with Continue whenever Review before finishing or Open MR is on, opening on the repo's default base: it is the branch the
 * work lands in, so it is the base the review diffs against as well as the MR's target (#567) — a Continue branch cut from another base is changed here
 * before Start rather than reviewed against `origin/HEAD`.
 */
export function JiraBranchSection({
  branch,
  action,
  repo,
  home
}: {
  branch: BranchState;
  action: JiraAction;
  repo: string;
  home: string | null;
}) {
  const { refs, known, ready, draft, edit: set, refusal, offTicket } = branch;

  // The lock is the hook's `locked`, not the action's name: a review SKILL's action is `{ skill }` and its branch is the MR's all the same.
  if (branch.noCheckout) {
    return (
      <div className="sheet-field">
        <span className="set-name">Branch</span>
        <div className="jira-branch-line">
          <span className="sheet-static">No checkout — posts the review trigger only</span>
        </div>
      </div>
    );
  }
  if (branch.locked || action === 'review') {
    return (
      <div className="sheet-field">
        <span className="set-name">Branch</span>
        <div className="jira-branch-line">
          <span className="sheet-static">Continue</span>
          <span className="sheet-static" title={draft.continueBranch}>
            {draft.continueBranch}
          </span>
        </div>
        {!ready && <div className="sheet-note">{repo === '' ? 'choose a repository first' : 'loading branches…'}</div>}
        {refusal !== null && <div className="sheet-blocked">{refusal.text}</div>}
      </div>
    );
  }

  const modes: { value: BranchDraft['mode']; label: string }[] = [
    { value: 'new', label: 'New' },
    { value: 'continue', label: 'Continue' },
    ...(action === 'execute' ? [] : [{ value: 'none' as const, label: 'No branch' }])
  ];
  const listed = known !== null && known.available ? known : null;
  const names = listed?.branches.map((b) => b.name) ?? [];
  const chosen = listed?.branches.find((b) => b.name === draft.continueBranch) ?? null;
  const unavailable =
    !ready || listed !== null
      ? null
      : refs.status === 'failed'
        ? `branches unavailable — ${displayPath(repo, home)}: ${refs.error instanceof Error ? refs.error.message : String(refs.error)}`
        : known !== null && !known.available
          ? `branches unavailable — ${displayPath(repo, home)} ${known.reason}`
          : null;

  /** A select over the listed names that can also show a value the list lacks — `''` as `choose…`, a stored base the repo no longer has by its name. */
  const withValue = (value: string, options: { value: string; label: string; group?: string }[]) =>
    options.some((o) => o.value === value) ? options : [{ value, label: value === '' ? 'choose…' : value }, ...options];

  const textField = (label: string, value: string, onChange: (v: string) => void, placeholder?: string) => (
    <input className="set-text" type="text" aria-label={label} value={value} placeholder={placeholder} onChange={(e) => onChange(e.target.value)} />
  );

  return (
    <div className="sheet-field">
      <span className="set-name">Branch</span>
      <Segmented<BranchDraft['mode']> label="Branch mode" value={draft.mode} options={modes} onChange={(mode) => set({ mode })} disabled={!ready} />

      {!ready ? (
        <div className="sheet-note">{repo === '' ? 'choose a repository first' : 'loading branches…'}</div>
      ) : unavailable !== null ? (
        <div className="sheet-blocked">{unavailable}</div>
      ) : listed !== null ? (
        <div className="sheet-note">{fetchAgeLine(listed.fetchedAt, Date.now())}</div>
      ) : null}

      {ready && draft.mode === 'continue' && (
        <div className="jira-branch-line">
          {listed !== null ? (
            <BranchPicker
              label="Branch"
              searchLabel="Search branches"
              value={draft.continueBranch}
              onChange={(continueBranch) => set({ continueBranch })}
              branches={listed.branches}
              repo={listed.repo}
            />
          ) : (
            textField('Branch', draft.continueBranch, (continueBranch) => set({ continueBranch }))
          )}
          {/* Where the local copy stands against origin as of the last fetch — the session starts from the local tip, so a stale one is worth a word. */}
          {chosen !== null && (chosen.sync === 'behind' || chosen.sync === 'diverged') && (
            <span className="sheet-static" title={`the local copy against origin/${chosen.name}, as of the last fetch`}>
              {chosen.sync}
            </span>
          )}
        </div>
      )}
      {/* A tree other than the mapped checkout holding the branch is not a refusal: the session enters it (spec §5.3), and the person should know where. */}
      {ready && draft.mode === 'continue' && chosen !== null && chosen.worktree !== null && listed !== null && chosen.worktree !== listed.repo && (
        <div className="sheet-note" title={chosen.worktree}>
          will work in {displayPath(chosen.worktree, home)}
        </div>
      )}
      {/* M7: the card and the modal find a tree by the key its branch carries, so a Continue on `develop` makes one neither shows. Not a refusal — only
          where to find it again. Said once the draft is otherwise sendable, so it never stands beside a refusal's sentence. */}
      {offTicket && refusal === null && <div className="sheet-note">this tree won't show on the card — it's listed under the repo in Setup</div>}

      {ready && draft.mode === 'new' && (
        <div className="sheet-row">
          {/* A `div`, not the `label` its neighbours are: a label wrapping the picker would name its search field `Base` too, the select's own name. */}
          <div className="sheet-field">
            <span className="set-name">Base</span>
            {listed !== null ? (
              <BranchPicker
                label="Base"
                searchLabel="Search base branches"
                value={draft.base}
                onChange={(base) => set({ base })}
                branches={listed.branches}
                repo={listed.repo}
              />
            ) : (
              textField('Base', draft.base, (base) => set({ base }))
            )}
          </div>
          <label className="sheet-field">
            <span className="set-name">Name</span>
            {textField('Name', draft.newBranch, (newBranch) => set({ newBranch }))}
          </label>
        </div>
      )}

      {ready && draft.mode === 'none' && <div className="sheet-note">works in the mapped checkout itself — no branch, no worktree</div>}

      {refusal !== null && (
        <div className="jira-branch-line">
          <div className="sheet-blocked">{refusal.text}</div>
          {refusal.offerContinue && (
            <Chip size={28} variant="flat" onClick={() => set({ mode: 'continue', continueBranch: draft.newBranch })}>
              switch to Continue
            </Chip>
          )}
        </div>
      )}

      {ready && action === 'execute' && draft.mode !== 'none' && (
        <>
          <div className="sheet-check">
            <Switch checked={draft.review} onChange={(review) => set({ review })} label="Review before finishing" />
            <span>review before finishing — review the commit against the ticket, fix what it finds, and only then push or move the ticket</span>
          </div>
          <div className="sheet-check">
            <Switch checked={draft.openMr} onChange={(openMr) => set({ openMr })} label="Open MR when done" />
            <span>open MR when done — push the branch and open one merge request</span>
          </div>
        </>
      )}
      {ready && action === 'execute' && draft.mode === 'continue' && (draft.openMr || draft.review) && (
        <label className="sheet-field">
          <span className="set-name">Target</span>
          {listed !== null ? (
            <Select
              label="Target"
              value={draft.target}
              onChange={(target) => set({ target })}
              options={withValue(draft.target, [{ value: '', label: "the repository's default" }, ...names.map((n) => ({ value: n, label: n }))])}
            />
          ) : (
            textField('Target', draft.target, (target) => set({ target }), "the repository's default")
          )}
        </label>
      )}
    </div>
  );
}

/**
 * A branch `Select` with a search field over it (DESIGN.md §8.6 — `.set-text` and `Select`, the 36 px family). A big repo lists hundreds of `origin/*`
 * branches, and a native picker of that many is a scroll, not a choice; `branchPickerOptions` groups them (`this ticket`, `worktrees`, `local`, `remote`)
 * and narrows them to what the search says. The select stays native for the reason `Select` gives — the platform picker is right on a phone.
 *
 * Searching never changes the choice on its own: the current value stays the select's first option, outside any group, while it does not match — a
 * person who typed and then looked away must not find a different branch picked. `Enter` in the field takes the first match, because that is what a
 * person typing a name and pressing Enter means; with nothing typed there is no match to take, only the whole list, so it picks nothing (#1025). It is
 * swallowed either way, so it never submits the sheet.
 */
function BranchPicker({
  label,
  searchLabel,
  value,
  onChange,
  branches,
  repo
}: {
  label: string;
  searchLabel: string;
  value: string;
  onChange: (v: string) => void;
  branches: readonly JiraRefBranch[];
  repo: string;
}) {
  const [search, setSearch] = useState('');
  const options = branchPickerOptions(branches, repo, search);
  const shown = options.some((o) => o.value === value) ? options : [{ value, label: value === '' ? 'choose…' : value }, ...options];
  return (
    <span className="jira-branch-pick">
      <input
        className="set-text"
        type="search"
        aria-label={searchLabel}
        placeholder={`search ${branches.length} ${branches.length === 1 ? 'branch' : 'branches'}…`}
        value={search}
        onChange={(e) => setSearch(e.target.value)}
        onKeyDown={(e) => {
          if (e.key !== 'Enter') return;
          e.preventDefault();
          if (search.trim() !== '' && options.length > 0) onChange(options[0].value);
        }}
      />
      <Select label={label} value={value} onChange={onChange} options={shown} />
      {search.trim() !== '' && (
        <span className="sheet-static">{options.length === 0 ? 'no branch matches' : `${options.length} of ${branches.length}`}</span>
      )}
    </span>
  );
}
