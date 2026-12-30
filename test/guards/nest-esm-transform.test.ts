/**
 * Nest 12 ships only ES modules, and jest's own loader cannot `require` one, so `test/helpers/nest-esm-transform.js` compiles the `@nestjs` packages for it.
 * Every suite that builds a Nest app already proves the ordinary path; these cases call the transformer directly for the parts such a suite would only show as
 * a parse error somewhere inside `node_modules`: what becomes of `import.meta`, and when jest may reuse a cached result.
 */
// Makes this file a module: it imports nothing, and a script's top-level names are global to the whole type check.
export {};

type NestTransformer = {
  process(source: string, filename: string): { code: string };
  getCacheKey(source: string, filename: string): string;
};

const transformer = require('../helpers/nest-esm-transform.js') as NestTransformer;

/** Runs compiled code the way a CommonJS loader does, and returns what it exported. */
const run = (code: string, filename: string): Record<string, unknown> => {
  const exports: Record<string, unknown> = {};
  new Function('exports', 'require', '__filename', code)(exports, require, filename);
  return exports;
};

describe('nest-esm-transform', () => {
  it('compiles an ES module to CommonJS', () => {
    const { code } = transformer.process('export const a = 1;', '/x/y.js');
    expect(run(code, '/x/y.js').a).toBe(1);
  });

  it('replaces import.meta.url with the file URL of __filename', () => {
    const { code } = transformer.process('export const u = import.meta.url;', '/x/y.js');
    expect(code).not.toContain('import.meta');
    expect(run(code, '/x/y.js').u).toBe('file:///x/y.js');
  });

  it.each(['import.meta.dirname', 'import.meta'])('throws on %s, naming the file', (expression) => {
    expect(() => transformer.process(`export const d = ${expression};`, '/x/y.js')).toThrow('/x/y.js');
  });

  // `load-package.util.js` names `import.meta.url` in a doc comment too, so the refusal has to be about code, not about text.
  it('ignores import.meta in a comment or a string', () => {
    const { code } = transformer.process("/* import.meta.dirname */ export const s = 'import.meta.dirname';", '/x/y.js');
    expect(run(code, '/x/y.js').s).toBe('import.meta.dirname');
  });

  it('gives equal input the same cache key, and another source or file name another one', () => {
    const key = transformer.getCacheKey('export const a = 1;', '/x/y.js');
    expect(transformer.getCacheKey('export const a = 1;', '/x/y.js')).toBe(key);
    expect(transformer.getCacheKey('export const a = 2;', '/x/y.js')).not.toBe(key);
    expect(transformer.getCacheKey('export const a = 1;', '/x/z.js')).not.toBe(key);
  });
});
