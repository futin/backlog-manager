import { useCallback, useMemo, useRef, useState } from 'react';

import { writeFailure } from '../lib/agents';
import { useMountedRef } from './useMountedRef';

/** Why the last save is not simply done, for `SettingsNotSaved`. */
export interface SaveError {
  /** The server's own sentence, or one that says nobody knows (`writeFailure`). */
  message: string;
  /** True: the server said no and nothing changed. False: no answer, or a 5xx, so the change may be on the server. */
  refused: boolean;
  /**
   * The value on screen is one the server is known to hold. False while no answer has ever given one (`holdsValue`), from an unanswered save until a read, or a
   * later save's answer, has shown the value, and while another edit is unsettled (`pending`), since that one is drawn over the server's value.
   */
  valueKnown: boolean;
}

/** How two edits of one setting combine while they wait. */
export interface EditShape<E> {
  /** The one edit that does what `older` and then `newer` would. */
  merge: (older: E, newer: E) => E;
  /** Whether `newer` carries every change `older` made, so that a failure of `older` is no news once `newer` is on its way. */
  covers: (newer: E, older: E) => boolean;
}

/** An edit that names only the keys it changes: a later key wins, and an edit covers another when it sets every key that one set. */
export function patchEdit<E extends object>(): EditShape<E> {
  return { merge: (older, newer) => ({ ...older, ...newer }), covers: (newer, older) => Object.keys(older).every((k) => k in newer) };
}

/** An edit that is the whole setting, built on the one before it: the newest wins and covers everything older. */
export function wholeEdit<E>(): EditShape<E> {
  return { merge: (_older, newer) => newer, covers: () => true };
}

export interface SettingSave<E> {
  /** The edits no answer has settled yet, as one, for the hook to draw over the server's value; `null` when there are none. Boxed: `null` is a time zone. */
  pending: { edit: E } | null;
  /** The last failure and the edit it was about. Cleared by the next `save`. */
  failure: (SaveError & { edit: E }) | null;
  /** An unanswered save whose outcome nothing has shown yet. A card that posts its whole config takes no edit while this is true. */
  unsure: boolean;
  /** Never rejects: resolves to `null` once the POST carrying the edit was accepted, else to the message `failure` gets, even after an unmount. */
  save: (edit: E) => Promise<string | null>;
  /** The hook installed a read: the value on screen is the server's again. Call it for every read that lands. */
  readLanded: () => void;
}

/** One POST, sent or still waiting; `done` settles every `save` call that was merged into it. */
interface Post<E> {
  edit: E;
  done: Promise<string | null>;
  resolve: (message: string | null) => void;
}

function newPost<E>(edit: E): Post<E> {
  let resolve!: (message: string | null) => void;
  const done = new Promise<string | null>((r) => (resolve = r));
  return { edit, done, resolve };
}

/**
 * The one home of a settings save (#1024). Five hooks each wrote "post, install the answer, show the refusal" by hand, and a rule learnt in one never reached
 * the others. The hook that calls this keeps its read and its state; the rules of the write are here:
 *
 *  - **One POST at a time.** The server writes in ARRIVAL order, and two POSTs in flight can arrive in either order (#508). Edits made meanwhile are merged into
 *    ONE follow-up, sent the moment the first POST settles, whatever its outcome — after an unmount too, since the person made the edit and saw it on screen.
 *  - **The edit is on screen at once.** `pending` is what no answer has settled. The next edit is built from the value on screen, so without it a second press on
 *    a stepper repeats the first one, and a second change to a whole config drops the first.
 *  - **An answer retires the reads asked before it** (`supersede`): a GET that was out would put the old value back.
 *  - **Only a 4xx is a refusal** (`writeFailure`, `lib/agents.ts`). The server said no, so the edit is dropped and the server's value is back. After any other
 *    failure, a 5xx included, nobody knows whether the write landed, so the setting is read again; "unanswered" below means all of these. A read in the air is
 *    retired first, because it may have been answered before the write arrived. Nothing is posted twice.
 *  - **A failure the follow-up covers says nothing**, because the follow-up carries that change and its own answer is the one that speaks. A patch of another key
 *    does not carry it, so there the failure is shown.
 *
 * `unsure` outlives its message: when the follow-up of an unanswered save is refused, the value on screen is still a guess, and the read is still owed. It is
 * paid once, after the last POST, because a POST that is accepted answers the same question.
 */
export function useSettingSave<E, A>(opts: {
  write: (edit: E) => Promise<A>;
  /** Put the server's answer in state. Called only while mounted, in the same turn as this hook's own state. */
  install: (answer: A) => void;
  supersede: () => void;
  reread: () => Promise<unknown>;
  shape: EditShape<E>;
  /** Some answer, a read's or a save's, has given the hook a value. While false, what the card draws is its own fallback and not the server's. */
  holdsValue: boolean;
}): SettingSave<E> {
  const latest = useRef(opts);
  latest.current = opts;
  const mounted = useMountedRef();

  const [pending, setPending] = useState<{ edit: E } | null>(null);
  const [failed, setFailed] = useState<{ edit: E; message: string; refused: boolean } | null>(null);
  const [unsure, setUnsure] = useState(false);

  // Refs beside the state: `save` and the loop below decide on them between renders.
  const sent = useRef<Post<E> | null>(null);
  const queued = useRef<Post<E> | null>(null);
  const unsureRef = useRef(false);

  const markUnsure = useCallback((next: boolean) => {
    unsureRef.current = next;
    setUnsure(next);
  }, []);

  const showPending = useCallback(() => {
    if (sent.current === null) setPending(null);
    else if (queued.current === null) setPending({ edit: sent.current.edit });
    else setPending({ edit: latest.current.shape.merge(sent.current.edit, queued.current.edit) });
  }, []);

  const drain = useCallback(async () => {
    while (sent.current !== null) {
      const post = sent.current;
      let outcome: { answer: A } | { message: string; refused: boolean };
      try {
        outcome = { answer: await latest.current.write(post.edit) };
      } catch (e) {
        outcome = writeFailure(e);
      }
      const next = queued.current;
      queued.current = null;
      sent.current = next;
      if (mounted.current) {
        if ('answer' in outcome) {
          latest.current.supersede();
          latest.current.install(outcome.answer);
          markUnsure(false);
        } else {
          if (!outcome.refused) {
            latest.current.supersede();
            markUnsure(true);
          }
          if (next === null || !latest.current.shape.covers(next.edit, post.edit)) setFailed({ edit: post.edit, ...outcome });
        }
        showPending();
      }
      post.resolve('answer' in outcome ? null : outcome.message);
    }
    if (unsureRef.current && mounted.current) void latest.current.reread();
  }, [markUnsure, mounted, showPending]);

  const save = useCallback(
    (edit: E): Promise<string | null> => {
      // Cleared before anything waits, so a retry never sits under the last attempt's message.
      setFailed(null);
      let post: Post<E>;
      if (sent.current === null) {
        post = sent.current = newPost(edit);
        void drain();
      } else if (queued.current === null) {
        post = queued.current = newPost(edit);
      } else {
        post = queued.current;
        post.edit = latest.current.shape.merge(post.edit, edit);
      }
      showPending();
      return post.done;
    },
    [drain, showPending]
  );

  const readLanded = useCallback(() => markUnsure(false), [markUnsure]);
  const valueKnown = opts.holdsValue && !unsure && pending === null;
  const failure = useMemo(() => failed && { ...failed, valueKnown }, [failed, valueKnown]);

  return { pending, failure, unsure, save, readLanded };
}
