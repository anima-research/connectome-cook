/**
 * Machine-readable recipe check report (`cook check --json`).
 *
 * Pure inspection pipeline (no prompts, no writes, no network beyond URL
 * recipe loading): walks the recipe tree, detects MCP sources and extensions,
 * collects `${VAR}` references, and verifies overlay generation (including
 * `--strict` refusal of ambiguous overlay fallback rewrites).
 */

import { walkRecipe } from './walker.js';
import { detectSources } from './source-detector.js';
import { detectExtensions } from './extension-detector.js';
import { collectEnvVars } from './env-collector.js';
import { generateOverlays } from './generators/overlay.js';
import type {
  EnvVar,
  LocalExtension,
  McpSource,
  Recipe,
  WalkResult,
} from './types.js';

export interface CheckRecipeOptions {
  strict: boolean;
  /** Optional warning sink; warnings are also always collected on the report. */
  warn?: (message: string) => void;
}

export interface CheckReportSuccess {
  ok: true;
  strict: boolean;
  recipePath: string;
  recipes: Array<{ path: string; name: string }>;
  sources: McpSource[];
  extensions: {
    git: McpSource[];
    local: LocalExtension[];
  };
  envVars: EnvVar[];
  overlays: Record<string, Partial<Recipe>>;
  warnings: string[];
}

export interface CheckReportFailure {
  ok: false;
  strict: boolean;
  recipePath: string;
  stage: 'walk' | 'sources' | 'extensions' | 'overlays';
  error: string;
  warnings: string[];
}

export type CheckReport = CheckReportSuccess | CheckReportFailure;

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Inspect a recipe (and any fleet descendants) and return a JSON-serializable
 * report describing what `cook` would build, or the first failure stage.
 */
export async function checkRecipe(
  recipePath: string,
  options: CheckRecipeOptions,
): Promise<CheckReport> {
  const warnings: string[] = [];
  const warn = (message: string): void => {
    warnings.push(message);
    options.warn?.(message);
  };

  let walks: WalkResult[];
  try {
    walks = await walkRecipe(recipePath);
  } catch (err) {
    return {
      ok: false,
      strict: options.strict,
      recipePath,
      stage: 'walk',
      error: errorMessage(err),
      warnings,
    };
  }

  let sources: McpSource[];
  try {
    sources = detectSources(walks, { strict: options.strict, warn });
  } catch (err) {
    return {
      ok: false,
      strict: options.strict,
      recipePath,
      stage: 'sources',
      error: errorMessage(err),
      warnings,
    };
  }

  let detectedExts: ReturnType<typeof detectExtensions>;
  try {
    detectedExts = detectExtensions(walks, { strict: options.strict, warn });
  } catch (err) {
    return {
      ok: false,
      strict: options.strict,
      recipePath,
      stage: 'extensions',
      error: errorMessage(err),
      warnings,
    };
  }

  const envVars = collectEnvVars(walks);

  let overlays: Map<string, Partial<Recipe>>;
  try {
    overlays = generateOverlays({
      walks,
      sources: [...sources, ...detectedExts.gitExtensions],
      localExtensions: detectedExts.localExtensions,
      envVars,
      options: {
        outDir: '',
        noPrompts: true,
        strict: options.strict,
        pinRefs: false,
      },
    });
  } catch (err) {
    return {
      ok: false,
      strict: options.strict,
      recipePath,
      stage: 'overlays',
      error: errorMessage(err),
      warnings,
    };
  }

  return {
    ok: true,
    strict: options.strict,
    recipePath,
    recipes: walks.map((w) => ({ path: w.path, name: w.recipe.name })),
    sources,
    extensions: {
      git: detectedExts.gitExtensions,
      local: detectedExts.localExtensions,
    },
    envVars,
    overlays: Object.fromEntries(overlays),
    warnings,
  };
}
