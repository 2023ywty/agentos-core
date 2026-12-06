import { readFile } from 'node:fs/promises';
import { resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

export interface StaticAssetSpec {
  file: string;
  mime: string;
}

const JS_MIME = 'text/javascript; charset=utf-8';

/**
 * Explicit fail-closed allowlist of browser ES module paths under `src/api/public/`.
 * Unlisted paths (including traversal attempts) always return 404.
 */
export const STATIC_JS_MODULES: readonly string[] = [
  '/app.js',
  '/js/constants.js',
  '/js/state.js',
  '/js/dom.js',
  '/js/api.js',
  '/js/realtime.js',
  '/js/store.js',
  '/js/chrome.js',
  '/js/views/workbench.js',
  '/js/views/workbench-modals.js',
  '/js/views/goals.js',
  '/js/views/goals-dag.js',
  '/js/views/goals-node-card.js',
  '/js/views/goals-delivery.js',
  '/js/views/goals-modals.js',
  '/js/views/decisions.js',
  '/js/views/harnesses.js',
  '/js/views/agents.js',
  '/js/views/projects.js',
  '/js/views/evals.js',
  '/js/views/evals-modals.js',
  '/js/views/policies.js',
  '/js/views/audit.js',
];

const STATIC_ASSET_ROUTES = new Map<string, StaticAssetSpec>([
  ['/', { file: 'index.html', mime: 'text/html; charset=utf-8' }],
  ['/index.html', { file: 'index.html', mime: 'text/html; charset=utf-8' }],
  ['/style.css', { file: 'style.css', mime: 'text/css; charset=utf-8' }],
  ...STATIC_JS_MODULES.map((route): [string, StaticAssetSpec] => [route, { file: route.slice(1), mime: JS_MIME }]),
]);

export const STATIC_SECURITY_HEADERS = {
  'Content-Security-Policy':
    "default-src 'self'; style-src 'self'; script-src 'self'; connect-src 'self' ws://127.0.0.1:* http://127.0.0.1:*; frame-ancestors 'none'",
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Cache-Control': 'no-store',
} as const;

export function resolveStaticRoute(pathname: string): StaticAssetSpec | undefined {
  return STATIC_ASSET_ROUTES.get(pathname);
}

export async function loadStaticAsset(relPath: string): Promise<Buffer | null> {
  if (!relPath || relPath.includes('..') || relPath.includes('\0') || relPath.startsWith('/')) {
    return null;
  }
  const publicRoots = [
    fileURLToPath(new URL('./public/', import.meta.url)),
    fileURLToPath(new URL('../../../src/api/public/', import.meta.url)),
  ];
  for (const root of publicRoots) {
    const absRoot = resolve(root);
    const target = resolve(absRoot, relPath);
    if (!target.startsWith(absRoot + sep)) {
      continue;
    }
    try {
      return await readFile(target);
    } catch {
      // Try next fallback location
    }
  }
  return null;
}
