// issue #108: `garden.json` tells the umbrella what pleach is and how to get it.
// It repeats facts other files own, so each is compared with its owner here. The
// schema is the umbrella's (contracts/manifest.schema.json in jahala/plotplot).
import { describe, expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import manifest from '../../garden.json';
import pkg from '../../package.json';

describe('garden.json', () => {
  test('names the package, its version, its command and its repository', () => {
    expect(manifest.name).toBe(pkg.name);
    expect(manifest.version).toBe(pkg.version);
    expect(Object.keys(pkg.bin)).toEqual([manifest.faces.cli]);
    expect(pkg.repository.url).toBe(`git+${manifest.install.git.url}.git`);
  });

  test('pins the release by a full commit, and names a skill that ships', () => {
    expect(manifest.install.git.rev).toMatch(/^[0-9a-f]{40}$/);
    expect(existsSync(join(import.meta.dir, '../..', manifest.faces.skill))).toBe(true);
    expect(pkg.files.some((shipped) => manifest.faces.skill.startsWith(shipped))).toBe(true);
  });
});
