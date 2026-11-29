import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";

/** `p` with every symlink resolved, or just absolute when it does not exist. */
function realPath(p: string): string {
    try {
        return fs.realpathSync(p);
    } catch {
        return path.resolve(p);
    }
}

/**
 * Whether the module whose `import.meta.url` is `moduleUrl` is the script
 * Node was started with — the "am I the entry point" check of a module that
 * is also imported as a library (`cli.ts`, the two generators).
 *
 * Compares two paths, never a URL with a path. `import.meta.url` is a file
 * URL, percent-encoded (`with%20space`), with `file:///C:/…` on Windows;
 * `process.argv[1]` is a plain path. `` `file://${argv1}` `` matched it only
 * while the path held nothing a URL encodes, so in a project under
 * `~/My Projects/` the driver CLI exited 0 having run nothing, and on Windows
 * it never ran at all. Both sides are resolved through symlinks: Node gives
 * the main module its real path, `argv[1]` is what was typed.
 *
 * `tooling/scripts/check-entry-guards.mjs` (`pnpm check:entry-guards`) keeps the
 * URL-against-path comparison from coming back elsewhere.
 */
export function isProcessEntry(moduleUrl: string, argv1: string | undefined = process.argv[1]): boolean {
    if (!argv1) return false;
    let modulePath: string;
    try {
        modulePath = fileURLToPath(moduleUrl);
    } catch {
        // Not a file URL (a `data:` module, a bundler's virtual id): not a script Node started.
        return false;
    }
    return realPath(modulePath) === realPath(argv1);
}
