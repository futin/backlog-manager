import { Band } from '../ui/Band';
import { OrchestratorGroup } from '../settings/OrchestratorGroup';
import { WatchdogGroup } from '../settings/WatchdogGroup';
import { TickGroup } from '../settings/TickGroup';
import { HeadlessPluginsGroup } from '../settings/HeadlessPluginsGroup';

/**
 * Runs › Settings (settings-by-product spec; .claude/DESIGN.md §8.4 for the Runs page family and §8.6 for the card language) — the fourth Runs page, holding
 * every card whose subject is how a run starts and what may happen to one: the orchestrator's launch defaults (this browser), then the watchdog, the tick
 * breaker and the orchestrator plugins (all this machine). They moved here from the Settings page so the setting sits beside the page that shows its effect.
 *
 * The band is the page's own and says no scope: the cards do, one pill each, and the page mixes a browser card with machine cards, so a band pill would be
 * wrong for one of them. It carries no run count and no project or range filter either — those scope a run list, and this page draws none.
 *
 * Two `.set-cols` columns, hand-balanced as Jira › Setup's are (§8.6's reason: a masonry reflow would move a card to the other side as its neighbour grew a
 * row): the launch defaults and the tick on the left, the watchdog and the plugins on the right. The cards are the same components Settings drew, unchanged,
 * so a card reads and writes exactly what it did.
 *
 * `onOpenWatchdog` is the watchdog card's `Live view in Runs` link: handed in by `RunsView`, which owns the runs mode, rather than read from the store here,
 * so this page stays a function of its props like the cards it holds.
 */
export function RunsSettings({ onOpenWatchdog }: { onOpenWatchdog: () => void }) {
  return (
    <div className="set" data-testid="runs-settings">
      <Band title="Settings" sub="how runs start, and what the watchdog and the tick may do on this machine" />
      <div className="set-cols">
        <div className="set-col">
          <OrchestratorGroup />
          <TickGroup />
        </div>
        <div className="set-col">
          <WatchdogGroup onOpenWatchdog={onOpenWatchdog} />
          <HeadlessPluginsGroup />
        </div>
      </div>
    </div>
  );
}
