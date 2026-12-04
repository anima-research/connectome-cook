/**
 * Tests for the machine-readable check report (`cook check --json`).
 */

import { describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkRecipe } from './check-report.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const TRIUMVIRATE = resolve(
  HERE,
  '..',
  'examples',
  'triumvirate',
  'recipes',
  'triumvirate.json',
);

function withTempRecipe(recipe: unknown, fn: (recipePath: string) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'cook-check-'));
  const recipePath = join(dir, 'recipe.json');
  writeFileSync(recipePath, JSON.stringify(recipe, null, 2));
  return fn(recipePath).finally(() => rmSync(dir, { recursive: true, force: true }));
}

describe('checkRecipe', () => {
  test('produces a JSON-serializable report for the triumvirate example', async () => {
    const report = await checkRecipe(TRIUMVIRATE, { strict: false });
    expect(report.ok).toBe(true);
    if (!report.ok) return;

    expect(report.strict).toBe(false);
    expect(report.recipes.length).toBeGreaterThanOrEqual(4);
    expect(report.sources.length).toBeGreaterThan(0);
    expect(report.envVars.length).toBeGreaterThan(0);
    expect(Object.keys(report.overlays).length).toBe(1);

    // Round-trips cleanly through JSON.stringify / JSON.parse.
    const parsed = JSON.parse(JSON.stringify(report)) as typeof report;
    expect(parsed.ok).toBe(true);
    expect(parsed.recipes).toEqual(report.recipes);
  });

  test('fails at overlays stage under --strict when fallback rewrite is ambiguous, succeeds when non-strict', async () => {
    await withTempRecipe(
      {
        name: 'ambiguous-check',
        agent: { systemPrompt: 'p' },
        mcpServers: {
          thing: {
            command: 'node',
            args: ['/opt/legacy/build/index.js'],
            source: {
              url: 'https://example.com/thing.git',
              install: 'npm',
              inContainer: { path: '/thing' },
            },
          },
        },
      },
      async (recipePath) => {
        const loose = await checkRecipe(recipePath, { strict: false });
        expect(loose.ok).toBe(true);
        if (loose.ok) {
          expect(loose.overlays[recipePath]?.mcpServers).toEqual({
            thing: { args: ['/thing/opt/legacy/build/index.js'] },
          });
        }

        const strict = await checkRecipe(recipePath, { strict: true });
        expect(strict.ok).toBe(false);
        if (!strict.ok) {
          expect(strict.stage).toBe('overlays');
          expect(strict.error).toContain('ambiguous overlay path rewrite (strict mode)');
          expect(strict.error).toContain('thing');
        }
      },
    );
  });

  test('fails at sources stage under --strict when an MCP server lacks a source block', async () => {
    await withTempRecipe(
      {
        name: 'missing-source',
        agent: { systemPrompt: 'p' },
        mcpServers: {
          local: {
            command: 'node',
            args: ['../local/index.js'],
          },
        },
      },
      async (recipePath) => {
        const loose = await checkRecipe(recipePath, { strict: false });
        expect(loose.ok).toBe(true);

        const strict = await checkRecipe(recipePath, { strict: true });
        expect(strict.ok).toBe(false);
        if (!strict.ok) {
          expect(strict.stage).toBe('sources');
          expect(strict.error).toContain('local');
        }
      },
    );
  });

  test('fails at walk stage when the recipe file does not exist', async () => {
    const report = await checkRecipe('/nonexistent/path/missing-recipe.json', { strict: false });
    expect(report.ok).toBe(false);
    if (!report.ok) {
      expect(report.stage).toBe('walk');
      expect(report.error.length).toBeGreaterThan(0);
    }
  });
});
