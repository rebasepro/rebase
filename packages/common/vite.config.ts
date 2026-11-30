import path from "path";

import { defineConfig } from "vite";

import { oneByteSource } from "../../tooling/scripts/one-byte-source";

const isExternal = (id: string) => {
    if (id.startsWith(".") || path.isAbsolute(id)) return false;

    return true;
};

export default defineConfig(() => ({
    esbuild: {
        logOverride: { "this-is-undefined-in-esm": "silent" }
    },
    build: {
        lib: {
            // ESM only — this is an ESM-first framework; no UMD/CJS output.
            formats: ["es"],
            // The root, and `@rebasepro/common/migrate` (the legacy model and
            // the lift: migration tooling, kept off the root so nothing at
            // runtime reaches it). With `preserveModules` each lands at its
            // own path: `index.es.js`, `migrate/index.es.js`.
            entry: {
                index: path.resolve(__dirname, "src/index.ts"),
                "migrate/index": path.resolve(__dirname, "src/migrate/index.ts")
            },
            name: "Corabase Util",
            // One file per source module (`preserveModules` below), so the
            // entry is `index.es.js` — the path package.json's `exports` names
            // — and `src/objects.ts` becomes `objects.es.js`.
            fileName: (format, entryName) => `${entryName}.${format}.js`
        },
        target: "ESNEXT",
        minify: false,
        sourcemap: true,
        rollupOptions: {
            external: isExternal,
            // Inlining a constant from another file would leave the importer
            // with a bare `import "./common.es.js"` (kept for evaluation
            // order), which esbuild-based consumer builds then warn about
            // under `"sideEffects": false`. A consumer's bundler inlines it.
            optimization: { inlineConst: false },
            onwarn(warning, warn) {
                if (warning.code === "MISSING_GLOBAL_NAME") return;
                warn(warning);
            },
            output: {
                comments: { legal: true, annotation: true, jsdoc: false },
                // A consumer's bundler drops a whole MODULE nobody imports from
                // (package.json says `"sideEffects": false`), but inside one
                // module it keeps every import that module makes. Shipped as a
                // single file, an app that only ever calls the client's `find()`
                // still bundled `object-hash` and the condition evaluator's `json-logic-js` (40 kB). One
                // file per module lets the bundler leave out the modules that
                // import them. Guarded by the `sdk-minimal` target of
                // tooling/scripts/check-bundle-budget.mjs.
                preserveModules: true,
                preserveModulesRoot: path.resolve(__dirname, "src"),
                globals: {
                    "fast-equals": "fastEquals"
                }
            }
        }
    },
    resolve: {
        alias: {
            "@rebasepro/types": path.resolve(__dirname, "../types/src")
        }
    },
    // A runtime holds this package's source in memory for as long as it runs,
    // so it is emitted without JSDoc (`comments` above) and with every literal
    // stored one byte per character. See `oneByteSource`.
    plugins: [oneByteSource()]
}));
