import { readFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * `@types/node` follows the major of the `engines.node` floor, the oldest Node this repo allows. Types for a newer major let a call through that the floor does
 * not have, and types for an older one hide calls it does have. Nothing else ties the two numbers together, which is how the types stayed on 20 under a floor
 * of 22 (#1102). The minor is left out on purpose: pinning it would stop the fixes to the types as well.
 */

/** What is wrong with the pair, or `null` when the majors agree. A range this cannot read is an answer too, so an odd spelling never passes in silence. */
function nodeTypesProblem(typesRange: string, enginesRange: string): string | null {
  const types = /^[\^~]?(\d+)\.\d+\.\d+$/.exec(typesRange)?.[1];
  const floor = /^>=\s*(\d+)(?:\.\d+){0,2}$/.exec(enginesRange)?.[1];
  if (!types) return `cannot read a major from the @types/node range "${typesRange}": write it as ^<major>.<minor>.<patch>`;
  if (!floor) return `cannot read a floor from the engines.node range "${enginesRange}": write it as >=<major>.<minor>`;
  if (types === floor) return null;
  return `@types/node is on major ${types} and the engines.node floor is on major ${floor}: move both together (docs/workflows/development.md)`;
}

describe('@types/node follows the engines.node floor', () => {
  it('holds in the real package.json', () => {
    const pkg = JSON.parse(readFileSync(join(__dirname, '..', '..', 'package.json'), 'utf8'));
    expect(nodeTypesProblem(pkg.devDependencies['@types/node'], pkg.engines.node)).toBeNull();
  });

  it('agrees when both are on one major, whatever the minors are', () => {
    expect(nodeTypesProblem('^22.20.8', '>=22.13')).toBeNull();
  });

  it('refuses types newer than the floor, naming both majors', () => {
    const problem = nodeTypesProblem('^24.0.0', '>=22.13');
    expect(problem).toContain('major 24');
    expect(problem).toContain('major 22');
    expect(problem).toContain('move both together');
  });

  it('refuses types older than the floor', () => {
    const problem = nodeTypesProblem('^20.19.43', '>=22.13');
    expect(problem).toContain('major 20');
    expect(problem).toContain('major 22');
  });

  it.each([
    ['latest', '>=22.13', 'latest'],
    ['>=22.0.0', '>=22.13', '>=22.0.0'],
    ['^22.20.8', '*', '*']
  ])('refuses a range it cannot read: types %s, engines %s', (types, engines, named) => {
    expect(nodeTypesProblem(types, engines)).toContain(`cannot read`);
    expect(nodeTypesProblem(types, engines)).toContain(`"${named}"`);
  });
});
