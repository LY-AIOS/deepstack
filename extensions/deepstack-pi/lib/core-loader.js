/**
 * Resilient async loader for DeepStack core `lib/*.mjs` modules.
 *
 * Allows `@deepstack/pi-extension` to load cleanly both:
 * - inside the root `deepstack` package / repository (`../../lib/*.mjs`), and
 * - as a standalone unpacked tarball (`DEEPSTACK_ROOT` or fail-closed fallback without ERR_MODULE_NOT_FOUND).
 *
 * Pure async ESM: zero fs.*Sync, zero spawnSync, zero createRequire, zero network calls.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const cacheByRoot = new Map();

async function importOptionalMjsAsync(absPath) {
  try {
    const st = await fs.stat(absPath);
    if (!st.isFile()) return null;
    return await import(pathToFileURL(absPath).href);
  } catch {
    return null;
  }
}

export async function loadCoreModulesAsync(deepstackRoot) {
  const resolvedRoot = path.resolve(deepstackRoot);
  if (cacheByRoot.has(resolvedRoot)) {
    return cacheByRoot.get(resolvedRoot);
  }

  const libDir = path.join(resolvedRoot, 'lib');
  const [
    buildManifest,
    managedAuth,
    modelPolicy,
    advisorContract,
    advisorRequestRegistry,
    searchRewrite,
    flagSchema,
    stateProjection,
    effectiveConfig,
    advisorV2,
    controllerSdk,
    workbenchView,
  ] = await Promise.all([
    importOptionalMjsAsync(path.join(libDir, 'build-manifest.mjs')),
    importOptionalMjsAsync(path.join(libDir, 'managed-auth.mjs')),
    importOptionalMjsAsync(path.join(libDir, 'model-policy.mjs')),
    importOptionalMjsAsync(path.join(libDir, 'advisor-contract.mjs')),
    importOptionalMjsAsync(path.join(libDir, 'advisor-request-registry.mjs')),
    importOptionalMjsAsync(path.join(libDir, 'search-rewrite.mjs')),
    importOptionalMjsAsync(path.join(libDir, 'flag-schema.mjs')),
    importOptionalMjsAsync(path.join(libDir, 'state-projection.mjs')),
    importOptionalMjsAsync(path.join(libDir, 'effective-config.mjs')),
    importOptionalMjsAsync(path.join(libDir, 'advisor-v2.mjs')),
    importOptionalMjsAsync(path.join(libDir, 'controller-sdk.mjs')),
    importOptionalMjsAsync(path.join(libDir, 'workbench-view.mjs')),
  ]);

  const bundle = {
    deepstackRoot: resolvedRoot,
    available: Boolean(buildManifest && managedAuth && modelPolicy),
    buildManifest,
    managedAuth,
    modelPolicy,
    advisorContract,
    advisorRequestRegistry,
    searchRewrite,
    flagSchema,
    stateProjection,
    effectiveConfig,
    advisorV2,
    controllerSdk,
    workbenchView,
  };
  if (bundle.available) {
    cacheByRoot.set(resolvedRoot, bundle);
  }
  return bundle;
}
