import { useState } from 'react';

import { BODY_HASH_HEADER } from '../../../shared/types';
import type { BacklogItem } from '../../../shared/types';
import { sendGet } from '../lib/http';
import { useFetched } from './useFetched';

interface ReadBody {
  text: string;
  /** The server's sha256 of `text` (`BODY_HASH_HEADER`), or `null` when the answer named none — absent or blank, which the write route refuses. */
  hash: string | null;
}

export interface ItemBody {
  /** The text to draw, or `null` while this item's first read is out or has failed. */
  body: string | null;
  /** The name of `body`, for an approval to send back. `null` with no text, and for a text that came without one: neither can be approved by the board. */
  hash: string | null;
  /** The first read failed: there is no text at all. */
  failed: boolean;
  /** The text on screen is not the one this modal opened with. Stays until another item is opened. */
  changed: boolean;
  /** The item moved and the read that would show its text failed, so the text on screen is the older one. */
  outdated: boolean;
  /** Read the same item once more. The only way back from a failed read while the item itself stays still. */
  readAgain: () => void;
}

/**
 * The item modal's body, read again whenever the item moves (#884).
 *
 * It used to be read once per path. For a tracker item that made the modal contradict itself: the line above the body ages the last poll, so a plan re-groomed
 * on GitHub while the modal was open read as polled seconds ago over text from the poll before. `updated` is GitHub's own stamp for the issue, so a new one
 * is what says there may be a new body.
 *
 * "May", because a label or a claim's heartbeat moves the stamp too, every poll while a session works the item. So the text already read stays on screen until
 * the new one is there, and `changed` compares the TEXT and not the stamp: a modal that blinked, or cried wolf, on every heartbeat would be the worse bug.
 *
 * Another item's text is never held over: `held` counts for its own path only, so opening a second item reads as loading on that very render, as it did when
 * `useFetched` was keyed by the path alone.
 *
 * A failed read is not retried by itself: the key only moves with the item, and an issue waiting for its plan to be approved can sit still for days. That used
 * to cost a person the text; now it would cost them the approval too, which needs the text on screen (`PlanApprove`). So `readAgain` is the third key.
 */
export function useItemBody(item: Pick<BacklogItem, 'path' | 'updated'>): ItemBody {
  const { path, updated } = item;
  const [attempt, setAttempt] = useState(0);
  // A non-OK answer throws, so it lands as failed.
  const read = useFetched<ReadBody>(
    (signal) =>
      sendGet(
        `/api/items/body?path=${encodeURIComponent(path)}`,
        async (res) => {
          if (!res.ok) throw new Error(String(res.status));
          return { text: await res.text(), hash: res.headers?.get(BODY_HASH_HEADER) || null };
        },
        signal
      ),
    [path, updated, attempt]
  );

  const [held, setHeld] = useState<{ path: string; read: ReadBody; changed: boolean } | null>(null);
  const own = held !== null && held.path === path ? held : null;
  // Adopted during render rather than in an effect, so no frame draws the old text once the new one is known.
  if (read.value !== null && own?.read !== read.value) {
    setHeld({ path, read: read.value, changed: own !== null && (own.changed || own.read.text !== read.value.text) });
  }

  return {
    body: own?.read.text ?? null,
    hash: own?.read.hash ?? null,
    failed: own === null && read.status === 'failed',
    changed: own?.changed ?? false,
    outdated: own !== null && read.status === 'failed',
    readAgain: () => setAttempt((n) => n + 1)
  };
}
