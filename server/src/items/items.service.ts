import { HttpException, Inject, Injectable } from '@nestjs/common';

import { RegistryService, registryProjectsOr503 } from '../registry/registry.service';
import { resolveSource } from './sources/resolve.util';
import type { ResolvedSource, SourceMarker } from './sources/resolve.util';
import { issueNumberFor, parseUrn } from '../tracker/map-issue';
import { isRepo } from '../tracker/github.client';
import { localHold } from './held.util';
import { writable } from './write-gate.util';
import { ITEM_SOURCES, type ItemSource, type ItemWriter, type SourceContext, type SourceSummary } from './sources/source';
import { uncommittedItemPaths } from './uncommitted.util';
import { resolveBaseBranch } from './base-branch.util';
import { answer } from './write-answer.util';
import type { BacklogItem, ClaimResult, ItemHeld, ItemsIndex, ProjectSummary, Registry, RegistryProject, SectionCounts, SourceKind, UncommittedItems } from '../../../shared/types';

/** What is wrong with a `github` marker `canHonour` refuses, in the words `GET /api/items` reports it (`GithubSource.list`). */
const NO_VALID_REPO = 'backlog/source.json names no valid "repo" (expected "owner/name")';

/**
 * All reads walk the registry and the stores per request, like guide-manager's
 * RegistryService: a capture made mid-session shows up on the next fetch
 * without a restart, and the whole corpus is a few hundred small files —
 * nothing worth a cache that could go stale.
 *
 * Since task-43 the scan is reached through the item-source seam rather than
 * called directly: each registered project's source is resolved from its own
 * committed `backlog/source.json` (per request, same rule as the registry) and
 * the matching adapter answers. Two adapters are registered since task-45 —
 * `files` and `github` — and this file did not change to accept the second
 * one, which was the seam's whole claim. What it did gain is the body route's
 * shape test (see `body` below), which phase 1 named this phase as the place
 * for.
 */
@Injectable()
export class ItemsService {
  /**
   * The registered adapters, keyed by the marker value each one serves. Keyed
   * by `string` rather than by `SourceKind`, deliberately: the lookup key is a
   * `kind` read off a marker file on disk, which is a string until an adapter
   * claims it, and typing the key as the union forced a cast at every call
   * site that could never be anything but true. The VALUES still carry their
   * own `kind: SourceKind`, so the union is where it belongs — on the adapter
   * that has to be in it — and `adapter.kind` is the typed answer to "which
   * kind produced this", with no cast anywhere (task-45).
   */
  private readonly sources: ReadonlyMap<string, ItemSource>;
  /** The key set, handed to `resolveSource` as the kinds this build can honour. */
  private readonly known: ReadonlySet<string>;

  constructor(
    private readonly registry: RegistryService,
    @Inject(ITEM_SOURCES) sources: ItemSource[]
  ) {
    const map = new Map<string, ItemSource>();
    for (const source of sources) {
      // Throw rather than last-wins: the loser would answer nothing, and a
      // board that silently renders one source's items while another's never
      // appear is wrong without ever saying so. A provider that throws fails
      // the boot, with the duplicated kind in the message.
      if (map.has(source.kind)) throw new Error(`two item sources registered for kind "${source.kind}"`);
      map.set(source.kind, source);
    }
    this.sources = map;
    this.known = new Set(map.keys());
  }

  /**
   * The adapter a live resolution names — one implementation, because
   * `index()` and `projects()` both ask it and two copies of "which adapter
   * serves this" is two places for a third source to be forgotten. `missing`
   * and `unsupported` never reach here: neither has an adapter, and both are
   * the CALLER's to render (skipped, or a summary with zero counts).
   */
  private adapterFor(resolved: { kind: 'files' } | { kind: 'tracker'; marker: { kind: string } }): ItemSource | undefined {
    // No cast since task-45 widened `SourceKind`: the map is keyed by a string
    // union, `get` takes a string, and the resolver only ever answers
    // `tracker` for a kind in `known` — which IS this map's key set — so a
    // lookup that misses is the unreachable case the callers already report
    // rather than a type hole.
    return this.sources.get(resolved.kind === 'files' ? 'files' : resolved.marker.kind);
  }

  /**
   * One resolved source as `ProjectSummary.source` spells it, with the adapter and marker to read when there is something to read — the one home of that
   * answer, so `projects()` and `sourceOf()` cannot disagree. `unsupported` covers three things: a marker the resolver refused, a kind nobody serves
   * (unreachable while `known` is built from the same map, the belt `index()` wears), and a marker the adapter cannot honour (#400) — a github marker with no
   * valid repo. That last one is what `/api/trackers` has always answered; asking the adapter is what keeps this class from importing `isRepo`.
   */
  private readingOf(
    resolved: ResolvedSource
  ): { source: 'unsupported' | null; adapter?: undefined } | { source: SourceKind; adapter: ItemSource; marker: SourceMarker | null } {
    if (resolved.kind === 'missing') return { source: null };
    if (resolved.kind === 'unsupported') return { source: 'unsupported' };
    const adapter = this.adapterFor(resolved);
    const marker = resolved.kind === 'tracker' ? resolved.marker : null;
    if (adapter === undefined || !adapter.canHonour(marker)) return { source: 'unsupported' };
    return { source: adapter.kind, adapter, marker };
  }

  /**
   * One request's `begin` answers: the returned function calls an adapter's `begin` on that adapter's first project and hands the same context to every later
   * one (#934). Made inside each request and dropped with it, so nothing read here can go stale; an adapter no project resolves to is never begun, which keeps
   * the tracker poller unarmed on a files-only board.
   */
  private contexts(): (source: ItemSource) => Promise<SourceContext | undefined> {
    const begun = new Map<ItemSource, Promise<SourceContext | undefined>>();
    return (source) => {
      let context = begun.get(source);
      if (context === undefined) {
        context = source.begin?.() ?? Promise.resolve(undefined);
        begun.set(source, context);
      }
      return context;
    };
  }

  async index(): Promise<ItemsIndex> {
    const items: ItemsIndex['items'] = [];
    const errors: string[] = [];
    const contextOf = this.contexts();
    for (const project of registryProjectsOr503(this.registry)) {
      const resolved = resolveSource(project.path, this.known);
      // A missing store is /api/projects' news (flagged there), not a scan
      // error to repeat on every item fetch.
      if (resolved.kind === 'missing') continue;
      if (resolved.kind === 'unsupported') {
        // Handled here rather than in an adapter, for the obvious reason that
        // there is no adapter to handle it — that IS the case. The reason is
        // already path-prefixed, so it reads like every other scan error.
        errors.push(resolved.reason);
        continue;
      }
      const source = this.adapterFor(resolved);
      // Unreachable while `known` is built from this same map — the resolver
      // only answers `tracker` for a kind it was told about — but the map
      // lookup is still an Option, and a silent `undefined` here would drop a
      // whole project's items with no error at all.
      if (source === undefined) {
        errors.push(`${project.path}: no item source registered for this project`);
        continue;
      }
      const listed = await source.list(project, resolved.kind === 'tracker' ? resolved.marker : null, await contextOf(source));
      items.push(...listed.items);
      errors.push(...listed.errors);
    }
    return { items, errors };
  }

  async projects(): Promise<ProjectSummary[]> {
    const summaries: ProjectSummary[] = [];
    const contextOf = this.contexts();
    for (const project of registryProjectsOr503(this.registry)) {
      const resolved = resolveSource(project.path, this.known);
      // `missing` keeps exactly its old meaning — no backlog/ directory at
      // all — so an unsupported marker is `missing: false`: the store is
      // there, it is this build that cannot read who owns it.
      const missing = resolved.kind === 'missing';
      // Every section spelled out with a zero rather than built by
      // accumulation: `SectionCounts` is a total Record, so a section missing
      // here is a compile error rather than an `undefined` the client would
      // render as blank. That is the whole point of the annotation — adding
      // `refactors` to `Section` broke this line until it was listed, which is
      // exactly the reminder a new section should get.
      const counts: SectionCounts = { bugs: 0, ideas: 0, tasks: 0, refactors: 0, 'out-of-scope': 0 };
      // The four connection fields default to their non-tracker answer, which
      // is also the right answer for `missing` and for `unsupported`: neither
      // has an adapter to ask, and neither has a connection.
      let connection: SourceSummary = { repo: null, polledAt: null, access: null, detail: null, interval: null };

      // An `unsupported` row's counts stay at zero and the reason is NOT
      // repeated here: it travels in ItemsIndex.errors, which is the one home
      // for "why this project contributed nothing". `'unsupported'` never reads
      // as `'files'`. `source` is the adapter's own `kind`, not the marker's
      // string — the summary field means "which adapter produced this project's
      // items", so reading it off that adapter is the honest answer AND the one
      // the compiler can check. This is where the second of task-43's two casts
      // used to be (task-45).
      const reading = this.readingOf(resolved);
      if (reading.adapter !== undefined) {
        const context = await contextOf(reading.adapter);
        for (const it of (await reading.adapter.list(project, reading.marker, context)).items) {
          // "open" counts: done items are history. out-of-scope is terminal
          // and counts as itself — its number is how many were declined.
          if (it.status === 'done') continue;
          counts[it.section]++;
        }
        // The connection half (spec §5.4), asked of the same adapter in the
        // same pass: four nulls from files, the live tracker state from a
        // tracker. Spread rather than copied field by field, so a fifth
        // field on `SourceSummary` reaches the payload without an edit here.
        connection = await reading.adapter.summary(project, reading.marker, context);
      }

      summaries.push({ name: project.name, path: project.path, createdAt: project.createdAt, missing, counts, source: reading.source, ...connection });
    }
    return summaries;
  }

  /**
   * GET /api/items/uncommitted's whole implementation (task-32) — which of
   * this project's item files differ from the run's base (`main` unless the
   * sheet's picker chose another branch, #254), i.e. which ones a
   * board-started run will read a DIFFERENT copy of than the board is
   * showing. Deliberately not "which ones the run cannot see": half of them
   * it can, and `uncommitted.util.ts`'s header carries both fates.
   *
   * Registry-gated exactly like `OrchestrateArgsService.mergeCheck`: a RAW STRING
   * compare against the registry's own `path` field, deliberately not
   * `samePath`'s realpath compare, matching the "deliberately not realpath"
   * rule CLAUDE.md pins on `dispatchGate`'s membership check. That choice is
   * load-bearing rather than merely mirrored: `realpathSync`-ing an
   * unregistered path before comparing it would itself BE the filesystem
   * touch `test/orchestrator/uncommitted.test.ts`'s unregistered case proves never
   * happens, and "gate first" is a stronger guarantee than "eventually
   * degrades to known: false".
   *
   * No cache, per `uncommitted.util.ts`'s own header: the whole point of this
   * read is an event — an edit in the working tree — that no cheap key moves.
   *
   * Untouched by the item-source seam (task-43): the question is about files
   * in a git working tree, which is what this route means whatever owns the
   * items. Async since #277 — its git reads must not block the event loop.
   */
  async uncommitted(project: string, base?: string): Promise<UncommittedItems> {
    const entry = this.registry.load().projects.find((p) => p.path === project);
    if (entry === undefined) throw new HttpException({ error: 'not found' }, 404);
    // #254: the question is asked at the base the sheet's picker holds, proved
    // by the same function that proves the orchestrate route's base — AFTER
    // the registry gate, so an unregistered project still never reaches git.
    // A refusal is a 400 here as there: the sheet only offers branches
    // `GET /api/agents/branches` listed, so one is a stale picker or a bug,
    // and its silent `.catch` turns it into no warning rather than a wrong one.
    const ref = await resolveBaseBranch(base, entry.path);
    // A tracker project has no item files, so "which of them differ from
    // `main`" is not a question with a wrong answer — it is a question with no
    // meaning, and `known: false` is precisely the shape this endpoint already
    // has for that (task-45, spec §5.5). The sheet's existing `known` gate
    // keeps the chip off; nothing new was added on the client for this.
    // `unsupported` answers the same (#1118): files may well be there, but this
    // build cannot say they are the project's items. `missing` (`null`) goes
    // on to git, which answers `known: false` by itself.
    //
    // Note what does NOT change: `uncommitted` stays a sibling endpoint rather
    // than a `BacklogItem` field, nothing derived reads it, and it still
    // changes no default selection. The rule this answers is CLAUDE.md's, and
    // answering it earlier for one kind of project does not move it.
    const { source } = this.readingOf(resolveSource(entry.path, this.known));
    if (source !== 'files' && source !== null) return { paths: [], absent: [], known: false };
    return uncommittedItemPaths(entry.path, ref);
  }

  /**
   * The Markdown body of one item, delegated to the files adapter (task-43),
   * which holds the behaviour verbatim: allowlist, `.md` only, frontmatter
   * stripped, `null` on every failure so the caller answers 404 without
   * learning why.
   *
   * Since task-45 it dispatches on the ref's SHAPE, exactly where phase 1 said
   * it would: a `gh:<owner>/<repo>#<n>` URN goes to the tracker adapter, and
   * anything else is a filesystem path and goes to files. This is the seam's
   * ONE home for that decision — the controller does not repeat it, and
   * neither does any adapter: each still answers `null` for a ref it will not
   * serve, which is what makes an unconnected repo's URN a 404 rather than a
   * files-allowlist lookup.
   *
   * The shape test is the ref's, never the caller's: nothing in the request
   * says which source to ask, so a caller cannot route its own path to an
   * adapter by asserting a kind. That is the same rule "dispatch derives the
   * action, it never accepts one" states for the agents routes.
   *
   * The registry handed over is `registryFor`'s, so a path under a project
   * whose source is not `files` is one more 404 (#1118).
   */
  async body(requestPath: string): Promise<string | null> {
    const adapter = this.adapterForRef(requestPath);
    if (adapter === undefined) return null;
    return adapter.body(requestPath, this.registryFor(adapter));
  }

  /**
   * One item by the ref that names it (task-46) — the same dispatch `body`
   * above makes, over the same one decision, for the agents routes' lookup.
   *
   * This is the ONE home for "which adapter owns this ref", and it is why
   * `AgentsService.findItem` is now a one-line delegate: that method used to
   * hold a second copy of the files adapter's allowlist-and-scan, which meant
   * `plan` and `dispatch` could only ever see a file. Nothing in `agents/`
   * knows what a URN is any more. `registryFor` narrows it exactly as it
   * narrows `body`, so a stale file is not an item to `plan` or `dispatch`.
   */
  async find(ref: string): Promise<BacklogItem | null> {
    const adapter = this.adapterForRef(ref);
    if (adapter === undefined) return null;
    return adapter.find(ref, this.registryFor(adapter));
  }

  /**
   * One registered project's items, through the adapter that serves it: `[]` for a path the registry does not hold, a project with no `backlog/` and a marker
   * this build cannot honour (#1118). `OrchestrateArgsService.resolveIds` proves a files project's ids with it. It used to call the scanner itself, which
   * went around the source check and proved them against the stale files of an `unsupported` project.
   *
   * Raw string compare on the registry's `path` and one `resolveSource` per request, like every sibling here; only this project's store is read.
   */
  async itemsOf(projectPath: string): Promise<BacklogItem[]> {
    const entry = this.registry.load().projects.find((p) => p.path === projectPath);
    if (entry === undefined) return [];
    const reading = this.readingOf(resolveSource(entry.path, this.known));
    if (reading.adapter === undefined) return [];
    return (await reading.adapter.list(entry, reading.marker)).items;
  }

  /**
   * Does this project's items come from a tracker (task-46)?
   *
   * `false` is NOT "its items are files": `unsupported`, `missing` and an
   * unregistered path answer it too (#1118). A caller that wants the files
   * asks `itemsOf`, and one that must refuse a bad marker `unsupportedReason`.
   *
   * One question, asked by one caller: `OrchestrateArgsService.resolveIds`, which since
   * task-47 uses it to decide which VOCABULARY an `ids` list is in — a tracker
   * project's ids are issue numbers, proved against `ItemsService` and
   * normalised to bare digits, where a files project's are `<prefix>-<n>`
   * proved against a directory scan. Until then the caller was
   * `orchestrate()`'s own refusal, which phase 4a removed.
   *
   * It is a separate method from `writerFor` below because it is a different
   * question — "which vocabulary do this project's ids use" rather than "may
   * these routes write to it" — and folding them would make the id check
   * accidentally depend on whether an adapter happens to ship a writer.
   *
   * Registry compare and `resolveSource` per request, the same two reads every
   * other method here makes, cached nowhere.
   */
  isTrackerProject(projectPath: string): boolean {
    const entry = this.registry.load().projects.find((p) => p.path === projectPath);
    if (entry === undefined) return false;
    return resolveSource(entry.path, this.known).kind === 'tracker';
  }

  /**
   * What one registered project's source resolves to, as `ProjectSummary.source` spells it: the kind of the adapter that serves it, `'unsupported'` for a
   * marker this build cannot honour (a github marker with no valid repo among them, #400), `null` for a project that is not registered or has no `backlog/`
   * at all.
   *
   * It exists so a caller outside this class (PR-mode's `resolveMergeMode`, which must refuse `pr` off a GitHub-backed project) asks the question through
   * the one `known` set this build resolves with, instead of handing `resolveSource` a second, hand-built set that would drift the day a source is added.
   * `unsupported` never reads as `'files'`, for the reason `ProjectSummary.source` gives. Registry compare and `resolveSource` per request, cached nowhere,
   * like every sibling above.
   */
  sourceOf(projectPath: string): SourceKind | 'unsupported' | null {
    const entry = this.registry.load().projects.find((p) => p.path === projectPath);
    if (entry === undefined) return null;
    return this.readingOf(resolveSource(entry.path, this.known)).source;
  }

  /**
   * Why this project's source is `'unsupported'`, as a sentence that names the marker, or `null` when `sourceOf` answers anything else (#1118). The two
   * sentences are the ones `GET /api/items` already reports for the same marker: the resolver's own reason, or the bad-repo one for a marker that parsed and
   * whose adapter refused it (#400).
   */
  unsupportedReason(projectPath: string): string | null {
    const entry = this.registry.load().projects.find((p) => p.path === projectPath);
    if (entry === undefined) return null;
    const resolved = resolveSource(entry.path, this.known);
    if (resolved.kind === 'unsupported') return resolved.reason;
    return this.readingOf(resolved).source === 'unsupported' ? `${entry.path}: ${NO_VALID_REPO}` : null;
  }

  /**
   * How, if at all, one registered project's items may be WRITTEN through this
   * API (task-46, spec §6.2) — the one gate the twelve write routes share
   * (`abort` reaches it too, from `agents/items-abort.service.ts`).
   *
   * Four answers rather than a boolean, because the routes owe four different
   * HTTP statuses and the difference between them is the whole of what a caller
   * can act on: a path nobody registered (404), a project whose items are files
   * and are the skills' to write (400), a marker this build cannot honour (400,
   * carrying `resolveSource`'s own reason), and an adapter that can write (the
   * call).
   *
   * Registry-gated by a RAW STRING COMPARE against the registry's own `path`,
   * deliberately not `samePath`'s realpath compare — the identical rule
   * `uncommitted` above and `dispatchGate` follow, and load-bearing for the
   * identical reason: realpath-ing an unregistered path before comparing it
   * would itself be a filesystem touch on a path this server was never given.
   *
   * `resolveSource` per request, never cached, exactly as `index()` and
   * `projects()` do it — connecting a project takes effect on the next request,
   * not on the next restart.
   */
  writerFor(projectPath: string): WriterLookup {
    const entry = this.registry.load().projects.find((p) => p.path === projectPath);
    if (entry === undefined) return { kind: 'unregistered' };

    const resolved = resolveSource(entry.path, this.known);
    if (resolved.kind === 'unsupported') return { kind: 'unsupported', reason: resolved.reason };
    // `missing` reads as `files` here, and that is the right answer rather than
    // a fifth case: a project with no `backlog/` at all is a project whose
    // items would be files if it had any, and the sentence a caller needs —
    // "this project's items are files; the skills write them directly" — is the
    // same one. A tracker project always has a `backlog/` (the marker lives in
    // it), so `missing` can never be a tracker.
    if (resolved.kind === 'missing' || resolved.kind === 'files') return { kind: 'files' };

    const adapter = this.adapterFor(resolved);
    // No adapter, or an adapter that does not write: both are "this build
    // cannot write to that", and the marker's own reason is the honest thing to
    // say. Unreachable for `files` (which is answered above) and for `github`
    // (which writes), so this covers only a kind registered without a writer —
    // the shape a future read-only adapter would have.
    if (adapter?.writer === undefined) {
      return { kind: 'unsupported', reason: `${entry.path}: source kind "${resolved.marker.kind}" cannot be written to by this build` };
    }
    return { kind: 'writer', writer: adapter.writer, project: entry, marker: resolved.marker };
  }

  /**
   * Who holds one item right now, or `null` — `GET /api/items/claim`'s whole
   * implementation (task-46).
   *
   * Gated through `writerFor`, not through a second lookup of its own: the
   * question "may this caller be told who holds this item" has exactly the same
   * answer as "may this caller write to it", and the claim is the writer's to
   * describe. A files project and an unregistered path both answer 404 here —
   * neither has a claim, and the two failures are not worth telling apart to a
   * caller that is asking about a tracker item.
   */
  async readClaim(projectPath: string, id: string): Promise<ClaimResult | null> {
    const lookup = this.writerFor(projectPath);
    if (lookup.kind !== 'writer') throw new HttpException({ error: 'not found' }, 404);
    // Mapped by `answer`, the write routes' own mapping, rather than a local not-found-or-502: a missing token is a 503 and a rate limit a 429 with its
    // `resetAt` on this route exactly as on the twelve writes, because the caller (`backlog.mjs stop`) acts on the status the same way (#270).
    return answer(await lookup.writer.readClaim(lookup.project, lookup.marker, id));
  }

  /**
   * What this machine still holds for one tracker item under execute's names — `GET /api/items/held`'s whole implementation (the in-review-without-PR
   * spec). Gated through `writable`, the write routes' own gate, because it is asked only on the way to one of them (the Lift review confirmation, ahead of
   * `POST /api/items/review`), and a caller that could not lift should hear the same refusal here rather than a hold it cannot act on: 404 unregistered, 400
   * for a files project in the writes' own sentence, 400 for an unsupported marker with its reason.
   *
   * The repo is checked before it shapes an id, and the id must name an issue in THAT repo — the same `issueNumberFor` the writes resolve through, so the
   * three id shapes agree and a URN for another repo is refused rather than answered for a number that happens to match. Neither check reaches git; only a
   * request that names a real issue of this project's repo does, and then only to read two exact names (`localHold`).
   */
  async held(projectPath: string, id: string): Promise<ItemHeld> {
    const lookup = writable(this.writerFor(projectPath));
    const repo = lookup.marker.repo;
    if (!isRepo(repo)) throw new HttpException({ error: NO_VALID_REPO }, 400);
    const n = issueNumberFor(id, repo);
    if (n === null) throw new HttpException({ error: `${id} does not name an issue in ${repo}` }, 400);
    return localHold(lookup.project.path, n);
  }

  /**
   * Which adapter owns a ref, by the ref's SHAPE and nothing else — a
   * `gh:<owner>/<repo>#<n>` URN is the tracker's, anything else is a
   * filesystem path and is the files adapter's.
   *
   * The shape test is the ref's, never the caller's: nothing in a request says
   * which source to ask, so a caller cannot route its own path to an adapter by
   * asserting a kind. That is the same rule "dispatch derives the action, it
   * never accepts one" states for the agents routes, and it is stated once here
   * rather than in each of the two methods that dispatch.
   */
  private adapterForRef(ref: string): ItemSource | undefined {
    return this.sources.get(parseUrn(ref) === null ? 'files' : 'github');
  }

  /**
   * The registry an adapter resolves a ref against. For the files adapter it holds only the projects whose source IS files (#1118): `FilesSource` allows the
   * `backlog/` of every project it is handed, so handing it all of them served the stale item files of an `unsupported` project, and those a `github` one
   * still has on disk. Which projects have item files is this class's decision, so it is made here and the adapter stays unaware of markers. The tracker
   * adapter gets the whole registry and reads the markers itself.
   */
  private registryFor(adapter: ItemSource): Registry {
    const registry = this.registry.load();
    if (adapter.kind !== 'files') return registry;
    return { ...registry, projects: registry.projects.filter((p) => this.readingOf(resolveSource(p.path, this.known)).source === 'files') };
  }
}

/**
 * `writerFor`'s four answers. A discriminated union rather than
 * `ItemWriter | null`, because the three failures are three different HTTP
 * statuses with three different sentences and collapsing them would make every
 * route guess which one happened.
 */
export type WriterLookup =
  | { kind: 'unregistered' }
  | { kind: 'files' }
  | { kind: 'unsupported'; reason: string }
  | { kind: 'writer'; writer: ItemWriter; project: RegistryProject; marker: SourceMarker };
