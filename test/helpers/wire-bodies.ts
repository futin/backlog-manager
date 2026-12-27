import * as ts from 'typescript';

/**
 * The reader behind `test/guards/wire-types.test.ts`'s write-body cases (#935): it finds every request body the client sends and every one the server reads,
 * and says which are not named by a type `shared/` exports. It parses instead of matching text because the thing to find is an ABSENCE — a call whose body has
 * no `satisfies` — and a regex that must recognise every correct spelling to notice a missing one goes quiet the first time a formatter breaks a line.
 *
 * It takes sources as strings, so the guard's own fixtures run through exactly the code the two trees do.
 */

export interface SourceText {
  /** Repo-relative, `/`-separated. */
  file: string;
  source: string;
}

/** A client function that hands one of its own parameters to a sender: its CALLERS write the body, so they are read in its place. */
export interface Wrapper {
  file: string;
  name: string;
  /** Which argument is the body. */
  bodyArg: number;
}

/** A body sent from a variable, and the shared type that variable's own declaration carries. */
export interface TypedVariable {
  file: string;
  name: string;
  type: string;
}

export interface Problem {
  file: string;
  /** The named function the body is in — what an exception names, because a line number moves. */
  at: string;
  line: number;
  message: string;
}

export interface ClientScan {
  problems: Problem[];
  /** Every shared type a body was found to carry, for the check that the server reads each one. */
  types: string[];
  usedWrappers: string[];
  usedVariables: string[];
}

/** The two senders in `client/src/lib/http.ts`. Both take the body second. */
const SENDERS = ['sendJson', 'postJson'];
const HTTP = 'client/src/lib/http.ts';

export const wrapperKey = (w: Pick<Wrapper, 'file' | 'name'>): string => `${w.file}#${w.name}`;
export const variableKey = (v: TypedVariable): string => `${v.file}#${v.name}: ${v.type}`;
export const problemText = (p: Problem): string => `${p.file}:${p.line} (${p.at}) ${p.message}`;

function parse({ file, source }: SourceText): ts.SourceFile {
  return ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, file.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
}

function visit(node: ts.Node, on: (n: ts.Node) => void): void {
  on(node);
  node.forEachChild((c) => visit(c, on));
}

const lineOf = (sf: ts.SourceFile, node: ts.Node): number => sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
const squash = (text: string): string => text.replace(/\s+/g, ' ').trim();

/** The name a function goes by: its own, or the variable or property it is assigned to, seen through a hook call (`const write = useCallback(async () => …)`). */
function functionName(fn: ts.Node): string | null {
  if ((ts.isFunctionDeclaration(fn) || ts.isMethodDeclaration(fn) || ts.isFunctionExpression(fn)) && fn.name !== undefined) return fn.name.getText();
  let up = fn.parent;
  while (ts.isCallExpression(up) || ts.isParenthesizedExpression(up)) up = up.parent;
  return ts.isVariableDeclaration(up) || ts.isPropertyAssignment(up) || ts.isPropertyDeclaration(up) ? up.name.getText() : null;
}

/** The nearest NAMED function around `node`, for a failure message and for an exception's key. */
function enclosing(node: ts.Node): string {
  for (let up = node.parent; up !== undefined; up = up.parent) {
    const name = ts.isFunctionLike(up) ? functionName(up) : null;
    if (name !== null) return name;
  }
  return '(module)';
}

/** The declaration an identifier reads, looked up scope by scope: the parameter or variable of that name nearest around it. */
function declarationOf(id: ts.Identifier): ts.ParameterDeclaration | ts.VariableDeclaration | null {
  for (let up = id.parent; up !== undefined; up = up.parent) {
    if (ts.isFunctionLike(up)) {
      const param = up.parameters.find((p) => ts.isIdentifier(p.name) && p.name.text === id.text);
      if (param !== undefined) return param;
    }
    if (ts.isBlock(up) || ts.isSourceFile(up) || ts.isCaseClause(up)) {
      for (const s of up.statements) {
        const found = ts.isVariableStatement(s) ? s.declarationList.declarations.find((d) => ts.isIdentifier(d.name) && d.name.text === id.text) : undefined;
        if (found !== undefined) return found;
      }
    }
  }
  return null;
}

/** The shared type names a type node is made of — `X`, `Partial<X>` or a union of them — or `null` when any part of it is something else. */
function sharedNames(type: ts.TypeNode, shared: ReadonlySet<string>): string[] | null {
  if (ts.isParenthesizedTypeNode(type)) return sharedNames(type.type, shared);
  if (ts.isUnionTypeNode(type)) {
    const parts = type.types.map((t) => sharedNames(t, shared));
    return parts.every((p): p is string[] => p !== null) ? parts.flat() : null;
  }
  if (!ts.isTypeReferenceNode(type)) return null;
  const name = type.typeName.getText();
  const [arg] = type.typeArguments ?? [];
  if (name === 'Partial' && arg !== undefined) return sharedNames(arg, shared);
  return shared.has(name) ? [name] : null;
}

/** The type a variable or parameter carries by its own declaration: the annotation, or the `satisfies` its initialiser ends in. */
function declaredType(d: ts.ParameterDeclaration | ts.VariableDeclaration): ts.TypeNode | null {
  if (d.type !== undefined) return d.type;
  let init = d.initializer;
  while (init !== undefined && ts.isParenthesizedExpression(init)) init = init.expression;
  return init !== undefined && ts.isSatisfiesExpression(init) ? init.type : null;
}

/** Reads every write the client makes: each call of a sender or a listed wrapper, and what names the body it passes. */
export function scanClient(
  files: readonly SourceText[],
  opts: { shared: ReadonlySet<string>; wrappers: readonly Wrapper[]; variables: readonly TypedVariable[] }
): ClientScan {
  const { shared, wrappers, variables } = opts;
  const problems: Problem[] = [];
  const types = new Set<string>();
  const usedWrappers = new Set<string>();
  const usedVariables = new Set<string>();

  for (const text of files) {
    const sf = parse(text);
    const { file } = text;
    const fail = (node: ts.Node, message: string): void => void problems.push({ file, at: enclosing(node), line: lineOf(sf, node), message });

    // What a sender is called HERE: the two of `http.ts` by the name this file imported them under (an alias included), a wrapper by its own name in its own
    // file, and an exported wrapper by its import. A `write` or `post` in any other file is that file's own business and is not read.
    const senders = new Map<string, { bodyArg: number; wrapper?: Wrapper }>();
    const own = wrappers.filter((w) => w.file === file);
    for (const w of own) senders.set(w.name, { bodyArg: w.bodyArg, wrapper: w });
    if (file === HTTP) for (const s of SENDERS) senders.set(s, { bodyArg: 1 });
    for (const s of sf.statements) {
      const named = ts.isImportDeclaration(s) ? s.importClause?.namedBindings : undefined;
      if (named === undefined || !ts.isNamedImports(named)) continue;
      for (const el of named.elements) {
        const real = (el.propertyName ?? el.name).text;
        const wrapper = wrappers.find((w) => w.name === real);
        if (SENDERS.includes(real)) senders.set(el.name.text, { bodyArg: 1 });
        else if (wrapper !== undefined) senders.set(el.name.text, { bodyArg: wrapper.bodyArg, wrapper });
      }
    }

    const readBody = (body: ts.Expression, route: string): void => {
      if (ts.isParenthesizedExpression(body)) return readBody(body.expression, route);
      if (ts.isConditionalExpression(body)) {
        readBody(body.whenTrue, route);
        return readBody(body.whenFalse, route);
      }
      if (ts.isSatisfiesExpression(body)) {
        const names = sharedNames(body.type, shared);
        if (names === null) return fail(body, `sends ${route} a body that satisfies ${squash(body.type.getText())}, which no shared/ module exports`);
        names.forEach((n) => types.add(n));
        return;
      }
      if (ts.isObjectLiteralExpression(body)) {
        // `{}` has no field that could be renamed under it.
        if (body.properties.length > 0) fail(body, `sends ${route} an object literal with no \`satisfies <shared type>\``);
        return;
      }
      if (!ts.isIdentifier(body)) return fail(body, `sends ${route} a body this guard cannot read: ${squash(body.getText()).slice(0, 60)}`);
      if (body.text === 'undefined') return;

      const d = declarationOf(body);
      if (d === null) return fail(body, `sends ${route} \`${body.text}\`, whose declaration this guard cannot find`);
      if (ts.isParameter(d)) {
        const name = functionName(d.parent);
        const wrapper = own.find((w) => w.name === name && d.parent.parameters.indexOf(d) === w.bodyArg);
        if (wrapper !== undefined) return void usedWrappers.add(wrapperKey(wrapper));
      }
      const type = declaredType(d);
      const spelled = type === null ? 'no type' : squash(type.getText());
      const row = variables.find((v) => v.file === file && v.name === body.text && v.type === spelled);
      if (row === undefined) {
        const what = ts.isParameter(d) ? `its own parameter \`${body.text}\` (${spelled})` : `the variable \`${body.text}\` (${spelled})`;
        return fail(body, `sends ${route} ${what}: list the function in WRAPPERS, or the variable and its shared type in TYPED_VARIABLES`);
      }
      usedVariables.add(variableKey(row));
      const names = type === null ? null : sharedNames(type, shared);
      if (names === null) return fail(body, `sends ${route} \`${body.text}\`, typed ${spelled}, which no shared/ module exports`);
      names.forEach((n) => types.add(n));
    };

    visit(sf, (node) => {
      if (ts.isCallExpression(node)) {
        const callee = node.expression;
        // `http.sendJson(…)` through a namespace import is the same call.
        const sender = ts.isIdentifier(callee)
          ? senders.get(callee.text)
          : ts.isPropertyAccessExpression(callee) && SENDERS.includes(callee.name.text)
            ? { bodyArg: 1 }
            : undefined;
        if (sender === undefined) return;
        const body = node.arguments[sender.bodyArg];
        if (body !== undefined) readBody(body, squash(node.arguments[0]?.getText() ?? '(no route)'));
      } else if (ts.isIdentifier(node) && senders.has(node.text)) {
        // A sender passed on as a value (`const send = sendJson`) would be called under a name nothing here knows.
        const p = node.parent;
        const isUse =
          (ts.isCallExpression(p) && p.arguments.includes(node)) ||
          (ts.isVariableDeclaration(p) && p.initializer === node) ||
          (ts.isPropertyAssignment(p) && p.initializer === node) ||
          ts.isShorthandPropertyAssignment(p) ||
          ts.isJsxExpression(p);
        if (isUse) fail(node, `passes \`${node.text}\` on as a value, so its calls cannot be read`);
      }
    });
  }
  return { problems, types: [...types].sort(), usedWrappers: [...usedWrappers], usedVariables: [...usedVariables] };
}

/** What names a value that is not an object: such a type has no field to drift. */
const PLAIN = new Set([
  ts.SyntaxKind.UnknownKeyword,
  ts.SyntaxKind.UndefinedKeyword,
  ts.SyntaxKind.StringKeyword,
  ts.SyntaxKind.NumberKeyword,
  ts.SyntaxKind.BooleanKeyword
]);

/**
 * The type aliases in `files` that stand for a union of object types, however they come to one: `A | B`, an intersection holding one, another such alias, or a
 * utility type over one (`Partial<A | B>`). `null` and plain or literal values are no arm, so `X | null` and `'a' | 'b'` are not in it. An arm this cannot
 * resolve counts as an object, which errs towards refusing.
 */
export function unionAliases(files: readonly SourceText[]): Set<string> {
  const aliases = new Map<string, ts.TypeNode>();
  for (const text of files) for (const s of parse(text).statements) if (ts.isTypeAliasDeclaration(s)) aliases.set(s.name.text, s.type);

  const isUnion = (type: ts.TypeNode, seen: readonly string[]): boolean => {
    if (ts.isParenthesizedTypeNode(type)) return isUnion(type.type, seen);
    if (ts.isIntersectionTypeNode(type)) return type.types.some((t) => isUnion(t, seen));
    if (ts.isUnionTypeNode(type))
      return type.types.filter((t) => !PLAIN.has(t.kind) && !ts.isLiteralTypeNode(t)).length > 1 || type.types.some((t) => isUnion(t, seen));
    if (!ts.isTypeReferenceNode(type)) return false;
    const name = type.typeName.getText();
    const alias = seen.includes(name) ? undefined : aliases.get(name);
    if (alias !== undefined) return isUnion(alias, [...seen, name]);
    // The first argument of `Partial`, `Omit`, `Pick` … is the type they reshape; what follows it is a list of keys.
    const [reshaped] = type.typeArguments ?? [];
    return reshaped !== undefined && isUnion(reshaped, seen);
  };
  return new Set([...aliases].filter(([name, type]) => isUnion(type, [name])).map(([name]) => name));
}

/** What the server reader knows of `shared/`: every type name it exports, and which of them `unionAliases` found to be a union. */
export interface SharedTypes {
  names: ReadonlySet<string>;
  unions: ReadonlySet<string>;
}

/**
 * `true` when every object a type names is a shared one: `Unchecked<X>`, `Partial<X>` or `X` itself. Collects the names of X. `Unchecked` of a union is refused,
 * whether it is spelled out or behind a shared alias: it holds the keys of every arm, so a field two arms share goes on compiling when only one of them renames it.
 */
function readsShared(type: ts.TypeNode, shared: SharedTypes, into: Set<string>): boolean {
  if (PLAIN.has(type.kind)) return true;
  if (ts.isLiteralTypeNode(type)) return true;
  if (ts.isParenthesizedTypeNode(type)) return readsShared(type.type, shared, into);
  if (ts.isArrayTypeNode(type)) return readsShared(type.elementType, shared, into);
  if (ts.isUnionTypeNode(type)) return type.types.every((t) => readsShared(t, shared, into));
  if (ts.isTypeReferenceNode(type) && type.typeName.getText() === 'Unchecked') {
    const names = type.typeArguments?.[0] === undefined ? null : sharedNames(type.typeArguments[0], shared.names);
    names?.forEach((n) => into.add(n));
    return names?.length === 1 && !names.some((n) => shared.unions.has(n));
  }
  const names = sharedNames(type, shared.names);
  names?.forEach((n) => into.add(n));
  return names !== null;
}

/** The names a request body goes by in this server, from the route down into the parser it is handed to. */
const BODY_NAMES = new Set(['body', 'raw']);

/**
 * The `body` or `raw` an expression answers, seen through what a read puts around one: parentheses, `!`, `as unknown`, a fallback (`raw ?? {}`) and either
 * branch of a conditional (`typeof raw === 'object' && raw !== null ? raw : {}`, whose test is not looked at). `null` when it answers something else, a cast to
 * any other type included: that cast names a type itself and is judged where it stands.
 */
function bodyIn(e: ts.Expression): ts.Identifier | null {
  if (ts.isIdentifier(e)) return BODY_NAMES.has(e.text) ? e : null;
  if (ts.isParenthesizedExpression(e) || ts.isNonNullExpression(e)) return bodyIn(e.expression);
  if (ts.isAsExpression(e)) return e.type.kind === ts.SyntaxKind.UnknownKeyword ? bodyIn(e.expression) : null;
  if (ts.isConditionalExpression(e)) return bodyIn(e.whenTrue) ?? bodyIn(e.whenFalse);
  if (!ts.isBinaryExpression(e)) return null;
  const op = e.operatorToken.kind;
  if (op === ts.SyntaxKind.AmpersandAmpersandToken) return bodyIn(e.right);
  return op === ts.SyntaxKind.QuestionQuestionToken || op === ts.SyntaxKind.BarBarToken ? (bodyIn(e.left) ?? bodyIn(e.right)) : null;
}

/**
 * Reads every request body the server takes, by the names above: a body under any other name — a parser's own parameter, a variable copied from `raw`, one
 * field's value handed on — is the reviewer's to catch. Four spellings lose the shared type: a `@Body()` parameter typed as anything else, a `body`/`raw` cast
 * to anything else, a variable annotated as anything else and filled from one, and a field read straight off one declared `unknown` — which compiles only behind
 * a type guard that made it a plain record, where every field name is accepted. That last reading takes `raw` in a controller alone, because outside one `raw`
 * is what this server calls a stored document or an upstream answer.
 */
export function scanServer(files: readonly SourceText[], shared: SharedTypes): { problems: Problem[]; types: string[] } {
  const problems: Problem[] = [];
  const types = new Set<string>();
  for (const text of files) {
    const sf = parse(text);
    const fail = (node: ts.Node, message: string): void => void problems.push({ file: text.file, at: enclosing(node), line: lineOf(sf, node), message });
    const isUnknown = (id: ts.Identifier): boolean => {
      if (id.text === 'raw' && !text.file.endsWith('.controller.ts')) return false;
      const d = declarationOf(id);
      return d !== null && ts.isParameter(d) && d.type?.kind === ts.SyntaxKind.UnknownKeyword;
    };
    visit(sf, (node) => {
      if (ts.isParameter(node)) {
        const decorated = (ts.getDecorators(node) ?? []).some((d) => ts.isCallExpression(d.expression) && d.expression.expression.getText() === 'Body');
        if (decorated && (node.type === undefined || !readsShared(node.type, shared, types)))
          fail(node, `takes its body as ${squash(node.type?.getText() ?? 'no type')}, not Unchecked<shared type>`);
      } else if (ts.isAsExpression(node)) {
        const body = bodyIn(node.expression);
        if (body !== null && !readsShared(node.type, shared, types))
          fail(node, `casts \`${body.text}\` to ${squash(node.type.getText())}, not Unchecked<shared type>`);
      } else if (ts.isVariableDeclaration(node) && node.initializer !== undefined) {
        const body = bodyIn(node.initializer);
        if (body === null) return;
        // `const sent: Unchecked<X> = … ? raw : {}` names the type by annotation, with no cast to read above; so does an inline type in its place.
        if (node.type !== undefined) {
          if (!readsShared(node.type, shared, types)) fail(node, `reads \`${body.text}\` as ${squash(node.type.getText())}, not Unchecked<shared type>`);
        } else if (ts.isObjectBindingPattern(node.name) && isUnknown(body))
          fail(node, `reads ${squash(node.name.getText())} off \`${body.text}\` with no Unchecked<shared type>`);
      } else if (ts.isCallExpression(node) && node.typeArguments !== undefined && node.arguments.some((a) => bodyIn(a) !== null)) {
        // `fieldsOf<X>(body)`: the generic reader is told the type at each call, so the call is where it is named.
        for (const t of node.typeArguments) sharedNames(t, shared.names)?.forEach((n) => types.add(n));
      } else if (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) {
        const body = bodyIn(node.expression);
        if (body !== null && isUnknown(body)) fail(node, `reads \`${squash(node.getText())}\` with no Unchecked<shared type>`);
      }
    });
  }
  return { problems, types: [...types].sort() };
}
