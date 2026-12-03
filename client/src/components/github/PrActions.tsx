import { useEffect, useId, useRef, useState } from 'react';

import { PrSubLines } from './PrSubLines';
import { Chip } from '../ui/Chip';
import { Glyph, type GlyphName } from '../ui/Glyphs';
import { GlyphTile, type GlyphTileTone } from '../ui/GlyphTile';
import { Popover } from '../ui/Popover';
import { SplitChip } from '../ui/SplitChip';
import { mergeMenuRows, nextMove, type MergeMenuRow, type NextMoveKind, type NextMoveState } from '../../lib/pr-track';
import { resolveBlock } from '../../lib/pr-resolve';
import { defaultMethod, prKey, type PrOutcome } from '../../lib/prs';
import { setAutoMerge, updateBranch } from '../../lib/prs-api';
import type { DispatchGate } from '../../../../shared/agent';
import type { MergeMethod, PrAutoMergeRequest, PrRepoView, PrResolveState, PrWriteResult, PullRequestRow } from '../../../../shared/types';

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
 * GitHub would refuse, `Auto-merge` while checks run, and otherwise `Merge`. The visible word is always the move's label and the accessible name is
 * `<label> #n`, so the half says what a press does. It is ink only when the move says so (`Merge` on a PR whose Merge cell is `go`) and outline otherwise.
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
 * `blockedText` (Matrix's, until Task 10 retires that layout) prints the reason in place of the word, for a layout with the room.
 *
 * **The chevron opens `Merge menu`, a `Popover` composer** — `mergeMenuRows`' rows, each a plain button with a tile: one row per allowed merge method (or one
 * `Merge` row), a rule, then `Enable` / `Disable auto-merge`, `Update branch` and — where a resolve session could ever start — `Resolve conflicts`. That last
 * row follows `.claude/rules/board.md`'s hidden-versus-disabled split: an environment-level block (`gate` `null` while the agents status is unknown, or
 * `hidden`) leaves it out entirely, while every per-PR reason (`resolveBlock`) keeps it, disabled and saying why. A blocked row is `aria-disabled` and its
 * sub-line IS the reason, pointed at by `aria-describedby`, so the menu says what the half does without a tooltip. The ticked row — the one that does what the
 * main half does — carries an `aria-hidden` tick and the at-rest ground. Focus lands on the first enabled row when the menu opens; Escape (the Popover's) and a
 * pick both hand it back to the chevron. The first method row's tile is the one green mark: it is what the main half merges with.
 *
 * **Merge merges.** The main half and a method row call `onMerge` with a method — the main half with the repo's default, a row with its own — and the page
 * runs the merge at once (spec §4.3) — no Confirm: the method is the question, and the split or the row already named it. Auto-merge and Update do not ask: arming is undone by the same action, and an
 * update-branch is GitHub merging base into head, which the next push or merge simply includes. Arming uses the repo's default method, leaving `method` out of
 * the request entirely when the repo allows none.
 *
 * **The sub-lines are the row's.** `PrRow` draws the why-line, resolve line and outcome line under the whole row (`PrSubLines`) and passes `lines={false}`;
 * the default draws why and resolve under the strip for a layout with no row of its own (the Matrix expansion), whose foot draws the outcome.
 *
 * **In flight.** `busy` is the page's in-flight set (`PrLayoutProps.inFlight`) and nothing else: this component keeps no busy state of its own, because a strip
 * that unmounts (a filter, a collapse, a layout switch) would forget it. The write and its outcome are the page's too (`onWrite`), so an outcome outlives a row
 * the re-read removed.
 */
export function PrActions({
  repo,
  pr,
  updating,
  outcome,
  busy,
  onMerge,
  onWrite,
  warning,
  gate,
  resolveState,
  onResolve,
  merging = false,
  lines = true,
  omitUpdatingReason = false,
  blockedText = false
}: {
  repo: PrRepoView;
  pr: PullRequestRow;
  /** The page's word that an update-branch of this PR is still landing — `nextMove` and `updateBlock` read it. */
  updating: boolean;
  /** This PR's last outcome, for the why-line: an `updating` outcome already says `updating…`, so the why-line does not. */
  outcome: PrOutcome | undefined;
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
  /** Draw the why-line and resolve line under the strip. `PrRow` turns it off and draws the whole stack under the row instead. */
  lines?: boolean;
  /** Leave `updating…` off the why-line, for a layout that already prints it beside the row (Matrix's Base cell). */
  omitUpdatingReason?: boolean;
  /** A blocked main half reads its reason instead of its word, for a layout that has the room. */
  blockedText?: boolean;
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

  /* The first enabled row takes focus when the menu opens, so a keyboard reader lands inside it and Escape (Popover's) can hand focus back to the chevron. */
  useEffect(() => {
    if (open) menuRef.current?.querySelector<HTMLElement>('button:not([aria-disabled="true"])')?.focus();
  }, [open]);

  const arm = (): void => {
    const target = { repo: repo.repo, number: pr.number };
    const method = defaultMethod(repo.methods);
    // Built rather than spread with `method: method ?? undefined`, so a repo that allows no method sends a request with no `method` key at all — what the
    // server's request shape says, rather than relying on the serializer to drop an `undefined`.
    const body: PrAutoMergeRequest = armed ? { ...target, enable: false } : method === null ? { ...target, enable: true } : { ...target, enable: true, method };
    void onWrite(() => setAutoMerge(body));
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
  // methods, auto-merge, Update and Resolve are neutral, so the default reads first and the reversible actions recede.
  const firstMerge = rows.findIndex(isMergeRow);
  const lastMerge = rows.reduce((last, row, i) => (isMergeRow(row) ? i : last), -1);
  const toneOf = (i: number): GlyphTileTone => (i === firstMerge ? 'green' : 'neutral');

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
            {move.block !== null && blockedText ? move.block : move.label}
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
                      onClick={() => {
                        // The other half of `aria-disabled`: a click on a control that is only labelled disabled still arrives, so this makes it inert.
                        if (row.block !== null) return;
                        close();
                        moreRef.current?.focus();
                        actOf(row)();
                      }}
                    >
                      <GlyphTile glyph={rowGlyph(row.id)} tone={toneOf(i)} size={28} />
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
      {lines && (
        <PrSubLines
          repo={repo}
          pr={pr}
          updating={updating}
          outcome={outcome}
          resolveState={resolveState}
          withOutcome={false}
          omitUpdatingReason={omitUpdatingReason}
        />
      )}
    </div>
  );
}
