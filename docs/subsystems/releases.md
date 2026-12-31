# Releases

The board shows its own release history: a version chip at the foot of the side rail opens a **What's new** drawer of every release, newest first; there is no
chip while the route's `current` is null. The record is the checkout's annotated `vX.Y.Z` tags, which the release workflow cuts nightly or on a manual dispatch;
a merge alone releases nothing ([ci](../workflows/ci.md) §Releases). The route is `server/src/releases/`; the chip and the drawer are `ui-kit`'s, wrapped and
themed by the client.

## `GET /api/releases`

Answers `ReleasesResponse` (`shared/types.ts`): `current` is the newest release tag reachable from HEAD and how many commits HEAD is past it, `releases`
every release tag, newest first. Read-only and git only — not one of the outbound-calling modules. A tag with no `Release-Type` trailer is the
**baseline**: where numbering starts, not a release of anything. Lightweight tags and names that are not exactly `vX.Y.Z` are ignored. Each release carries
`items`, the PRs inside it (`ReleaseItem`): none for the baseline, one for a per-PR tag, and one per PR for a nightly rollup, which has no `pr` of its own.

**Failure is a shape.** Always 200. `for-each-ref` failing (or a folder that is not a checkout, or one with no tags) is `{ current: null, releases: [] }`;
`describe` failing — or no release tag reachable from HEAD, a branch cut before the baseline — is `current: null` with the releases kept; `remote get-url`
failing, or an origin not on GitHub, only drops each release's `url`.

**The memo.** One read per change, not per request. The key is HEAD plus the mtimes of `packed-refs` and `refs/tags` under the **common** git dir
(`git rev-parse HEAD --git-common-dir`):

- HEAD alone is not enough: a tag fetched or cut by hand moves no HEAD, and the release workflow tags `main` after the merge you already pulled.
- The common dir, not `--git-dir`: in a linked worktree the worktree's own dir holds no tags, so a tag cut from the main checkout would never move the key.
- `refs/tags` changes when a loose tag is added or removed, `packed-refs` when `git pack-refs` or `git gc` moves tags into it.

A key git cannot produce is never memoised, and neither is an answer in which `for-each-ref` or `describe` failed, so one timeout cannot hide the chip until
HEAD or a tag next moves. Concurrent requests under one key share one read. The memo is its own: it shares nothing with the items memo, nor with the
`uncommitted` read, which is memoised nowhere by rule.

## What is not here

No `git fetch` (the server reads only what the checkout already has), no GitHub API call, no `package.json` version — and `plugin.json`'s version is
bumped by hand, separately, for the plugin. The GitHub Release pages are written by the release workflow and are not read back.

<!-- docs-sync:
  sources:
    - server/src/releases
    - shared/types.ts
  kind: subsystem
  verified: 336aaafea17d20daf3bc1f8eef3b6bb1ef5cd490
-->
