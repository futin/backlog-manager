import 'reflect-metadata';

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import * as viteSettings from '../../vite.settings';
import { HealthController } from '../../server/src/health/health.controller';
import { ItemsController } from '../../server/src/items/items.controller';
import { AgentsController } from '../../server/src/agents/agents.controller';
import { OrchestratorController } from '../../server/src/orchestrator/orchestrator.controller';
import { GitlabController } from '../../server/src/gitlab/gitlab.controller';

/**
 * The dev proxy has exactly one entry, /api — which is only safe while every
 * server controller actually lives under /api. A controller registered
 * outside it would not 404 in dev: Vite's SPA fallback answers with
 * index.html, and the failure is a silently-wrong response instead of an
 * error. So the invariant is asserted from Nest's own route metadata, not a
 * hand-kept list. Any new controller must be added to CONTROLLERS here —
 * the length assertion is the reminder.
 */
const CONTROLLERS = [HealthController, ItemsController, AgentsController, OrchestratorController, GitlabController];

type ViteServer = { host?: string | boolean; proxy?: Record<string, unknown> };
const server: ViteServer = viteSettings.server;

describe('vite dev proxy', () => {
  const proxy = server.proxy ?? {};

  it('proxies /api', () => {
    expect(Object.keys(proxy)).toContain('/api');
  });

  it('every controller lives under /api', () => {
    expect(CONTROLLERS).toHaveLength(5);
    for (const ctor of CONTROLLERS) {
      const prefix = Reflect.getMetadata('path', ctor) as string;
      expect(prefix === 'api' || prefix.startsWith('api/')).toBe(true);
    }
  });
});

/**
 * The dev server has no auth in front of it and proxies /api straight through
 * to an API that reads every registered project's backlog off disk, so the
 * bind is the access control. `host: true` (0.0.0.0) is not covered by
 * `allowedHosts`: Vite short-circuits `if (net.isIP(hostname) === 4) return
 * true` before consulting the list, so a bare-IP Host header always passes.
 * BM_BIND is read at import time, hence the unset assertion below.
 */
describe('vite dev server bind', () => {
  it('binds loopback unless BM_BIND says otherwise', () => {
    expect(process.env.BM_BIND).toBeUndefined();
    expect(server.host).toBe('127.0.0.1');
  });
});

/**
 * The two suites that pin these settings (this one and test/server/csp.test.ts) import vite.settings.ts, because Vite 8 and its React plugin are ES modules
 * only and jest cannot load vite.config.ts. That is only worth something while Vite uses the same objects, so the config is read here as text: it takes
 * `server` and `build` from the settings file, hands both on by name, and sets none of the pinned keys itself.
 */
describe('vite.config.ts hands the tested settings to Vite', () => {
  // Comments out first, or prose that names a key would count as setting it.
  const source = readFileSync(join(__dirname, '..', '..', 'vite.config.ts'), 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^\s*\/\/.*$/gm, '');

  it('imports server and build from the settings file', () => {
    const names = /import\s*\{([^}]*)\}\s*from\s*'\.\/vite\.settings(?:\.ts)?'/.exec(source)?.[1] ?? '';
    expect(names.split(',').map((name) => name.trim()).filter(Boolean).sort()).toEqual(['build', 'server']);
  });

  it('passes both on unchanged', () => {
    const config = /defineConfig\(\{([\s\S]*)\}\)/.exec(source)?.[1] ?? '';
    expect(config).toMatch(/(^|[\s,])server\s*(,|$)/);
    expect(config).toMatch(/(^|[\s,])build\s*(,|$)/);
    expect(config).not.toMatch(/\b(server|build)\s*:/);
  });

  it.each(['host', 'proxy', 'allowedHosts', 'assetsInlineLimit'])('sets no %s of its own', (key) => {
    expect(source).not.toMatch(new RegExp(`\\b${key}\\s*:`));
  });
});
