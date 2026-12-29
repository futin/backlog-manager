import type { AgentAction } from '../../../shared/agent';
import type { AgentDispatchRequest, ExecuteFinish, LaunchSurface, PermissionMode, ReviewConfig } from '../../../shared/types';
import { modelEffortFlags } from './agents';

/**
 * launch-draft.ts — what the Board's launch sheet (`components/board/LaunchSheet.tsx`) sends, as a pure function of what it shows. The sheet holds the picks;
 * the rules for which of them reach `POST /api/agents/dispatch` are here, so a test reads a request body without drawing a sheet, clicking through it and
 * catching the call.
 */

/** The sheet's picks at the moment Launch is pressed. */
export interface LaunchDraft {
  itemPath: string;
  /** The server's own derivation from the plan, echoed back — and re-derived there before anything spawns. */
  action: AgentAction;
  prompt: string;
  permissionMode: PermissionMode;
  /** `''` is the CLI's own default, for both: no key is sent (`modelEffortFlags`). */
  model: string;
  effort: string;
  remoteControl: boolean;
  /** Whether the sheet draws a Finish picker at all: an execute, and a groom on home. */
  hasFinish: boolean;
  finish: ExecuteFinish;
  base: string;
  autoMerge: boolean;
  fix: boolean;
  /** The low-risk switch's stored value, whatever Auto-merge says — `lowRiskArmed` decides what it is worth. */
  lowRisk: boolean;
  /** `reviewOverride`'s answer: `{}` unless an execute's PR pick differs from Settings or goes to another machine. */
  reviewer: { review?: ReviewConfig };
  /** `useRunOn`'s: the picked machine, or `{}` for home. */
  machine: { machine?: string };
  /** The Open in pick, or `null` when that control was not drawn. */
  surface: LaunchSurface | null;
}

/**
 * Whether "auto-merge if low-risk" applies: an execute's alone (a groom has no low-risk path and the server 400s `true` there), and only while the explicit
 * auto-merge is off, which wins whatever the stored value is. One rule for the request and for the clause line that previews it.
 */
export function lowRiskArmed(draft: Pick<LaunchDraft, 'action' | 'autoMerge' | 'lowRisk'>): boolean {
  return draft.action === 'execute' && !draft.autoMerge && draft.lowRisk;
}

/**
 * The request body.
 *
 * - `action` makes a stale sheet fail loudly ("this item's next step is groom") instead of quietly doing the wrong work.
 * - An execute, and a groom on home, always name their finish, even untouched — the server appends the closing clause from it, so an absent key would read as
 *   in-place whatever the sheet showed. `base`, `autoMerge` and `fix` ride only under PR: a base or a toggle picked and then abandoned must not reach an
 *   in-place launch, which the server refuses; under PR `autoMerge` and `fix` are always present (and, for an execute, `lowRiskAutoMerge`), and `fix` is sent
 *   as `autoMerge && fix` so a fix the server would refuse cannot leave the sheet. A remote groom and a capture send none of the five keys: the server 400s a
 *   finish on either, and a remote groom's clause is always the commit rule.
 * - Only a remote pick names its machine, and only a sheet that drew Open in names its surface: a launch that was offered neither choice sends the body it
 *   sent before either control existed.
 */
export function buildDispatchRequest(draft: LaunchDraft): AgentDispatchRequest {
  const { itemPath, action, prompt, permissionMode, model, effort, remoteControl, hasFinish, finish, base, autoMerge, fix, reviewer, machine, surface } = draft;
  const underPr = {
    base,
    autoMerge,
    fix: autoMerge && fix,
    ...(action === 'execute' ? { lowRiskAutoMerge: lowRiskArmed(draft) } : {}),
    ...reviewer
  };
  return {
    itemPath,
    action,
    prompt,
    permissionMode,
    // Spread, not `model: model || undefined` — see `modelEffortFlags`.
    ...modelEffortFlags(model, effort),
    remoteControl,
    ...(hasFinish ? { finish, ...(finish === 'pr' ? underPr : {}) } : {}),
    ...machine,
    ...(surface === null ? {} : { surface })
  };
}
