import { availableParallelism } from 'node:os';

import type { Config } from 'jest';

const config: Config = {
  preset: 'ts-jest',
  // Node by default: most suites here are server-side. The component suites opt
  // into jsdom with a `@jest-environment jsdom` docblock, which keeps one preset
  // and one transform config for the whole repo rather than duplicating them
  // across `projects`.
  testEnvironment: 'node',
  rootDir: '.',
  testMatch: ['<rootDir>/test/**/*.test.ts', '<rootDir>/test/**/*.test.tsx'],
  moduleFileExtensions: ['ts', 'tsx', 'js', 'json'],
  // Nest's DI reads decorator metadata at class-definition time.
  //
  // `test/helpers/env.ts` runs alongside it, before any module under test is
  // imported, and defaults `BM_WATCHDOG=off` for every suite. That is not a
  // convenience: without it, any suite that builds `AppModule` arms the
  // orchestrator watchdog, whose bootstrap scan reads the DEVELOPER'S REAL
  // `~/.backlog-manager/orchestrator/` directory wherever `BM_ORCH_HOME` is
  // unset (`env.ts` gives it a temp path too) — and a crashed run sitting
  // there would make `pnpm test`
  // spawn a real agent session against the developer's own repo. See that
  // file's own header for the full reasoning.
  setupFiles: ['reflect-metadata', '<rootDir>/test/helpers/env.ts'],
  // A fresh Jira link-store path per test (see that file's header) — `beforeEach` only exists once the framework is installed. Then the act guard: a test
  // that logs a React `not wrapped in act(...)` warning fails, naming the component (#668, that file's header).
  setupFilesAfterEnv: ['<rootDir>/test/helpers/jira-links-env.ts', '<rootDir>/test/helpers/act-guard.ts'],
  // Timezone pin — unconditional, so `TZ=... pnpm test` does NOT reach the
  // suite. Must be `globalSetup` rather than a `setupFiles` entry: the latter
  // runs inside the test context, where `process.env` is jest's own copy and
  // an assignment to `TZ` never reaches Node's timezone cache. See that file's
  // header for the measurement and for why an inherited TZ is discarded.
  globalSetup: '<rootDir>/test/helpers/global-setup.ts',
  // Setup also points `TMPDIR` at one per-run directory so every suite's `mkdtempSync` lands inside it; teardown removes that directory. Without the pair
  // the suite leaked every fixture into `/tmp` until the tmpfs ran out of inodes (#243, `test/helpers/tmp-root.ts`).
  globalTeardown: '<rootDir>/test/helpers/global-teardown.ts',
  testTimeout: 30_000,
  // Jest's default is one worker per core minus one, 15 on a 16-core machine, and each worker holds ts-jest plus a Nest app or jsdom in many suites.
  // audit-manager's suite on that default used up all RAM and swap of a 15.6 GB WSL machine and froze it. Four at most; a machine with fewer cores keeps
  // Jest's own default.
  maxWorkers: Math.min(4, Math.max(1, availableParallelism() - 1)),
  // A worker's memory grows from suite to suite, so one that is over this when it finishes a suite is restarted.
  workerIdleMemoryLimit: '1GB',
  // Nest 12 ships ESM-only too, and unlike marked below it has no CommonJS build to point at. Node can `require` an ES module, jest's own loader cannot, so
  // the `@nestjs` packages are compiled to CommonJS on the way in; that file's header says why ts-jest cannot do it. The ts-jest line is the preset's own.
  transform: {
    '^.+\\.tsx?$': 'ts-jest',
    '/node_modules/@nestjs/.+\\.js$': '<rootDir>/test/helpers/nest-esm-transform.js'
  },
  // Everything under node_modules stays untransformed except `@nestjs`. A pnpm real path holds two node_modules parts,
  // `node_modules/.pnpm/<name>/node_modules/@nestjs/…`, so the first one is let through when `.pnpm` follows it and the second one decides.
  transformIgnorePatterns: ['/node_modules/(?!\\.pnpm/|@nestjs/)'],
  // marked ships ESM-only (package.json "type": "module", no cjs entry), but
  // ts-jest compiles this repo's own code to CommonJS, so a plain `require`
  // of the package hits its .esm.js file and Jest chokes on the bare `export`
  // syntax. The package's own UMD build is the escape hatch: it feature-tests
  // `module.exports` at load time and behaves as a normal CJS module when
  // found. Test-only — Vite resolves the real ESM entry for the client build.
  moduleNameMapper: {
    '^marked$': '<rootDir>/node_modules/marked/lib/marked.umd.js'
  }
};

export default config;
