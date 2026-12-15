import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { cases, materialize } from './test-support/host-env-equivalence.js';

// The released version changes with every `npm version`: read it, don't pin it.
// The fixtures were captured at 0.0.1; only that lock field is substituted.
const PACKAGE_VERSION = (JSON.parse(readFileSync(resolve(import.meta.dir, '../package.json'), 'utf8')) as { version: string }).version;

for (const scenario of cases) {
  test(`main CLI equivalence: .env bytes/mode, recipes and lock (${scenario})`, () => {
    const expected = JSON.parse(readFileSync(resolve(import.meta.dir,
      `../test/fixtures/host-env-main/${scenario}.json`), 'utf-8'));
    expected.lock = expected.lock.replace('"packageVersion": "0.0.1"', `"packageVersion": ${JSON.stringify(PACKAGE_VERSION)}`);
    expect(materialize(resolve(import.meta.dir, '../bin/cook'), scenario)).toEqual(expected);
  });
}
