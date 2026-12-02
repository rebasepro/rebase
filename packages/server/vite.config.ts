import { isBuiltin } from "node:module";
import path from "path";

import { defaultServerConditions, defineConfig } from "vite";

import { oneByteSource } from "../../tooling/scripts/one-byte-source";

/**
 * Only externalize dependencies that the consumer app installs directly.
 * Everything else gets inlined so linked consumers work without installing them.
 * The createRequire banner in output config provides require() for inlined CJS deps.
 */
const CONSUMER_EXTERNALS = [
    "hono",
    "drizzle-orm",
    "@hono/node-server",
    "@aws-sdk/client-s3",
    "@aws-sdk/s3-request-presigner",
    "@google-cloud/storage",
    "dotenv",
    "pg",
    "chokidar",
    "fsevents",
    "ws",
    "ts-morph",
    "sharp",
    "nodemailer",
    "google-auth-library",
    // Externalised so there is exactly ONE zod in the process.
    //
    // Inlining it made this package carry its own copy while the app resolved
    // another from node_modules — different objects, and under our own `^4.4.3`
    // range often different versions (we build against 4.4.3; apps install
    // 4.5.x). Anything that crosses the two by class identity then misbehaves:
    // `.merge()` silently dropped every `ZodDefault`, and a tenant came up
    // reporting success while loading none of its functions. `z` is re-exported
    // from here, so the copy an app gets from `@corabase/server` must be the
    // same object as the one it gets from `zod`.
    "zod"
];
/**
 * `@corabase/*` packages the runtime image supplies, imported by name rather
 * than inlined — the same list, for the same reason, as the driver's
 * `RUNTIME_PROVIDED_SCOPED` in packages/server-postgres/vite.config.ts.
 *
 * Inlined, every runtime held two copies of each: this package's, and the one
 * in the package's own dist that the driver imports. That is about 440 KB of
 * source V8 keeps for the life of the process, the bytecode compiled from it
 * twice, and two sets of module state that only some code shares
 * (`Symbol.for` registries) and the rest does not (warn-once sets, resource
 * kind amendments, the classes `instanceof` compares against).
 *
 * Each is in this package's `dependencies` and in the CLI's RUNTIME_PROVIDED,
 * so an npm consumer installs it, a linked consumer resolves it through the
 * workspace, and a managed bundle gets the image's. `@corabase/client` stays
 * inlined: nothing else in a runtime loads it, so there is no second copy.
 */
const RUNTIME_PROVIDED_SCOPED = [
    "@corabase/types",
    "@corabase/common",
    "@corabase/utils"
];
const isExternal = (id: string) => {
    if (id.startsWith(".") || path.isAbsolute(id)) return false;
    if (RUNTIME_PROVIDED_SCOPED.some(pkg => id === pkg || id.startsWith(pkg + "/"))) return true;

    // Externalize only deps the consumer app explicitly installs
    if (CONSUMER_EXTERNALS.some(ext => id === ext || id.startsWith(ext + "/"))) return true;
    // Externalize Node built-ins: every one Node itself knows, not a list kept
    // by hand. A built-in this misses is not inlined. Vite swaps it for its
    // `__vite-browser-external` stub, an empty object, and the build still
    // succeeds; the first symptom is `readline.createInterface is not a
    // function` at a user's confirmation prompt. `assert-build-output.mjs`
    // fails a build that emits the stub.
    if (id.startsWith("node:") || isBuiltin(id)) return true;
    // Inline everything else — createRequire banner handles require() for CJS deps
    return false;
};

export default defineConfig(() => ({
    esbuild: {
        logOverride: { "this-is-undefined-in-esm": "silent" }
    },
    build: {
        lib: {
            entry: path.resolve(__dirname, "src/index.ts"),
            name: "Corabase Backend",
            // ESM only: the output banner injects `import`/`import.meta.url`,
            // which a UMD build cannot parse as CommonJS.
            formats: ["es"],
            fileName: (format) => `index.${format}.js`
        },
        target: "ESNEXT",
        minify: false,
        sourcemap: true,
        rollupOptions: {
            external: isExternal,
            onwarn(warning, warn) {
                if (warning.code === "MISSING_GLOBAL_NAME") return;
                warn(warning);
            },
            output: {
                /**
                 * Prepended verbatim to EVERY chunk, which is the whole
                 * difficulty: a banner is opaque text, so rollup's renamer
                 * cannot see the bindings it introduces and can never
                 * deconflict against them.
                 *
                 * It used to bind `process` directly — `import process from
                 * "process"`. zod exports a function called `process`, and the
                 * day a graph change put zod in a chunk with this banner the
                 * output was `SyntaxError: Identifier 'process' has already
                 * been declared`: a package that builds, passes every
                 * structural gate, and throws the moment anything imports it.
                 * Which chunk zod lands in is not something anyone controls,
                 * so this was luck rather than design.
                 *
                 * Now nothing named `process` is declared. Node already
                 * provides the global in ESM; the assignment is a belt for a
                 * host that somehow does not, and `??=` means it never
                 * overwrites a real one. `__corabaseRequire` is namespaced for
                 * the same reason — `require` is a plausible name for bundled
                 * CJS to declare.
                 */
                banner:
                    'import { createRequire as __corabaseCreateRequire } from "module";' +
                    ' import __corabaseProcess from "process";' +
                    ' globalThis.process ??= __corabaseProcess;' +
                    ' const require = __corabaseCreateRequire(import.meta.url);',
                comments: { legal: true, annotation: true, jsdoc: false },
                globals: {
                    "json-logic-js": "jsonLogic",
                    "fast-equals": "fastEquals",
                    "lodash/cloneDeep.js": "cloneDeep"
                }
            }
        }
    },
    resolve: {
        // This is a Node-only library: resolve package exports with the "node"
        // condition (not "browser").
        conditions: [...defaultServerConditions]
    },
    // See `oneByteSource`: a runtime holds this package's source in memory for
    // as long as it runs, so it is emitted without JSDoc (`comments` above) and
    // with every literal stored one byte per character.
    plugins: [oneByteSource()]
}));
