import path from "path";

import { defineConfig } from "vite";
import react from "@vitejs/plugin-react"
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
            entry: path.resolve(__dirname, "src/index.ts"),
            name: "Corabase",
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
                globals: {
                    "json-logic-js": "jsonLogic",
                    "fast-equals": "fastEquals",
                    "lodash/cloneDeep.js": "cloneDeep"
                }
            }
        }
    },
    resolve: {
        alias: {
            "@corabase/cms": path.resolve(__dirname, "../cms/src"),
            "@corabase/common": path.resolve(__dirname, "../common/src"),
            "@corabase/app": path.resolve(__dirname, "../app/src"),
            "@corabase/types": path.resolve(__dirname, "../types/src"),
            "@corabase/ui": path.resolve(__dirname, "../ui/src")
        }
    },
    plugins: [react()]
}));
