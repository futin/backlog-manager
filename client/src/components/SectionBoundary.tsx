/*
  DESIGN.md §8.0 (Shell and rail — the well every section renders into). The failure is drawn where the section would have been, in `.board-empty`, the
  same quiet 11 px `--ink3` line `SectionLoading` draws while the chunk is fetched, so a load that fails reads as the loading line turning into its
  outcome rather than as a new kind of surface. The one control is `.set-link` (§8.6), the bordered `--strip` button Settings already draws for an
  action rather than a preference — reused rather than a new button style for a surface this rare.
*/
import { Component, type ReactNode } from 'react';

interface Props {
  children: ReactNode;
  /** What is on screen — section plus page. A change clears a failure; it never remounts healthy children, which a React `key` would. */
  resetKey?: string;
  /** Injected by the jsdom suite; jsdom's `location.reload` is not configurable. */
  onReload?: () => void;
}

interface State {
  failed: boolean;
  /** The `resetKey` `failed` was last judged under, kept in state because that is the only place `getDerivedStateFromProps` can compare against. */
  resetKey: string | undefined;
}

/**
 * The error boundary around the lazy sections (#270). Before it there was none anywhere in client/src, so any throw inside a section — most often a
 * `lazy()` chunk that a rebuild deleted while the tab was open — unmounted the whole tree, rail included, to a blank page. The common case is cured
 * before it gets here, by `installPreloadReload` (lib/preload-reload.ts) reloading the page once; what reaches this boundary is the case a reload did
 * not cure, or a render throw inside a section. Either way the rail stays up, so the reader can still switch sections, and the well says what happened.
 *
 * App hands it `resetKey`, the section plus its page, so switching to another section or page clears the failure instead of carrying one page's fallback onto
 * the next (#883: Runs, Jira and Settings used to be reset by section alone). Derived during render rather than in `componentDidUpdate`, so the new page is
 * drawn in the same commit and the old page's message never flashes over it. A new page that throws sets `failed` again under the new key, so nothing loops.
 */
export class SectionBoundary extends Component<Props, State> {
  state: State = { failed: false, resetKey: this.props.resetKey };

  static getDerivedStateFromProps(props: Props, state: State): State | null {
    return props.resetKey === state.resetKey ? null : { failed: false, resetKey: props.resetKey };
  }

  static getDerivedStateFromError(): Partial<State> {
    return { failed: true };
  }

  render(): ReactNode {
    if (!this.state.failed) return this.props.children;
    const reload = this.props.onReload ?? (() => window.location.reload());
    return (
      <div className="board-empty" role="alert">
        this section failed to load
        <button type="button" className="set-link" onClick={reload}>
          reload
        </button>
      </div>
    );
  }
}
