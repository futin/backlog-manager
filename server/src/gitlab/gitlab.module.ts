import { Module } from '@nestjs/common';

import { SettingsModule } from '../settings/settings.module';
import { JiraLiveService } from '../jira/live.service';
import { JiraModule } from '../jira/jira.module';
import { JiraConfigRepository } from '../jira/jira-config.repository';
import { GitlabClient } from './gitlab.client';
import { GitlabController } from './gitlab.controller';
import { GitlabSyncRepository } from './gitlab-sync.repository';
import { GitlabPollerService } from './poller.service';

/**
 * The GitLab connection. `JiraModule` is imported for two providers and never for `jira/`'s poller: `JiraLiveService`, whose `onReposChanged` is how a Jira
 * settings repos save re-aims the poller, and `JiraConfigRepository`, the poller's `repos` read (fresh per sweep) and its `ready` wait — the boot arms only
 * once the Jira settings import has settled, or the first sweep would always find the repos unreadable and wait a full interval. The poller's 2nd and 3rd
 * constructor parameters are not class tokens, so it is built by a factory; the client
 * is a provider so a test can swap it for one on a fake `fetch`, as `JiraClient` is. `SettingsModule` is imported for the shared `settings` collection the sync
 * interval lives in (`GitlabSyncRepository`); it imports no feature module, so the edge is one way.
 */
@Module({
  imports: [JiraModule, SettingsModule],
  controllers: [GitlabController],
  providers: [
    { provide: GitlabClient, useFactory: () => new GitlabClient() },
    GitlabSyncRepository,
    {
      provide: GitlabPollerService,
      useFactory: (client: GitlabClient, live: JiraLiveService, sync: GitlabSyncRepository, jira: JiraConfigRepository) =>
        new GitlabPollerService(client, live, {
          interval: () => sync.readInterval(),
          repos: async () => (await jira.read()).repos,
          ready: () => jira.whenReady()
        }),
      inject: [GitlabClient, JiraLiveService, GitlabSyncRepository, JiraConfigRepository]
    }
  ],
  // Review dispatch (`agents/`) reads the poller's cache through `findMr` / `reposFor` and never makes a GitLab call of its own. That would be a second GitLab
  // client: a second place the token is sent, a second redirect policy, requests the 429 window does not count, and a read the board never drew its button
  // from.
  exports: [GitlabPollerService]
})
export class GitlabModule {}
