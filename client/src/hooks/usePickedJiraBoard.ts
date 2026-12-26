import { useMemo } from 'react';

import { JIRA_BOARD_KEY, pickBoard } from '../lib/jira-boards';
import { laneBoard, type JiraLanes } from '../lib/jira-lanes';
import { withMoves, type JiraMove } from '../lib/jira-moves';
import type { JiraBoardStatus, JiraIssue } from '../../../shared/types';
import { useJiraContext } from './JiraContext';
import { useJiraBoard, type JiraBoardState } from './useJiraBoard';
import { usePersistedState } from './usePersistedState';

export interface PickedJiraBoard {
  boards: readonly JiraBoardStatus[];
  /** The stored pick resolved against the live list; `null` while the config is unreadable or no board exists. */
  board: JiraBoardStatus | null;
  /** Why the board list is not known, or `null`. */
  unreadable: string | null;
  /** The status has not answered yet, so an empty `boards` says nothing. */
  pending: boolean;
  pick: (id: string) => void;
  /** The loaded list with every pending move laid over it (`withMoves`) — the one list every reader draws. */
  list: JiraBoardState;
  /** The polled list as the server sent it, no move applied: what `reconcile` compares a move's destination against. */
  raw: readonly JiraIssue[];
  /**
   * The loaded list as parent lanes (parent-lanes spec §1) — the one hierarchy model in the client, built once here so every reader (the Board and its List,
   * the deck's `↳` pills through `parentOf`, the band's parent count, Detail's tree and the Sessions page through `childrenOf`) reads one answer.
   */
  lanes: JiraLanes;
  /** "The list has loaded" — the condition the columns are drawn under, read once so the band and the columns cannot disagree about it. */
  loaded: boolean;
  /** `board` with its `polledAt` advanced to the list's own when that is newer (the two pollers run one interval apart). */
  shown: JiraBoardStatus | null;
}

const NO_BOARDS: readonly JiraBoardStatus[] = [];
/** The Sessions page passes no moves; one shared empty map keeps `withMoves`' memo key stable across its renders. */
const NO_MOVES: ReadonlyMap<string, JiraMove> = new Map();

/**
 * The picked board and its issue list, loaded one way for every Jira page that reads them. Two pages (Board and Sessions) read the ONE stored pick under
 * `JIRA_BOARD_KEY` (spec C4), so they must resolve it, request it and lane it identically — `nudge` (`JiraView`'s write counter) included — or a pick made on
 * one page would show a different board, or a stale list, on the other. The stored value is only a preference: `pickBoard` resolves it against the status's
 * live list on every render, and `useJiraBoard` is handed ONLY the resolved id.
 */
export function usePickedJiraBoard(nudge: number, moves: ReadonlyMap<string, JiraMove> = NO_MOVES): PickedJiraBoard {
  const { config } = useJiraContext();
  const [stored, setStored] = usePersistedState<unknown>(JIRA_BOARD_KEY, null);
  const boards = config.state === 'ready' ? config.boards : NO_BOARDS;
  const unreadable = config.state === 'unreadable' ? config.reason : null;
  const pending = config.state === 'loading';
  // Resolved against the live list every render; `null` while unreadable, so nothing is requested from a board list the server could not read.
  const board = config.state === 'ready' ? pickBoard(stored, boards) : null;
  // The ONLY id a page ever asks the server about (the one stored pick).
  const polled = useJiraBoard(board?.id ?? null, board?.interval ?? null, nudge);
  // Patched BEFORE laneBoard, so a moved card is in its new column everywhere (the lanes, the List, the band's counts, the filters). `withMoves` returns
  // the same array when nothing is patched, so with no move the list and `lanes` keep the reference they had without this layer.
  const issues = useMemo(() => withMoves(polled.issues, moves) as JiraIssue[], [polled.issues, moves]);
  const list = useMemo<JiraBoardState>(() => (issues === polled.issues ? polled : { ...polled, issues }), [polled, issues]);
  const lanes = useMemo(() => laneBoard(issues), [issues]);
  const loaded = !list.loading && !(list.error && list.issues.length === 0);
  const shown: JiraBoardStatus | null =
    board !== null && list.polledAt !== null && newer(list.polledAt, board.polledAt) ? { ...board, polledAt: list.polledAt } : board;
  return { boards, board, unreadable, pending, pick: setStored, list, raw: polled.issues, lanes, loaded, shown };
}

/** Whether stamp `a` is strictly later than `b` (an unparseable or absent `b` loses). */
function newer(a: string, b: string | null): boolean {
  const tb = b === null ? NaN : Date.parse(b);
  return Number.isNaN(tb) || Date.parse(a) > tb;
}
