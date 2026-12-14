import { Module } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';

import { SettingsModule } from '../settings/settings.module';

import { JiraClient } from './jira.client';
import { JiraConfigRepository } from './jira-config.repository';
import {
  JIRA_BOARD_MODEL,
  JIRA_BUILTIN_MODELS_MODEL,
  JIRA_REPO_DEFAULTS_MODEL,
  JIRA_REPO_MODEL,
  JIRA_SKILL_MODEL,
  jiraBoardSchema,
  jiraBuiltinModelsSchema,
  jiraRepoDefaultsSchema,
  jiraRepoSchema,
  jiraSkillSchema
} from './jira-config.schemas';
import { JIRA_LINK_MODEL, JIRA_LINK_PAIR_MODEL, jiraLinkPairSchema, jiraLinkSchema } from './jira-links.schemas';
import { JiraController } from './jira.controller';
import { JiraWriteController } from './jira-write.controller';
import { JiraLinksRepository } from './links.repository';
import { JiraLiveService } from './live.service';
import { JiraMentionsController } from './mentions.controller';
import { JIRA_MENTION_DISMISSAL_MODEL, JIRA_MENTION_DRAFT_MODEL, JIRA_MENTION_MARK_MODEL, jiraMentionDismissalSchema, jiraMentionDraftSchema, jiraMentionMarkSchema } from './mentions.schemas';
import { JiraMentionsRepository } from './mentions.repository';
import { JiraMentionsStore } from './mentions.store';
import { JiraPollerService } from './poller.service';

/**
 * The Jira seam's own module (Jira phase 1, spec §12): the poller, the client it calls through, the nine read routes (six in phase 1, `GET /prompt` in
 * phase 5, `GET /refs` and `GET /worktrees` in the repo/branch work) and — since phase 2 — the ten write routes of `JiraWriteController`: eight config writes
 * (three in phase 2, the skills pair in phase 5a, `POST /repo-defaults` in the repo/branch work, `POST /skills/order` in the skill-order work, `POST /builtin-models` in the per-skill model and effort work) that touch the Jira settings and the poller and never Jira
 * itself, and the two issue writes of phase 3 that do call Jira. It mirrors `TrackerModule`
 * (`server/src/tracker/tracker.module.ts`), and for the same reasons.
 *
 * `JiraClient` is provided as a factory value rather than a decorated class: it has no Nest decorators on purpose (a test constructs one on a fake `fetch`
 * and needs no module to do it), so the factory is where the real `fetch` is bound and the one place a suite overrides to intercept every outbound call
 * this server can make to Jira. One instance for the whole process is also what makes the call counter a single reading — `takeCalls()` is how the poller
 * reports the CALLS meter, and two clients would each count half.
 *
 * Both providers are exported. The poller is the read side for everything that comes after this phase — the board's sheets (phase 3), the item modal
 * (phase 4) and the dispatch route (phase 5) all ask it, never Jira — and the client is exported for the calls later phases add, which must use the same
 * instance for the same reason.
 *
 * The dependency runs one way: `AgentsModule` will import this module (phase 5's dispatch needs the poller's issue read and its cache), and this module
 * never imports `AgentsModule`. A Jira seam that reached back into the dispatcher would make the read side depend on the thing that acts on it, and a
 * cycle between two modules that both own a timer is the one place Nest's forward references would hide a start-up ordering bug.
 *
 * `JiraLiveService` (phase 5) is the key → live-session map, held in memory and written through to Mongo (`JiraLinksRepository`), and is exported for the same
 * one-way reason: `AgentsModule`'s dispatch route and reconciler reserve, confirm, release and read it. It adds no import in either direction; the controller composes it into `live` and
 * `session`, and the poller never sees it.
 *
 * `JiraMentionsController` (Jira › Mentions) is the third controller: the mentions payload, its check-now, dismiss and restore, and the modal's thread read.
 * It writes the one `JiraMentionsStore` the poller reads its dismissals from — one instance, so a Dismiss is in the next payload without a reload.
 *
 * No `RegistryModule` import, unlike the tracker's: nothing here resolves a project. The Jira configuration is `JiraConfigRepository`'s five collections (boards,
 * repos, repo defaults, skills, built-in model pairs) plus the `jira-extra` settings document, which is why `SettingsModule` is imported; the repository is exported for the GitLab
 * poller and the agents module, which read the same configuration.
 */
@Module({
  imports: [
    SettingsModule,
    MongooseModule.forFeature([
      { name: JIRA_BOARD_MODEL, schema: jiraBoardSchema },
      { name: JIRA_REPO_MODEL, schema: jiraRepoSchema },
      { name: JIRA_REPO_DEFAULTS_MODEL, schema: jiraRepoDefaultsSchema },
      { name: JIRA_SKILL_MODEL, schema: jiraSkillSchema },
      { name: JIRA_BUILTIN_MODELS_MODEL, schema: jiraBuiltinModelsSchema },
      { name: JIRA_LINK_MODEL, schema: jiraLinkSchema },
      { name: JIRA_LINK_PAIR_MODEL, schema: jiraLinkPairSchema },
      { name: JIRA_MENTION_DISMISSAL_MODEL, schema: jiraMentionDismissalSchema },
      { name: JIRA_MENTION_DRAFT_MODEL, schema: jiraMentionDraftSchema },
      { name: JIRA_MENTION_MARK_MODEL, schema: jiraMentionMarkSchema }
    ])
  ],
  controllers: [JiraController, JiraWriteController, JiraMentionsController],
  providers: [JiraConfigRepository, JiraLinksRepository, JiraPollerService, JiraLiveService, JiraMentionsRepository, JiraMentionsStore, { provide: JiraClient, useFactory: () => new JiraClient() }],
  exports: [JiraConfigRepository, JiraLinksRepository, JiraPollerService, JiraClient, JiraLiveService, JiraMentionsStore]
})
export class JiraModule {}
