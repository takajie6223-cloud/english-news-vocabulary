#!/usr/bin/env node
/**
 * test/build.mjs
 *
 * Bundles the content script into a classic IIFE:
 *   extension/src/content/index.js  ->  extension/dist/content.js
 *
 * Usage:
 *   node test/build.mjs           # production (default)
 *   node test/build.mjs --prod    # production, explicit
 *   node test/build.mjs --debug   # debug: __RV_DEBUG__ = true, real debug-probe,
 *                                 #        no minify, inline sourcemap
 *
 * Production additionally:
 *   - defines __RV_DEBUG__ as the literal `false` (enables dead-code elimination)
 *   - redirects every `.../debug-probe.js` import to a virtual no-op module
 *   - drops `debugger` statements
 */
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'esbuild';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

const ENTRY = path.join(ROOT, 'extension/src/content/index.js');
const OUTFILE = path.join(ROOT, 'extension/dist/content.js');

/** Namespace used to serve the virtual debug-probe stub in prod builds. */
const STUB_NAMESPACE = 'rv-debug-probe-stub';

/**
 * CJS (not ESM) on purpose: esbuild validates named exports of ESM modules and
 * would hard-fail on `import { x } from './debug-probe.js'`. CommonJS modules are
 * not statically verified, so any named import resolves to a callable no-op.
 * The Proxy target is a function so both `probe()` and `probe.foo()` are safe.
 */
const DEBUG_PROBE_STUB = [
  '// Virtual stub replacing ./debug-probe.js in production builds.',
  'const noop = () => {};',
  'module.exports = new Proxy(noop, { get: () => noop });',
].join('\n');

/** Redirects `./debug-probe.js` (and any relative variant) to the stub. */
function stubDebugProbePlugin() {
  return {
    name: 'rv-stub-debug-probe',
    setup(ctx) {
      ctx.onResolve({ filter: /(?:^|\/)debug-probe(?:\.js)?$/ }, () => ({
        path: 'debug-probe',
        namespace: STUB_NAMESPACE,
      }));
      ctx.onLoad({ filter: /.*/, namespace: STUB_NAMESPACE }, () => ({
        contents: DEBUG_PROBE_STUB,
        loader: 'js',
      }));
    },
  };
}

/**
 * Build the content-script bundle.
 *
 * @param {object}  [options]
 * @param {boolean} [options.write=true]  Write to disk; `false` returns outputFiles.
 * @param {boolean} [options.debug=false] Keep debug code paths and sourcemaps.
 * @returns {Promise<import('esbuild').BuildResult>}
 */
export async function buildContentBundle({ write = true, debug = false } = {}) {
  return build({
    entryPoints: [ENTRY],
    outfile: OUTFILE,
    bundle: true,
    format: 'iife',
    platform: 'browser',
    target: 'es2020',
    write,
    // ASCII (the default) escapes CJK as \uXXXX — keep the bundle UTF-8.
    charset: 'utf8',
    minify: !debug,
    sourcemap: debug ? 'inline' : false,
    legalComments: 'none',
    drop: debug ? [] : ['debugger'],
    define: { __RV_DEBUG__: debug ? 'true' : 'false' },
    plugins: debug ? [] : [stubDebugProbePlugin()],
    logLevel: 'info',
  });
}

async function main() {
  const flags = new Set(process.argv.slice(2));
  // `--prod` wins if both are passed, so CI can append `--prod` safely.
  const debug = flags.has('--debug') && !flags.has('--prod');

  const startedAt = Date.now();
  await buildContentBundle({ write: true, debug });
  console.log(
    `[build] mode=${debug ? 'debug' : 'prod'} -> ${path.relative(ROOT, OUTFILE)} ` +
      `(${Date.now() - startedAt} ms)`,
  );
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
