/**
 * A jest transformer that compiles the `@nestjs` packages from ES modules to CommonJS (`jest.config.ts` applies it to nothing else).
 *
 * Nest 12 ships only ES modules. Node loads those through `require`, so the built server needs no help, but jest has a module loader of its own that parses
 * every file as CommonJS and stops at the first `import`. `ts-jest` with `allowJs` is not enough: TypeScript leaves `import.meta` as it is in CommonJS output,
 * where it is a syntax error, and Nest reads `import.meta.url` in `common/utils/load-package.util.js`. So this file rewrites that one property and refuses any
 * other use of `import.meta`, by file name: a later Nest that adds one then fails with a reason instead of a parse error deep in `node_modules`.
 *
 * Plain JavaScript, because jest loads a transformer before any transform exists to compile it.
 */
const { createHash } = require('node:crypto');

const ts = require('typescript');

/** Part of the cache key: raise it whenever this file changes what it writes, or jest keeps serving the old output. */
const VERSION = '1';

const isImportMeta = (node) => ts.isMetaProperty(node) && node.keywordToken === ts.SyntaxKind.ImportKeyword;

/** Works on the syntax tree, not the text, because Nest also names `import.meta.url` in doc comments. */
const replaceImportMeta = (filename) => (context) => (sourceFile) => {
  const { factory } = context;
  const visit = (node) => {
    if (ts.isPropertyAccessExpression(node) && isImportMeta(node.expression) && node.name.text === 'url') {
      // require('node:url').pathToFileURL(__filename).href
      const nodeUrl = factory.createCallExpression(factory.createIdentifier('require'), undefined, [factory.createStringLiteral('node:url')]);
      const toFileUrl = factory.createPropertyAccessExpression(nodeUrl, 'pathToFileURL');
      const fileUrl = factory.createCallExpression(toFileUrl, undefined, [factory.createIdentifier('__filename')]);
      return factory.createPropertyAccessExpression(fileUrl, 'href');
    }
    if (isImportMeta(node)) {
      throw new Error(`nest-esm-transform: ${filename} uses import.meta for something other than import.meta.url, which has no CommonJS form here`);
    }
    return ts.visitEachChild(node, visit, context);
  };
  return ts.visitNode(sourceFile, visit);
};

module.exports = {
  process(source, filename) {
    const { outputText } = ts.transpileModule(source, {
      fileName: filename,
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
      transformers: { before: [replaceImportMeta(filename)] }
    });
    return { code: outputText };
  },

  getCacheKey(source, filename) {
    return createHash('sha256').update([VERSION, ts.version, filename, source].join('\0')).digest('hex');
  }
};
