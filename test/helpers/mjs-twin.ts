import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

/**
 * mjs-twin.ts — run a skill tool's ESM code from a jest suite, for the twin guards in `test/guards/*-twin.test.ts` (#657).
 *
 * A skill's `tools/` never imports `server/` or `shared/` (`.claude/rules/skills.md`), so every rule a tool shares with the server is a hand COPY, and the only
 * thing holding a copy to its original is a guard that RUNS both over the same cases. jest here transpiles to CommonJS and cannot load an `.mjs` in-process, so
 * the tool side is evaluated in a child `node --input-type=module` — the shape `headless-twin.test.ts` and `pr-resolve-twin.test.ts` each wrote inline. Five
 * more guards needed the same child, so it lives here once rather than six times.
 *
 * `modules` maps a name to a repo-relative `.mjs` path; each is imported (a tool runs its `main` only when it is the entry point, so the import executes no
 * verb) and handed to `body` as `m.<name>`. `body` is the text of an async function body over `(m, input)` that `return`s a JSON-serialisable value — a RegExp
 * is compared by `.source` and `.flags`, never sent as itself. `input` travels as JSON on argv, never spliced into the source, so a case can hold any string.
 */
const REPO = join(__dirname, '..', '..');

export function runMjs<T>(modules: Record<string, string>, body: string, input: unknown = null, env: NodeJS.ProcessEnv = process.env): T {
  const imports = Object.entries(modules)
    .map(([name, rel]) => `m[${JSON.stringify(name)}] = await import(${JSON.stringify(pathToFileURL(join(REPO, rel)).href)});`)
    .join('\n');
  const script = `
    const m = {};
    ${imports}
    const input = JSON.parse(process.argv[1]);
    const out = await (async (m, input) => { ${body} })(m, input);
    process.stdout.write(JSON.stringify(out === undefined ? null : out));`;
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', script, JSON.stringify(input)], { encoding: 'utf8', env });
  if (r.status !== 0) throw new Error(`running ${Object.values(modules).join(', ')} failed: ${r.stderr}`);
  return JSON.parse(r.stdout) as T;
}
