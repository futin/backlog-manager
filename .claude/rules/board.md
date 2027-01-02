---
paths: ["client/src/**", "shared/agent.ts", "shared/theme.css", "client/index.html", "server/src/security.ts", "server/src/agents/agents.service.ts", "server/src/orchestrator/remote-runs.util.ts", "server/src/agents/watchdog.service.ts", "server/src/orchestrator/watchdog-state.service.ts"]
---

# Rules scoped to these paths: what to do and the file that enforces it — the reason is at that code, or in docs/subsystems/invariants.md for a linked rule

- **A starting entry blocks what a run file blocks, on every surface** (bug-21). Pass `starting` to `runClaimBlock` (`shared/agent.ts`), required, never a `[]`
  default; the block is project-wide. The toolbar Orchestrate control stays, its sheet disabling Execute alone (`executeBlock`, `lib/groom-draft.ts`). `POST
  /api/agents/orchestrate` refuses a starting project with `RUN_IN_PROGRESS_CODE`. `runHoldsItem` takes no `starting`.
- **Escape has one owner, and the topmost dialog is the only one that closes.** No surface binds its own Escape listener (bug-23): a dialog joins through
  `ui/Modal` or `ui/FormSheet`, anything else calls `hooks/useDialogEscape.ts` (`ReleasesDrawer`, `closeOnEscape={false}`). While its write is out, a sheet
  passes `busy` (the Skills editors hold likewise) and a confirm whose guard serves other controls `held`; `test/guards/one-home.test.ts` lists the exceptions.
- **ui-kit draws the version chip and the What's new drawer; this board only maps its tokens and places the chip.** Never restyle a `.uk-*` class or set a
  non-public `--uk-*`; map tokens in `client/src/styles.css`. Nothing may clip the chip's 44 px hit area: `.rail` clips on a phone, and `.rail-foot`'s margins
  keep the overhang inside it. `test/guards/ui-kit-guard.test.ts`, `ui-kit-tokens.test.ts`.
- **The strip's height and the well's gap are one token, `--main-gap`, read by the strip and the Runs page — never a px literal.** Design guard 9
  (`test/guards/design-guards.test.ts`) pins it. `App.tsx` renders the tracker chip in one home chosen by `useNarrow`, never two hidden by CSS.
- **Board-versus-Archive is derived from `updated ?? lastCommit ?? created` and the run payload, never stored.** Use `isStale`/`leavesBoard`
  (`client/src/lib/item-stale.ts`) and `lastTouched` (`item-touched.ts`), the one implementation each, read by both surfaces; `runs` is required, never a `[]`
  default. Never re-decide their rules in a caller.
- **Settings is two pages, the card is the scope, and it is the one page with an in-page switch beside the rail's tree.** Put a product's setting on that
  product's page; never mix browser and host in one card, and have each card state its scope (`components/ui/SettingsRow.tsx`). Runs' and Jira's pages have no
  in-page switch. Every tree is one `RailTree` (`SideRail.tsx`).
- **The Jira section's five pages are switched by the rail's tree, a link threaded down from it, or the address's `ticket` pair, never by an in-page control;
  the section is drawn only when `GET /api/jira` says configured.** Link only through `onOpenJiraPage` (`App.tsx`). `jira` stays in `SECTIONS`; fall only on
  `configured: false`, hold while unknown (`lib/shell-section.ts`).
- **A source row (Files, GitHub) is drawn only while a registered project has that source, and its pages are switched by the rail's tree or a link threaded down
  from it.** `files` and `github` stay in `SECTIONS`; a `null` `drawn` means do not decide. Never write a guessed section to its key, #401
  (`lib/shell-section.ts`).
- **The served build carries a CSP (`server/src/security.ts`); dev does not.** Editing the pre-paint script means updating `THEME_SCRIPT_SHA256`
  (`test/server/csp.test.ts`). Write inline styles through CSSOM, never a `<style>` element or a `style=` attribute in markup.
- **`contentWidth` is stamped before first paint, and the CSP hash travels with the script that stamps it.** Stamp `data-width` in both `client/index.html` and
  `useSettings`, dependency included; release `.wrap` and `.wrap.wide`; update the CSP hash. `test/guards/content-width-style.test.ts`.
- **An environment-level block hides the dispatch control; the per-item ones disable it.** Never turn a hidden one into a disabled button (`dispatchGate`,
  `shared/agent.ts`); the Jira `Run ▾` is the exception. `itemLadderBlock` holds the item ladder's order. `DispatchButton` must not learn `executeHeldBlock`.
  Only a lone visibility block re-asks on click (`GatedChip`). A write callback added to one `ItemModal` mount goes on the other too, save the exceptions
  `test/items/archive.test.tsx` lists.
- **Run ▾ on a Jira card is never hidden for the dashboard's sake: Copy prompt is its second exit, and only Start hides.** Do not hide it on `BM_AGENTS` off to
  match the Board (`components/jira/JiraRunMenu.tsx`). `JiraLaunchSheet` asks `projectDispatchGate` and draws `Start` only on `enabled` or `disabled`; `Copy
  prompt` never waits on the gate.
- **A Jira surface reads the stored settings through `useJiraContext().config`, one of three states, and `data` does not carry them.** Never cast past it
  (`lib/jira-config.ts`). `loading` and `unreadable` draw no "none stored" sentence; `unreadable` offers no write. A surface whose typed draft an unreadable
  poll would unmount reads `useLastReadConfig`. Add a new surface to `test/jira/jira-config-states.test.tsx`.
- **The review button is the MR's, not Run ▾'s: `JiraRunMenu` never offers `review`, and the Delivery tab's next row opens the launch sheet already set.** It is
  per target with an open lead MR, drawn where that row's next step is a review (`components/jira/NextRow.tsx`); `reviewGate` (`ReviewRow.tsx`) is the one
  live-session gate for split, chevron and ghost. No drawn label names the bot (`lib/review-copy.ts`). Dispatch's 409s stay the authority.
- **A crashed run renders as crashed, never as nothing.** Badges, card live strips and `runClaimBlock` stay freshness-based; the Runs page is not:
  `MergedRun.live` is the data authority, `isLive` the presentation gate, its status badges read `runStatusChip` (`lib/run-stage.ts`). A crashed run is a Live
  sheet row (`splitLive`). `crashed` is not a `RunStatus`.
- **`useOrchestratorRuns` polls while any run is `running`, fresh or not** — remote runs and `remoteStarting` entries too, through one coalesced request, never
  a second in flight. `WatchdogMonitor`'s `onRunsStale` is keyed on the watchdog status alone, never on `runs`. The runs route arms the sweeper for a
  terminal-started run; `GET /api/agents/watchdog` must not.
- **The board offers a hand resume exactly when the watchdog will not spawn one — absent a stop request, which suppresses both sides — and that is one function,
  not two agreeing expressions.** `watchdogStoodDown` (`shared/agent.ts`); `failing` stays required. Only `RunControls` offers Resume. A usage hold is not an
  input. Pinned by `test/watchdog/watchdog-coupling.test.tsx`.
- **The launch sheet's model/effort pickers seed from Settings, never the last launch** (`client/src/lib/settings.ts`; `LaunchSheet.tsx`). On the board's own
  sheets permission mode and base have no stored default: the mode starts at `auto`, clamped in render to the picked machine's ceiling, and base at `main`. The
  Jira sheet seeds model and effort from the action's stored pair, else Settings; its permission mode and base have stored defaults of their own
  (`jiraDefaultPermission`, `repoDefaults`).
- **"Queue wait is not work."** Read how long an item took from `itemDurationMs` (`client/src/lib/run-time.ts`), never by subtracting stamps yourself; machine
  time (`runStageTotals`) counts `MACHINE_STAGES` only, so `pending` is never added to a machine-time total.
- **A client poller built on `useCoalescedFetch` never has two of its own requests in flight: its timer is armed by an answer, and a trigger that lands
  mid-flight folds into one follow-up (`useTrackers`, `useJira` and `useJiraMentions` are the deliberate exceptions, #231).** No poller is a `setInterval`: use
  `useRefreshing`, `useCoalescedFetch`/`Poll` or `useNewestReadPoll`. Pass `sendGet` the signal. A coalesced poller that writes its data: `supersede` on
  install, `isCurrent()` in the read (`useGitlab` by hand).
- **A poller whose FIRST read fails asks again by itself: pass its options through `withFirstReadRetry(unread, own)` (`hooks/useRefreshing.ts`, #1142).** A
  hook's own `armed` comes from its data, so a failed first read arms nothing. A later failure keeps the last answer and waits for the next focus.
  `test/board/first-read-retry.test.tsx` scans for a poller that skips it.
- **A settings save goes through `useSettingSave`, never a POST the hook sends itself (#1024).** It covers the six writes `one-home.test.ts` lists; other
  settings writes (sync intervals, table widths, dashboards, Jira's) keep their own. Only a 4xx is a refusal (`writeFailure`); after any other failure a
  whole-config card stays `locked` until a read succeeds, and the dashboards list is read again. `useTicks().reset` is no settings save.
- **Every client GET goes out through `sendGet(url, read, signal?)` (`client/src/lib/http.ts`), the only file that calls `fetch` (#915).** Never call `fetch`
  elsewhere. A caller's `signal` adds to the deadline; `sendJson` is the write twin. Abort a new one-off read that a newer one or a close retires (`useFetched`
  does); a shared read or a POST runs on. `test/guards/one-home.test.ts`.
- **`linkBase` becomes an href**, so `clampSettings` routes it through `clampOrigin` — URL-parsed, `http(s)` only. The one settings key a hand-edited
  localStorage value could turn into script execution.
- **Every derivation has one home in `lib/`, and every look more than one surface draws has one home in `components/ui/`.** Twenty-one behaviours once copied
  by hand — the JSON POST init, clipboard write, review-button label, settings error row, issue-type tile and initials disc (#658), four more from #739,
  five from #822, the `fetch` call itself (#915), four from #936 and the mentions payload check (#1025) — are pinned to theirs by
  `test/guards/one-home.test.ts`, which names each.
- **Every write body is named by a request type in `shared/`.** The client's literal ends in `satisfies <Type>`, or its variable is declared as one, and the
  route reads the body as `Unchecked<Type>` of that one type, never an inline type or a plain record. `test/guards/wire-types.test.ts` finds the sends, and the
  reads of a `body` or `raw`: a function that passes its body on goes in `WRAPPERS`, a variable in `TYPED_VARIABLES`, a route no client calls in `EXCEPTIONS`.
- **A points limit on the Orchestrate sheet always sends `ids`, even when every row passes it.** Without them the request is the whole queue, and an item
  groomed a minute later joins the run above the limit. A row the limit hides, unscored ones included, is not in the run; its tick survives. The limit opens on
  `any` and is stored nowhere. `resolveSelection` and every count take the VISIBLE queue (`splitByPoints`, `lib/orchestrate-draft.ts`).
- **The Orchestrate sheet's Execute side lists groomed items only.** `orchestrateQueue` (`lib/orchestrate-draft.ts`) keeps the rows whose `deriveAction` is
  `execute`; an ungroomed one is on the Groom side, so it is in no count and not in the hidden line. An untouched sheet still sends no `ids` for
  it. An empty list refuses `next` and Start (`selectionRefusal`).
- **The Orchestrate sheet leaves out what a session is grooming or executing, and counts it.** Its queue is `splitInProgress`'s `free`
  (`lib/orchestrate-draft.ts`), by the card's own `progressBlock` and `BoardView`'s `now`. The count comes first in the hidden line. It sends no `ids` for them:
  the runner has the same gate. The ticks still cover every groomed row, so an untick survives, and `narrowed` reads the held ones. With everything in progress,
  `ALL_IN_PROGRESS` refuses.
- **A held item stays in the Orchestrate sheet's list and out of everything else.** `splitHeld` takes it out of `queue`; only `listed` has it, limit or not. Its
  checkbox is disabled under `HOLD_REASON`, its tick survives, and an untick narrows. With nothing else left, `ALL_ON_HOLD` refuses first.
- **Every component cites its `.claude/DESIGN.md` subsection in a header comment.**
- **A dashboard entry marked `local` is this machine, never a remote.** Judge it per read with `isThisMachine` (`shared/local-dashboard.ts`). A run on it still
  sends `machine`. A local entry sends `accountId`, never account text; the claim and origin joins skip it (`lib/dashboards.ts`, `shared/pr-origin.ts`).
