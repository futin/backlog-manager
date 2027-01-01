import { HttpException, Injectable } from '@nestjs/common';

import { TRACKER_SOURCE_KINDS, resolveSource } from '../items/sources/resolve.util';
import { RegistryService, registryProjectsOr503 } from '../registry/registry.service';
import { originRepo } from '../tracker/origin.util';
import {
  isPrMergeRepoName,
  prMergeFile,
  readPrMergeFile,
  readPrMergeLog,
  readPrMergeState,
  uniqueRepos,
  writePrMergeFile
} from './pr-merge.util';
import type { PrMergeFileRead, PrMergeStateRead } from './pr-merge.util';
import type { PrMergeConfigPatch, PrMergeLogEntry, PrMergeLogPayload, PrMergePayload, PrMergeSettings } from '../../../shared/types';

interface Job extends PrMergeStateRead {
  entries: PrMergeLogEntry[];
  error: string | null;
}

/** What the script left. Either file failing answers as a job that never ran, with the reason: half an answer would read as a whole one. */
function job(): Job {
  try {
    return { ...readPrMergeState(), entries: readPrMergeLog(), error: null };
  } catch (e) {
    return { lastRun: null, scheduled: null, needs: [], entries: [], error: e instanceof Error ? e.message : String(e) };
  }
}

function settings(read: PrMergeFileRead): PrMergeSettings {
  const { source, config, error } = read;
  return error === undefined ? { ...config, source } : { ...config, source, error: `${prMergeFile()}: ${error}` };
}

// An unreadable file is a person's to repair: rewriting it from the defaults would lose the repo list with nothing left to recover it from.
function writable(): PrMergeFileRead {
  const read = readPrMergeFile();
  if (read.source !== 'unreadable') return read;
  throw new HttpException({ error: `${prMergeFile()} unreadable (${read.error}) — fix or remove it by hand; nothing was written` }, 409);
}

@Injectable()
export class PrMergeService {
  constructor(private readonly registry: RegistryService) {}

  /** `since` is the newest `seq` the device has seen; `null` counts nothing. */
  payload(since: number | null): PrMergePayload {
    const { lastRun, scheduled, entries, error } = job();
    const unseen = since === null ? [] : entries.filter((e) => e.seq > since);
    return {
      config: settings(readPrMergeFile()),
      lastRun,
      scheduled,
      newest: entries[0]?.seq ?? null,
      unseen: { total: unseen.length, needsPerson: unseen.filter((e) => e.outcome === 'needs you' || e.outcome === 'not read').length },
      error
    };
  }

  log(): PrMergeLogPayload {
    const { entries, needs, lastRun, error } = job();
    return { entries, needs, lastRun, error };
  }

  /**
   * The GitHub repos of the registered projects: a tracker project's is its marker's, any other's is its `origin`. One git read per files project, which is
   * why this is not part of `payload`. A repo's Sync interval is not asked: that rule is about writes asked of this server, and this list is not one.
   */
  async repos(): Promise<string[]> {
    const found = await Promise.all(
      registryProjectsOr503(this.registry).map(({ path }) => {
        const source = resolveSource(path, TRACKER_SOURCE_KINDS);
        return source.kind === 'tracker' ? source.marker.repo : originRepo(path);
      })
    );
    return uniqueRepos(found.filter(isPrMergeRepoName)).sort();
  }

  /** A validated patch over the file. A repo not already on the list must be a registered one; one on it stays allowed after its project is gone. */
  async setConfig(patch: PrMergeConfigPatch): Promise<PrMergePayload> {
    let current = writable().config;
    // By name without case, as `uniqueRepos` has it: another spelling of a listed repo is not a new one.
    const listed = (repo: string): string | undefined => current.repos.find((r) => r.toLowerCase() === repo.toLowerCase());
    const added = (): string[] => (patch.repos ?? []).filter((repo) => listed(repo) === undefined);
    // Only an added repo reads the registry, so one can be taken off while the registry is broken.
    if (added().length > 0) {
      const registered = new Set((await this.repos()).map((repo) => repo.toLowerCase()));
      // Read again, and what is added judged against it: the git reads above gave another write room to land, and that write may have taken a repo off.
      current = writable().config;
      const unknown = added().find((repo) => !registered.has(repo.toLowerCase()));
      if (unknown !== undefined) throw new HttpException({ error: `repos: ${unknown} is not the GitHub repo of a registered project` }, 400);
    }
    // A repo already stored keeps its stored spelling, so what the file and a run's log call it does not change with how another project spells its origin.
    const repos = uniqueRepos((patch.repos ?? current.repos).map((repo) => listed(repo) ?? repo));
    writePrMergeFile({ ...current, ...patch, repos });
    return this.payload(null);
  }
}
