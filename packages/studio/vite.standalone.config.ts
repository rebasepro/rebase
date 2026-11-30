import path from "node:path";
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";

/**
 * Builds the admin panel a project with no code is served at `/_studio` by
 * the zero-code BaaS runtime image and `corabase dev --zero-code`: the content
 * (`@corabase/cms`, every served table as a collection) and the Studio,
 * composed as a scaffolded frontend composes them (standalone/StandalonePanel).
 */
export default defineConfig({
    root: path.resolve(__dirname, "standalone"),
    base: "/_studio/",
    plugins: [
        react(),
        tailwindcss()
    ],
    build: {
        outDir: path.resolve(__dirname, "dist-standalone"),
        emptyOutDir: true,
        target: "es2022",
        sourcemap: false,
        chunkSizeWarningLimit: Infinity,
        rollupOptions: {
            onwarn(warning, warn) {
                if (warning.code === "MISSING_GLOBAL_NAME") return;
                warn(warning);
            }
        }
    },
    resolve: {
        // One React, one router: the content and the Studio share their contexts.
        dedupe: ["react", "react-dom", "react-router", "@remix-run/router"],
        alias: {
            "@corabase/app": path.resolve(__dirname, "../app/src"),
            "@corabase/client": path.resolve(__dirname, "../client/src"),
            "@corabase/cms": path.resolve(__dirname, "../cms/src"),
            "@corabase/forms": path.resolve(__dirname, "../forms/src"),
            "@corabase/inference": path.resolve(__dirname, "../inference/src"),
            "@corabase/cms-types": path.resolve(__dirname, "../cms-types/src"),
            "@corabase/common": path.resolve(__dirname, "../common/src"),
            "@corabase/types": path.resolve(__dirname, "../types/src"),
            "@corabase/ui/index.css": path.resolve(__dirname, "../ui/dist/index.css"),
            "@corabase/ui": path.resolve(__dirname, "../ui/src"),
            "@corabase/utils": path.resolve(__dirname, "../utils/src")
        }
    },
    worker: {
        format: "es"
    }
});
