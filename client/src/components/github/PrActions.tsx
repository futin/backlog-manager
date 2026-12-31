import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';

import { Chip } from '../ui/Chip';
import { Glyph, type GlyphName } from '../ui/Glyphs';
import { GlyphTile, type GlyphTileTone } from '../ui/GlyphTile';
import { Popover } from '../ui/Popover';
import { SplitChip } from '../ui/SplitChip';
import { mergeMenuRows, nextMove, type MergeMenuRow, type NextMoveKind, type NextMoveState } from '../../lib/pr-track';
import { resolveBlock } from '../../lib/pr-resolve';
import { defaultMethod, prKey } from '../../lib/prs';
import { setAutoMerge, updateBranch } from '../../lib/prs-api';
import type { DispatchGate } from '../../../../shared/agent';
import type { MergeMethod, PrRepoView, PrResolveState, PrWriteResult, PullRequestRow } from '../../../../shared/types';

/** The main half's mark per move: a merge-shaped move draws the merge glyph, arming the clock, updating the up arrow, a resolve the robot (the menu's own). */
const MOVE_GLYPH: Record<NextMoveKind, GlyphName> = {
  merge: 'merge',
  blocked: 'merge',
  merging: 'merge',
  arm: 'clock',
  disarm: 'clock',
  update: 'up',
  updating: 'up',
  resolve: 'robot',
  resolving: 'robot'
};

/** A menu row's tile mark, by the row's family: every merge-method row is a merge, so the three method rows read as one group. */
function rowGlyph(id: MergeMenuRow['id']): GlyphName {
  if (id === 'auto-merge') return 'clock';
  if (id === 'update') return 'up';
  if (id === 'resolve') return 'robot';
  return 'merge';
}

const isMergeRow = (row: MergeMenuRow): boolean => row.id === 'merge' || row.id.startsWith('merge:');

/**
 * The one key strip every GitHub › PRs layout draws beside a pull request (.claude/DESIGN.md §8.11, "The key strip" and "Actions and their reasons"; spec
 * `2026-12-02-prs-track-redesign-design.md` §4.2, mock `F-Kept.dc.html`): the next-move split and an icon link out to GitHub, on every PR in every layout. A
 * person who has learned the strip on one row has learned it on all of them, so which actions a PR offers is not this component's call: an action that cannot
 * be used stays in its place, marked, and says why.
 *
 * **The main half is `nextMove`'s answer** (`lib/pr-track.ts`), the one derivation every layout shares: `Merging…`, `Resolving…` and `Updating…` while
 * something is already moving the PR, `Auto-merge on` once armed, `Update` on a behind PR, `Resolve` on a conflicting one a session could fix, `Blocked` when
 * GitHub would refuse or checks fail, `Auto-merge` while checks run, and otherwise `Merge`. The visible word is always the move's label and the accessible name
 * is `<label> #n`, so the half says what a press does. It is ink only when the move says so (`Merge` on a PR whose Merge cell is `go`) and outline otherwise,
 * so a PR with a problem has no bright key and the eye lands on its cells.
 *
 * **A busy move disables the whole split.** `Merging…`, `Resolving…` and `Updating…` are moves already under way, and the mock draws them as the split's
 * off state (`.split.off`): `disabled` on both halves, the wrapper dimmed (`data-busy`), the menu closed. A press could only start a second write against a
 * head the first may already have moved, and every menu row is one of those. The page's `busy` (a write of this PR in flight) does the same, without the dim:
 * it is momentary and says nothing worth reading.
 *
 * **A blocked half is `aria-disabled`, never `disabled`.** `disabled` drops a button from the tab order and so out of a screen reader's reach, and every reason
 * here is a specific, fixable thing (`sync off`, `checks failing`). So the half keeps its focus (`SplitChip`'s `mainBlockedBy`), a click is swallowed, it is
 * drawn dashed, and its reason is its `title` and the text of a visually hidden sibling span its `aria-describedby` points at (a tooltip cannot be read on a
 * phone or announced reliably; a child of the button would become part of its name). An armed PR on a sync-off repo is the one half whose NAME and look
 * disagree on purpose: it still reads `Auto-merge on`, because that is what it is, and is dashed, because `sync off` stops a disarm like every write.
 *
 * **The chevron opens `Merge menu`, a `Popover` composer** — `mergeMenuRows`' rows, each a plain button with a tile: one row per allowed merge method (or one
 * `Merge` row), a rule, then `Enable` / `Disable auto-merge`, `Update branch` and — where a resolve session could ever start — `Resolve conflicts`. That last
 * row follows `.claude/rules/board.md`'s hidden-versus-disabled split: an environment-level block (`gate` `null` while the agents status is unknown, or
 * `hidden`) leaves it out entirely, while every per-PR reason (`resolveBlock`) keeps it, disabled and saying why. A blocked row is `aria-disabled` and its
 * sub-line IS the reason, pointed at by `aria-describedby`, so the menu says what the half does without a tooltip. The ticked row — the one that does what the
 * main half does — carries an `aria-hidden` tick and the at-rest ground. Focus lands on the first enabled row that is not an override when the menu opens;
 * Escape (the Popover's) and a pick both hand it back to the chevron. The first method row's tile is the one green mark: it is what the main half merges with.
 *
 * **A red PR GitHub would still merge can be merged from the menu, and only from there** (`canOverrideChecks`). The half stays `Blocked`; the merge rows come
 * back live as `… anyway`, each with a red tile and a line that says what fails. Opening the menu and picking the row are the two deliberate steps, so there is
 * no Confirm, and that is why the menu never opens ON such a row: Enter twice on the chevron would then merge a red PR. Where the override rows are the only
 * live ones, focus takes the first blocked row, which can hold it and does nothing — `Confirm`'s rule, the safe answer holds the focus. A poll that turns
 * the rows into overrides under an open menu closes it, for the same reason.
 *
 * **Merge merges.** The main half and a method row call `onMerge` with a method — the main half with the repo's default, a row with its own — and the page
 * runs the merge at once (spec §4.3) — no Confirm: the method is the question, and the split or the row already named it. Auto-merge and Update do not ask: arming is undone by the same action, and an
 * update-branch is GitHub merging base into head, which the next push or merge simply includes. Arming uses the repo's default method; a repo
 * that allows none cannot be armed (`autoMergeBlock`), since the server refuses an enable without a `method` — disarming there still works.
 *
 * **The sub-lines are the row's.** `PrRow` draws the why-line, resolve line and outcome line under the whole row (`PrSubLines`); the strip draws none, so
 * no layout can stack a reason twice.
 *
 * **In flight.** `busy` is the page's in-flight set (`PrLayoutProps.inFlight`) and nothing else: this component keeps no busy state of its own, because a strip
 * that unmounts (a filter, a collapse, a layout switch) would forget it. The write and its outcome are the page's too (`onWrite`), so an outcome outlives a row
 * the re-read removed.
 */
export function PrActions({
  repo,
  pr,
  updating,
  busy,
  onMerge,
  onWrite,
  warning,
  gate,
  resolveState,
  onResolve,
  merging = false
}: {
  repo: PrRepoView;
  pr: PullRequestRow;
  /** The page's word that an update-branch of this PR is still landing — `nextMove` and `updateBlock` read it. */
  updating: boolean;
  /** A write of this PR is in flight (the page's `inFlight`). */
  busy: boolean;
  /** A merge was picked, with the method it merges with: the page decides what happens next. */
  onMerge: (method: MergeMethod) => void;
  /** Runs one write for this PR and resolves once its outcome is recorded and the page has re-read. Never rejects. */
  onWrite: (call: () => Promise<PrWriteResult>) => Promise<void>;
  /** `prRunWarning`'s text for this PR, or `null`: the last of `resolveBlock`'s reasons, passed in because it needs the run context the strip does not hold. */
  warning: string | null;
  /** The repo's resolve dispatch gate (`resolveGateFor`): `null` or `hidden` draws no Resolve conflicts row; `disabled` and `enabled` draw it. */
  gate: DispatchGate | null;
  /** This PR's resolve state, for the row's reason and the resolve line; `undefined` when no session ever touched it. */
  resolveState: PrResolveState | undefined;
  /** `Resolve conflicts` (or the `Resolve` half) was picked: the page starts the session. */
  onResolve: () => void;
  /** A merge of this PR is in flight (the page's `merging` set): the split reads `Merging…`, disabled. */
  merging?: boolean;
}) {
  const ids = useId();
  const [open, setOpen] = useState(false);
  const moreRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const armed = pr.autoMerge !== null;

  // Hidden, not disabled, on an environment-level block (see the header): the gate decides whether the Resolve row exists, and `resolveBlock` is read only
  // where it does — a reason for a row that is not drawn would steer `nextMove` with a fact the page never shows.
  const gateShown = gate !== null && gate.control !== 'hidden';
  const state: NextMoveState = {
    merging,
    resolveLive: resolveState?.live != null,
    updating,
    resolveGate: gateShown ? 'shown' : 'hidden',
    resolveBlock: gateShown ? resolveBlock(pr, repo, gate, resolveState, warning) : null
  };
  const move = nextMove(pr, repo, state);
  const rows = mergeMenuRows(pr, repo, move, state);
  const off = busy || move.busy;

  /* A write of this PR started, or a move is under way: the menu's rows could send a head SHA the write may already have moved. */
  useEffect(() => {
    if (off) setOpen(false);
  }, [off]);

  /* A poll turned the merge rows into overrides while the menu was open. The focus below is chosen once, on open, so it may rest on a row that just became
     `… anyway`, and the next Enter would merge a red PR. Close instead: opening the menu again is the first of the two deliberate steps. The chevron takes the
     focus back while the panel is still mounted, as Escape does. A layout effect, so no key press can land between the new rows and the close. */
  const overriding = rows.some((row) => row.override);
  useLayoutEffect(() => {
    if (!overriding) return;
    if (menuRef.current?.contains(document.activeElement)) moreRef.current?.focus();
    setOpen(false);
  }, [overriding]);

  /* The first enabled row takes focus when the menu opens, so a keyboard reader lands inside it and Escape (Popover's) can hand focus back to the chevron. An
     override row is passed over, and with nothing else live the first blocked row takes it instead: a second Enter must never merge a red PR (see the header). */
  useEffect(() => {
    if (!open) return;
    const menu = menuRef.current;
    const safe = menu?.querySelector<HTMLElement>('button:not([aria-disabled="true"]):not([data-override])');
    (safe ?? menu?.querySelector<HTMLElement>('button[aria-disabled="true"]'))?.focus();
  }, [open]);

  const arm = (): void => {
    const target = { repo: repo.repo, number: pr.number };
    if (armed) {
      void onWrite(() => setAutoMerge({ ...target, enable: false }));
      return;
    }
    // `autoMergeBlock` disables the row on a repo with no method, so this is never null here; the guard keeps a future reorder from sending an enable the
    // server answers with a 400, as `onMain`'s does for a merge.
    const method = defaultMethod(repo.methods);
    if (method !== null) void onWrite(() => setAutoMerge({ ...target, enable: true, method }));
  };
  const update = (): void => void onWrite(() => updateBranch({ repo: repo.repo, number: pr.number, headSha: pr.headSha }));

  const onMain = (): void => {
    if (move.kind === 'merge') {
      // `nextMove` reads `merge` only when `mergeBlock` is null, and `mergeBlock` blocks a repo with no method, so this is never null here; the guard keeps
      // a future reorder from sending a merge without one.
      const method = defaultMethod(repo.methods);
      if (method !== null) onMerge(method);
    } else if (move.kind === 'arm' || move.kind === 'disarm') arm();
    else if (move.kind === 'update') update();
    else if (move.kind === 'resolve') onResolve();
  };

  const actOf = (row: MergeMenuRow): (() => void) => {
    if (row.id === 'auto-merge') return arm;
    if (row.id === 'update') return update;
    if (row.id === 'resolve') return onResolve;
    return () => {
      if (row.method !== undefined) onMerge(row.method);
    };
  };
  // `tone` is the mock's tile ground (`.tile` / `.tile.g`): the first merge row — the method the main half merges with — is the one green mark; the other
  // methods, auto-merge, Update and Resolve are neutral, so the default reads first and the reversible actions recede. An override row is red whichever its
  // place: green would call merging past failing checks the expected move.
  const firstMerge = rows.findIndex(isMergeRow);
  const lastMerge = rows.reduce((last, row, i) => (isMergeRow(row) ? i : last), -1);
  const toneOf = (row: MergeMenuRow, i: number): GlyphTileTone => (row.override ? 'red' : i === firstMerge ? 'green' : 'neutral');

  const mainId = `${ids}-main`;
  const close = (): void => setOpen(false);

  return (
    <div className="prs-keys-side" data-testid={`pr-keys-${prKey(repo.repo, pr.number)}`}>
      <div className="prs-keys">
        <span className="prs-keys-merge" data-busy={move.busy ? '' : undefined}>
          <SplitChip
            label={`${move.label} #${pr.number}`}
            labelMore={`Merge options for #${pr.number}`}
            // A blocked half wears the dashed skin ALONE: `.ui-split-outline` sits after `.ui-split-dashed` in the primitives block at equal specificity, so
            // passing both drew a solid border and ink text on `Blocked` (ui-verify D4, 2026-11-05). `ink` is SplitChip's no-skin value, not a filled pill
            // here — every ink rule is `:not(.ui-split-dashed)`.
            variant={move.block !== null || move.ink ? 'ink' : 'outline'}
            dashed={move.block !== null}
            mainBlockedBy={move.block === null ? undefined : mainId}
            title={move.block ?? undefined}
            icon={<Glyph name={MOVE_GLYPH[move.kind]} />}
            disabled={off}
            onMain={onMain}
            onMore={() => setOpen((o) => !o)}
            open={open}
            moreRef={moreRef}
          >
            {move.label}
          </SplitChip>
          {open && !off && (
            <Popover label="Merge menu" width={280} anchor={moreRef} onClose={close}>
              <div ref={menuRef} className="prs-keys-rows">
                {rows.map((row, i) => {
                  const rowId = `${ids}-${row.id.replace(':', '-')}`;
                  const button = (
                    <button
                      key={row.id}
                      type="button"
                      // The ticked row rests on the `--strip-hi` ground — the mock's `.mi.on` — which every other row only takes on hover. `mergeMenuRows` never
                      // ticks a blocked row, so the ground and the tick cannot drift apart.
                      className={row.ticked ? 'prs-keys-row prs-keys-row-on' : 'prs-keys-row'}
                      aria-labelledby={`${rowId}-label`}
                      aria-describedby={`${rowId}-sub`}
                      aria-disabled={row.block === null ? undefined : 'true'}
                      data-override={row.override ? '' : undefined}
                      onClick={() => {
                        // The other half of `aria-disabled`: a click on a control that is only labelled disabled still arrives, so this makes it inert.
                        if (row.block !== null) return;
                        close();
                        moreRef.current?.focus();
                        actOf(row)();
                      }}
                    >
                      <GlyphTile glyph={rowGlyph(row.id)} tone={toneOf(row, i)} size={28} />
                      <span className="prs-keys-text">
                        <span id={`${rowId}-label`} className="prs-keys-label">
                          {row.label}
                        </span>
                        <span id={`${rowId}-sub`} className="prs-keys-sub">
                          {row.block ?? row.line}
                        </span>
                      </span>
                      {row.ticked && (
                        <span className="prs-keys-tick" aria-hidden="true">
                          <Glyph name="tick" />
                        </span>
                      )}
                    </button>
                  );
                  // The mock's `.sep`: one rule after the last merge row, so the ways to merge read as one group and the rest as another. Decoration only.
                  return i === lastMerge && i < rows.length - 1 ? [button, <span key="sep" className="prs-keys-sep" aria-hidden="true" />] : button;
                })}
              </div>
            </Popover>
          )}
        </span>
        <Chip as="a" size={28} href={pr.url} aria-label={`Open #${pr.number} on GitHub`} title={`Open #${pr.number} on GitHub`}>
          <Glyph name="external" />
        </Chip>
      </div>
      {/* A sibling of the strip, not a child of the half: inside a button the reason would become part of its accessible name, and a half named `Blocked #5
          checks failing` is not a half called Blocked #5. Visually hidden, because the visible copy is the why-line's job and it says only what the row does not. */}
      {move.block !== null && (
        <span id={mainId} className="sr-only">
          {move.block}
        </span>
      )}
    </div>
  );
}
