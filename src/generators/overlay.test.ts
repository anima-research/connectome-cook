/**
 * Tests for the overlay generator. Uses bun:test.
 *
 * Coverage:
 *   1. Triumvirate example — relative paths happen to resolve under the
 *      assumed in-container CWD (/app), so no overlay needed.  Empty Map.
 *   2. Synthetic pip-editable source — overlay rewrites command to the
 *      venv binary (regardless of where args point).
 *   3. Synthetic recipe with absolute args[0] outside the source's
 *      inContainerPath — overlay rewrites args[0].
 *   4. Synthetic recipe with `command: "npx"` — no overlay.
 */

import { describe, expect, test } from 'bun:test';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { dirname } from 'node:path';
import { generateOverlays } from './overlay.js';
import { walkRecipe } from '../walker.js';
import { detectSources } from '../source-detector.js';
import { collectEnvVars } from '../env-collector.js';
import type {
  BuildOptions,
  McpSource,
  WalkResult,
} from '../types.js';
import type { Recipe } from '../vendor/recipe.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const TRIUMVIRATE = resolve(
  HERE,
  '..',
  '..',
  'examples',
  'triumvirate',
  'recipes',
  'triumvirate.json',
);

function makeOptions(overrides: Partial<BuildOptions> = {}): BuildOptions {
  return {
    outDir: '/tmp/cook-out',
    noPrompts: true,
    strict: false,
    pinRefs: false,
    ...overrides,
  };
}

describe('generateOverlays — triumvirate example', () => {
  test('emits one overlay (ddg pip-editable → venv-binary rewrite)', async () => {
    const walks = await walkRecipe(TRIUMVIRATE);
    const sources = detectSources(walks, { strict: false });
    const envVars = collectEnvVars(walks);

    const overlays = generateOverlays({
      walks,
      sources,
      envVars,
      options: makeOptions(),
    });

    // zulip needs no overlay: clerk and miner both reference
    // `../zulip_mcp/build/index.js`, which resolves to `/zulip_mcp/build/index.js`
    // from the conductor's CWD `/app` — exactly where the source ends up.
    // ddg is pip-editable, so its command is rewritten to the in-container
    // venv binary — that's the single overlay.
    expect(overlays.size).toBe(1);
  });
});

describe('generateOverlays — pip-editable rewrites command to venv binary', () => {
  test('always emits an overlay even if args path is fine', () => {
    const recipePath = '/synthetic/pipy/recipe.json';
    const recipe: Recipe = {
      name: 'pipy-svc',
      agent: { systemPrompt: 'p' },
      mcpServers: {
        pipy: {
          command: 'python3',
          args: ['-m', 'pipy_svc'],
          source: {
            url: 'https://example.com/pipy.git',
            install: 'pip-editable',
          },
        },
      },
    };

    const walk: WalkResult = { path: recipePath, recipe };
    const sources = detectSources([walk], { strict: false });
    expect(sources).toHaveLength(1);
    expect(sources[0]!.install).toEqual({ kind: 'pip-editable' });
    expect(sources[0]!.inContainerPath).toBe('/pipy');

    const overlays = generateOverlays({
      walks: [walk],
      sources,
      envVars: [],
      options: makeOptions(),
    });

    expect(overlays.size).toBe(1);
    const overlay = overlays.get(recipePath)!;
    expect(overlay).toBeDefined();
    expect(overlay.mcpServers).toEqual({
      pipy: {
        command: '/pipy/.venv/bin/python3',
      },
    });
  });

  test('does not double-rewrite when command already points at the venv', () => {
    const recipePath = '/synthetic/already/recipe.json';
    const recipe: Recipe = {
      name: 'already-correct',
      agent: { systemPrompt: 'p' },
      mcpServers: {
        srv: {
          command: '/foo/.venv/bin/python3',
          args: ['-m', 'foo'],
          source: {
            url: 'https://example.com/foo.git',
            install: 'pip-editable',
            inContainer: { path: '/foo' },
          },
        },
      },
    };

    const walk: WalkResult = { path: recipePath, recipe };
    const sources = detectSources([walk], { strict: false });

    const overlays = generateOverlays({
      walks: [walk],
      sources,
      envVars: [],
      options: makeOptions(),
    });

    expect(overlays.size).toBe(0);
  });
});

describe('generateOverlays — args path rewrites for non-matching layout', () => {
  test('absolute args[0] outside inContainerPath gets rewritten', () => {
    const recipePath = '/synthetic/abs/recipe.json';
    const recipe: Recipe = {
      name: 'abs-mismatch',
      agent: { systemPrompt: 'p' },
      mcpServers: {
        thing: {
          command: 'node',
          // Operator wrote an absolute path; cook will install at /thing,
          // not /opt/wrong/thing.
          args: ['/opt/wrong/thing/build/index.js'],
          source: {
            url: 'https://example.com/thing.git',
            install: 'npm',
            inContainer: { path: '/thing' },
          },
        },
      },
    };

    const walk: WalkResult = { path: recipePath, recipe };
    const sources = detectSources([walk], { strict: false });
    expect(sources[0]!.inContainerPath).toBe('/thing');

    const overlays = generateOverlays({
      walks: [walk],
      sources,
      envVars: [],
      options: makeOptions(),
    });

    expect(overlays.size).toBe(1);
    const overlay = overlays.get(recipePath)!;
    expect(overlay.mcpServers).toEqual({
      thing: {
        args: ['/thing/build/index.js'],
      },
    });
  });

  test('relative args[0] that resolves wrong gets rewritten', () => {
    const recipePath = '/synthetic/relwrong/recipe.json';
    const recipe: Recipe = {
      name: 'rel-wrong',
      agent: { systemPrompt: 'p' },
      mcpServers: {
        thing: {
          command: 'node',
          // From CWD=/app, `./thing/build/index.js` resolves to
          // /app/thing/build/index.js — but cook installs at /thing.
          args: ['./thing/build/index.js'],
          source: {
            url: 'https://example.com/thing.git',
            install: 'npm',
          },
        },
      },
    };

    const walk: WalkResult = { path: recipePath, recipe };
    const sources = detectSources([walk], { strict: false });

    const overlays = generateOverlays({
      walks: [walk],
      sources,
      envVars: [],
      options: makeOptions(),
    });

    expect(overlays.size).toBe(1);
    const overlay = overlays.get(recipePath)!;
    expect(overlay.mcpServers).toEqual({
      thing: {
        args: ['/thing/build/index.js'],
      },
    });
  });
});

describe('generateOverlays — npx/uvx never get an overlay', () => {
  test('command="npx" yields no overlay even with weird args', () => {
    const recipePath = '/synthetic/npx/recipe.json';
    const recipe: Recipe = {
      name: 'npx-thing',
      agent: { systemPrompt: 'p' },
      mcpServers: {
        gitlab: {
          command: 'npx',
          args: ['-y', '@zereight/mcp-gitlab'],
        },
      },
    };

    const walk: WalkResult = { path: recipePath, recipe };
    const sources = detectSources([walk], { strict: false });

    // npx commands without a `source` block are skipped by source-detector,
    // so there's no source → no overlay candidate.
    expect(sources).toEqual([]);

    const overlays = generateOverlays({
      walks: [walk],
      sources,
      envVars: [],
      options: makeOptions(),
    });

    expect(overlays.size).toBe(0);
  });

  test('command="npx" with an explicit source still yields no overlay', () => {
    // Edge case: operator added a source block to an npx server (perhaps
    // by mistake or for build-time pre-cache).  Source-detector keeps the
    // source; overlay generator should still skip because runtime fetch
    // means args don't reference disk paths.
    const recipePath = '/synthetic/npx-src/recipe.json';
    const recipe: Recipe = {
      name: 'npx-with-source',
      agent: { systemPrompt: 'p' },
      mcpServers: {
        gitlab: {
          command: 'npx',
          args: ['-y', '@zereight/mcp-gitlab'],
          source: {
            url: 'https://github.com/zereight/mcp-gitlab.git',
            install: 'npm',
          },
        },
      },
    };

    const walk: WalkResult = { path: recipePath, recipe };
    const sources: McpSource[] = detectSources([walk], { strict: false });
    expect(sources).toHaveLength(1);

    const overlays = generateOverlays({
      walks: [walk],
      sources,
      envVars: [],
      options: makeOptions(),
    });

    expect(overlays.size).toBe(0);
  });
});

describe('generateOverlays — http/websocket transports skipped', () => {
  test('mcpServer with `url` but no `command` yields no overlay', () => {
    const recipePath = '/synthetic/http/recipe.json';
    const recipe: Recipe = {
      name: 'http-thing',
      agent: { systemPrompt: 'p' },
      mcpServers: {
        api: {
          url: 'http://localhost:8080/mcp',
          transport: 'websocket',
        },
      },
    };

    const walk: WalkResult = { path: recipePath, recipe };
    // source-detector emits a sibling-copy entry for any non-npx/uvx
    // server lacking a source block — including url-only (no-command)
    // entries.  The overlay generator must skip them anyway because
    // there's no command to rewrite.
    const sources = detectSources([walk], { strict: false });

    const overlays = generateOverlays({
      walks: [walk],
      sources,
      envVars: [],
      options: makeOptions(),
    });

    expect(overlays.size).toBe(0);
  });
});

describe('generateOverlays — strict vs non-strict ambiguous fallback behavior', () => {
  function makeAmbiguousWalk(
    recipePath: string,
    serverName: string,
    args: string[],
    inContainerPath = '/thing',
  ): WalkResult {
    return {
      path: recipePath,
      recipe: {
        name: `ambiguous-${serverName}`,
        agent: { systemPrompt: 'p' },
        mcpServers: {
          [serverName]: {
            command: 'node',
            args,
            source: {
              url: `https://example.com/${serverName}.git`,
              install: 'npm',
              inContainer: { path: inContainerPath },
            },
          },
        },
      },
    };
  }

  test('non-strict mode emits heuristic fallback overlay when args[0] lacks the source basename segment', () => {
    const walk = makeAmbiguousWalk(
      '/synthetic/fallback/recipe.json',
      'thing',
      ['/opt/legacy/build/index.js', '--stdio'],
      '/thing',
    );
    const sources = detectSources([walk], { strict: false });

    const overlays = generateOverlays({
      walks: [walk],
      sources,
      envVars: [],
      options: makeOptions({ strict: false }),
    });

    expect(overlays.size).toBe(1);
    expect(overlays.get(walk.path)?.mcpServers).toEqual({
      thing: {
        args: ['/thing/opt/legacy/build/index.js', '--stdio'],
      },
    });
  });

  test('strict mode refuses ambiguous fallback rewrites with recipe, server, arg, and target path', () => {
    const walk = makeAmbiguousWalk(
      '/synthetic/strict-fallback/recipe.json',
      'thing',
      ['/opt/legacy/build/index.js'],
      '/thing',
    );
    const sources = detectSources([walk], { strict: true });

    expect(() =>
      generateOverlays({
        walks: [walk],
        sources,
        envVars: [],
        options: makeOptions({ strict: true }),
      }),
    ).toThrow(/ambiguous overlay path rewrite \(strict mode\)/);

    try {
      generateOverlays({
        walks: [walk],
        sources,
        envVars: [],
        options: makeOptions({ strict: true }),
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      expect(msg).toContain('/synthetic/strict-fallback/recipe.json :: thing');
      expect(msg).toContain('args[0]="/opt/legacy/build/index.js"');
      expect(msg).toContain('inContainerPath="/thing"');
      expect(msg).toContain('--strict');
    }
  });

  test('strict mode aggregates all ambiguous fallbacks across multiple recipes into one error', () => {
    const walkA = makeAmbiguousWalk(
      '/synthetic/multi/a.json',
      'alpha',
      ['./elsewhere/index.js'],
      '/alpha',
    );
    const walkB = makeAmbiguousWalk(
      '/synthetic/multi/b.json',
      'beta',
      ['/srv/other/main.js'],
      '/beta',
    );
    const sources = detectSources([walkA, walkB], { strict: true });

    let caught = '';
    try {
      generateOverlays({
        walks: [walkA, walkB],
        sources,
        envVars: [],
        options: makeOptions({ strict: true }),
      });
    } catch (err) {
      caught = err instanceof Error ? err.message : String(err);
    }

    expect(caught).toContain('/synthetic/multi/a.json :: alpha');
    expect(caught).toContain('/synthetic/multi/b.json :: beta');
  });

  test('strict mode allows unambiguous segment-matched rewrites', () => {
    const walk = makeAmbiguousWalk(
      '/synthetic/strict-ok/recipe.json',
      'thing',
      ['/opt/wrong/thing/build/index.js'],
      '/thing',
    );
    const sources = detectSources([walk], { strict: true });

    const overlays = generateOverlays({
      walks: [walk],
      sources,
      envVars: [],
      options: makeOptions({ strict: true }),
    });

    expect(overlays.size).toBe(1);
    expect(overlays.get(walk.path)?.mcpServers).toEqual({
      thing: {
        args: ['/thing/build/index.js'],
      },
    });
  });
});

describe('generateOverlays — pip-editable script path rewriting', () => {
  test('rewrites both command and script args[0] for Python interpreter invocations', () => {
    const recipePath = '/synthetic/pip-script/recipe.json';
    const walk: WalkResult = {
      path: recipePath,
      recipe: {
        name: 'pip-script',
        agent: { systemPrompt: 'p' },
        mcpServers: {
          pipy: {
            command: 'python3',
            args: ['./pipy/src/server.py', '--stdio'],
            source: {
              url: 'https://example.com/pipy.git',
              install: 'pip-editable',
            },
          },
        },
      },
    };
    const sources = detectSources([walk], { strict: true });

    const overlays = generateOverlays({
      walks: [walk],
      sources,
      envVars: [],
      options: makeOptions({ strict: true }),
    });

    expect(overlays.get(recipePath)?.mcpServers).toEqual({
      pipy: {
        command: '/pipy/.venv/bin/python3',
        args: ['/pipy/src/server.py', '--stdio'],
      },
    });
  });

  test('rewrites script args[0] even when venv python command is already set', () => {
    const recipePath = '/synthetic/pip-venv-script/recipe.json';
    const walk: WalkResult = {
      path: recipePath,
      recipe: {
        name: 'pip-venv-script',
        agent: { systemPrompt: 'p' },
        mcpServers: {
          pipy: {
            command: '/pipy/.venv/bin/python3',
            args: ['/opt/old/pipy/server.py'],
            source: {
              url: 'https://example.com/pipy.git',
              install: 'pip-editable',
            },
          },
        },
      },
    };
    const sources = detectSources([walk], { strict: true });

    const overlays = generateOverlays({
      walks: [walk],
      sources,
      envVars: [],
      options: makeOptions({ strict: true }),
    });

    expect(overlays.get(recipePath)?.mcpServers).toEqual({
      pipy: {
        args: ['/pipy/server.py'],
      },
    });
  });

  test('strict mode refuses ambiguous script path on Python pip-editable server', () => {
    const recipePath = '/synthetic/pip-ambiguous/recipe.json';
    const walk: WalkResult = {
      path: recipePath,
      recipe: {
        name: 'pip-ambiguous',
        agent: { systemPrompt: 'p' },
        mcpServers: {
          pipy: {
            command: 'python3',
            args: ['/opt/unrelated/server.py'],
            source: {
              url: 'https://example.com/pipy.git',
              install: 'pip-editable',
            },
          },
        },
      },
    };
    const sources = detectSources([walk], { strict: true });

    expect(() =>
      generateOverlays({
        walks: [walk],
        sources,
        envVars: [],
        options: makeOptions({ strict: true }),
      }),
    ).toThrow(/ambiguous overlay path rewrite \(strict mode\)/);
  });

  test('non-Python pip-editable console script rewrites command only and leaves subcommand args untouched', () => {
    const recipePath = '/synthetic/pip-console/recipe.json';
    const walk: WalkResult = {
      path: recipePath,
      recipe: {
        name: 'pip-console',
        agent: { systemPrompt: 'p' },
        mcpServers: {
          ddg: {
            command: 'duckduckgo-mcp-server',
            args: ['serve', '--transport', 'stdio'],
            source: {
              url: 'https://example.com/duckduckgo-mcp-server.git',
              install: 'pip-editable',
            },
          },
        },
      },
    };
    const sources = detectSources([walk], { strict: true });

    const overlays = generateOverlays({
      walks: [walk],
      sources,
      envVars: [],
      options: makeOptions({ strict: true }),
    });

    expect(overlays.get(recipePath)?.mcpServers).toEqual({
      ddg: {
        command: '/duckduckgo-mcp-server/.venv/bin/duckduckgo-mcp-server',
      },
    });
  });
});

describe('generateOverlays — npm-global sources skipped', () => {
  test('npm-global source with bare binary command and positional arg yields no overlay even in strict mode', () => {
    const recipePath = '/synthetic/npm-global/recipe.json';
    const walk: WalkResult = {
      path: recipePath,
      recipe: {
        name: 'npm-global-srv',
        agent: { systemPrompt: 'p' },
        mcpServers: {
          wiki: {
            command: 'mediawiki-mcp-server',
            args: ['serve'],
            source: {
              npm: '@professional-wiki/mediawiki-mcp-server@0.12.0',
            },
          },
        },
      },
    };
    const sources = detectSources([walk], { strict: true });

    const overlays = generateOverlays({
      walks: [walk],
      sources,
      envVars: [],
      options: makeOptions({ strict: true }),
    });

    expect(overlays.size).toBe(0);
  });
});
