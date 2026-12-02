import path from "path";

import { defineConfig, type Plugin } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
// From source: the plugin module is built after this package in a fresh checkout.
import { mcpViewWithoutLazyExtras } from "../app/src/mcp_view_build";

/**
 * EXPERIMENTAL: the script a Claude artifact loads to run a show_app app
 * (`views/artifact/entry.tsx`). One ES module with the stylesheet inside it,
 * because an artifact may load scripts from a CDN but no stylesheet. Not part
 * of `build`: `pnpm build:artifact` writes `dist/artifact/corabase-artifact.js`,
 * and the same file as `rebase-artifact.js`, the name a kit URL configured
 * before the rename to Corabase points at.
 */
const PACKAGES = path.resolve(import.meta.dirname, "..");

/** The kit's file. */
const KIT_FILE = "corabase-artifact.js";
/** The same kit under its name from before the rename. */
const LEGACY_KIT_FILE = "rebase-artifact.js";

/** The stylesheet, put into the page by the script itself. */
function cssIntoScript(): Plugin {
    return {
        name: "corabase-artifact-css-into-script",
        enforce: "post",
        generateBundle(_options, bundle) {
            let css = "";
            for (const [fileName, file] of Object.entries(bundle)) {
                if (file.type === "asset" && fileName.endsWith(".css")) {
                    css += String(file.source);
                    delete bundle[fileName];
                }
            }
            for (const file of Object.values(bundle)) {
                if (file.type === "chunk" && file.isEntry) {
                    const code = `{const s=document.createElement("style");s.dataset.corabase="artifact";s.textContent=${JSON.stringify(css)};document.head.append(s);}\n${file.code}`;
                    // Printable ASCII only: an artifact refuses a file with U+FFFD
                    // in it, and libraries carry it, and raw control characters, in
                    // string and regex literals. An escape means the same there, one
                    // UTF-16 unit at a time; tabs and line breaks stay, as code has them.
                    file.code = code.replace(/[^\t\n\r -~]/g, char => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`);
                    this.emitFile({ type: "asset", fileName: LEGACY_KIT_FILE, source: file.code });
                }
            }
        }
    };
}

export default defineConfig({
    plugins: [mcpViewWithoutLazyExtras(), react(), tailwindcss(), cssIntoScript()],
    define: { "process.env.NODE_ENV": JSON.stringify("production") },
    resolve: {
        alias: [
            { find: /^@corabase\/cms\/mcp-view$/, replacement: `${PACKAGES}/cms/src/mcp_view/index.tsx` },
            { find: /^@corabase\/([a-z-]+)$/, replacement: `${PACKAGES}/$1/src/index.ts` },
            { find: /^react-router$/, replacement: path.resolve(PACKAGES, "cms/node_modules/react-router") }
        ],
        dedupe: ["react", "react-dom", "react-router"]
    },
    build: {
        lib: {
            formats: ["es"],
            entry: path.resolve(import.meta.dirname, "views/artifact/entry.tsx"),
            fileName: () => KIT_FILE
        },
        outDir: path.resolve(import.meta.dirname, "dist/artifact"),
        emptyOutDir: true,
        target: "es2022",
        minify: true,
        cssCodeSplit: false,
        assetsInlineLimit: Number.MAX_SAFE_INTEGER,
        rollupOptions: { output: { codeSplitting: false } }
    }
});
