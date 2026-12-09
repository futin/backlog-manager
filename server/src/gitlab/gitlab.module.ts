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
 * The GitLab connection. `JiraModule` is imported only for `JiraLiveService`, whose `onReposChanged` is how a Jira settings repos save re-aims the poller
 * without `gitlab/` importing `jira/`'s poller. The poller's 2nd and 3rd constructor parameters are not class tokens, so it is built by a factory; the client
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
        new GitlabPollerService(client, live, { interval: () => sync.readInterval(), repos: async () => (await jira.read()).repos }),
      inject: [GitlabClient, JiraLiveService, GitlabSyncRepository, JiraConfigRepository]
    }
  ],
  // Review dispatch (`agents/`) reads the poller's cache through `findMr` / `reposFor` and never makes a GitLab call of its own.
  exports: [GitlabPollerService]
})
export class GitlabModule {}
