import { useState } from 'react';

import { useAction } from '../../hooks/useAction';
import type { GroomGroups } from '../../hooks/useGroomGroups';
import { sessionUrl } from '../../lib/agents';
import { groomWarning } from '../../lib/groom-draft';
import { countIn, finishNote, groupLine, groupLinkBase, stopQuestion } from '../../lib/groom-groups';
import type { ProjectHues } from '../../lib/project-hue';
import { projectName } from '../../lib/project-label';
import { Chip } from '../ui/Chip';
import { Confirm } from '../ui/Confirm';
import { Dot } from '../ui/Dot';
import type { DashboardsView, GroomGroup, ProjectSummary } from '../../../../shared/types';

type Presses = Pick<GroomGroups, 'stop' | 'dismiss' | 'finish'>;

/** What the last Answer and finish on a group said. It carries its project because the group it belongs to can be gone by the time it is drawn. */
interface Note {
  project: string;
  text: string;
}

/**
 * GroomGroupLines — one line per groom group, between the band and the columns (.claude/DESIGN.md §8.3): how far it is, its session, and Stop, or once it has
 * ended Dismiss and Answer and finish.
 *
 * `project` is the picked one, or null on an unfiltered board, where a line names whose it is. The caller hands in every group; what this page draws is cut
 * here, by the projects of its source, so a files group never shows on the GitHub board.
 *
 * A finish's note is kept here and not on the line: the server drops a group whose left items all moved to the new one, and the note naming what was left out
 * would go with it before anybody read it.
 */
export function GroomGroupLines({
  groups,
  presses,
  project,
  projects,
  hues,
  dashboards,
  linkBase,
  onStopped
}: {
  groups: readonly GroomGroup[];
  presses: Presses;
  project: string | null;
  projects: readonly ProjectSummary[];
  hues: ProjectHues;
  dashboards: DashboardsView | null;
  linkBase: string;
  /** The board's re-read of its items: a stop can release a claim, and the card should say so with the line. */
  onStopped: () => void;
}) {
  const [notes, setNotes] = useState<ReadonlyMap<string, Note>>(new Map());
  const setNote = (id: string, note: Note | null): void =>
    setNotes((held) => {
      const next = new Map(held);
      if (note === null) next.delete(id);
      else next.set(id, note);
      return next;
    });

  const here = (path: string): boolean => (project === null ? projects.some((p) => p.path === path) : path === project);
  const drawn = groups.filter((g) => here(g.project));
  const orphans = [...notes].filter(([id, note]) => here(note.project) && !drawn.some((g) => g.id === id));
  if (drawn.length === 0 && orphans.length === 0) return null;

  const nameOf = (path: string): string | null => (project === null ? projectName(projects, path) : null);
  return (
    <div className="groom-lines" data-testid="groom-lines">
      {orphans.map(([id, note]) => (
        <div key={id} className="groom-line">
          <ProjectLabel name={nameOf(note.project)} hues={hues} />
          <FinishNote text={note.text} onClear={() => setNote(id, null)} />
        </div>
      ))}
      {drawn.map((group) => (
        <GroomLine
          key={group.id}
          group={group}
          presses={presses}
          name={nameOf(group.project)}
          hues={hues}
          files={projects.find((p) => p.path === group.project)?.source !== 'github'}
          sessionBase={groupLinkBase(group, dashboards, linkBase)}
          note={notes.get(group.id)?.text ?? null}
          onNote={(text) => setNote(group.id, text === null ? null : { project: group.project, text })}
          onStopped={onStopped}
        />
      ))}
    </div>
  );
}

function GroomLine({
  group,
  presses,
  name,
  hues,
  files,
  sessionBase,
  note,
  onNote,
  onStopped
}: {
  group: GroomGroup;
  presses: Presses;
  name: string | null;
  hues: ProjectHues;
  files: boolean;
  sessionBase: string | null;
  note: string | null;
  onNote: (text: string | null) => void;
  onStopped: () => void;
}) {
  const [asking, setAsking] = useState(false);
  const { busy, error, run } = useAction();
  const running = group.phase === 'running';
  const left = group.phase === 'ended' ? countIn(group, 'left') : 0;
  const warning = groomWarning(left);
  // The first phrase carries the weight: it says what this line is, and the counts after it are the detail.
  const [head, ...rest] = groupLine(group).split(' · ');

  const stop = (): void => {
    setAsking(false);
    run(() => presses.stop(group.id), { onSuccess: onStopped });
  };

  return (
    <div className="groom-line" data-testid="groom-line" data-phase={group.phase}>
      <ProjectLabel name={name} hues={hues} />
      <div className="groom-line-words">
        <span data-testid="groom-line-text">
          <b>{head}</b>
          {rest.map((part) => ` · ${part}`).join('')}
        </span>
        {group.stamped.length > 0 && (
          <span className="groom-line-sub">
            {group.stamped.length === 1 ? 'one item still carries its started: stamp' : `${group.stamped.length} items still carry their started: stamp`}, clear with{' '}
            {group.stamped.map((id) => (
              <code key={id}>backlog.mjs stop {id} --abandon</code>
            ))}
          </span>
        )}
        {error !== null && <span className="run-controls-error">{error}</span>}
      </div>
      <div className="groom-line-controls">
        {group.sessionId !== null && sessionBase !== null && (
          <Chip as="a" size={28} variant={running ? 'outline' : 'flat'} href={sessionUrl(sessionBase, group.sessionId)}>
            open session
          </Chip>
        )}
        {running &&
          (asking ? (
            <Confirm
              label="confirm stop"
              testId="groom-stop-confirm"
              acceptLabel="Stop"
              dismissLabel="Keep grooming"
              onAccept={stop}
              onDismiss={() => setAsking(false)}
            >
              {stopQuestion(group, files)}
            </Confirm>
          ) : (
            <Chip size={28} disabled={busy} onClick={() => setAsking(true)}>
              stop
            </Chip>
          ))}
        {!running && (
          <Chip size={28} variant="flat" disabled={busy} onClick={() => run(() => presses.dismiss(group.id), { onSuccess: () => onNote(null) })}>
            dismiss
          </Chip>
        )}
        {note !== null ? (
          <FinishNote text={note} onClear={() => onNote(null)} />
        ) : (
          left > 0 && (
            <>
              {warning !== null && <span className="groom-line-warn">{warning}</span>}
              <Chip
                size={28}
                variant="ink"
                disabled={busy}
                title="starts one session that asks about the left items, then grooms them"
                onClick={() => run(() => presses.finish(group.id), { onSuccess: (result) => onNote(finishNote(result)) })}
              >
                Answer and finish
              </Chip>
            </>
          )
        )}
      </div>
    </div>
  );
}

function ProjectLabel({ name, hues }: { name: string | null; hues: ProjectHues }) {
  if (name === null) return null;
  return (
    <span className="groom-line-project" data-testid="groom-line-project">
      <Dot hue={hues.hueFor(name)} />
      {name}
    </span>
  );
}

function FinishNote({ text, onClear }: { text: string; onClear: () => void }) {
  return (
    <span className="groom-line-note" data-testid="groom-note">
      <span>{text}</span>
      <Chip size={28} variant="flat" onClick={onClear}>
        ok
      </Chip>
    </span>
  );
}
