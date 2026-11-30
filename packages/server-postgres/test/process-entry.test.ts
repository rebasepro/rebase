/**
 * The driver CLI runs its command only when it is the script Node started —
 * the check in `src/cli.ts` and the two generators. It compared
 * `import.meta.url` (a percent-encoded file URL) with `file://` + a plain
 * path, so in a project whose path holds a space, `%`, `#` or a non-ASCII
 * character the two never matched: `corabase db push | generate | migrate`,
 * `rebase schema …` and `corabase doctor` printed their banner and exited 0
 * having done nothing. On Windows (`file:///C:/…` vs `file://C:\…`) it could
 * never match at all.
 *
 * The values here are the ones Node itself hands a module: a real script in a
 * directory with an awkward name prints its own `import.meta.url` and
 * `process.argv[1]`.
 */
import { spawnSync } from "child_process";
import fs from "fs";
import os from "os";
import path from "path";
import { pathToFileURL } from "url";
import { isProcessEntry } from "../src/process-entry";

describe("isProcessEntry", () => {
    let root: string;

    beforeAll(() => {
        root = fs.mkdtempSync(path.join(os.tmpdir(), "rebase entry "));
    });

    afterAll(() => {
        fs.rmSync(root, { recursive: true, force: true });
    });

    /** What Node reports to a script at `dir/m.mjs` started as `node <argv1>`. */
    const whatNodeSays = (dir: string, argv1 = path.join(dir, "m.mjs")): { url: string; argv1: string } => {
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(
            path.join(dir, "m.mjs"),
            "console.log(JSON.stringify({ url: import.meta.url, argv1: process.argv[1] }));\n"
        );
        const run = spawnSync(process.execPath, [argv1], { encoding: "utf8" });
        expect(run.status).toBe(0);
        return JSON.parse(run.stdout) as { url: string; argv1: string };
    };

    it.each([
        ["a space", "with space"],
        ["a percent sign", "100%"],
        ["a hash", "issue #12"],
        ["non-ASCII", "proyectos ñ ü"]
    ])("is true for the started script in a directory with %s", (_label, name) => {
        const seen = whatNodeSays(path.join(root, name));
        expect(isProcessEntry(seen.url, seen.argv1)).toBe(true);
    });

    it("is true when the script was started through a symlinked directory", () => {
        const real = path.join(root, "real dir");
        whatNodeSays(real);
        const link = path.join(root, "linked dir");
        fs.symlinkSync(real, link, "dir");
        const seen = whatNodeSays(real, path.join(link, "m.mjs"));
        expect(isProcessEntry(seen.url, seen.argv1)).toBe(true);
    });

    it("is false for a module that is not the started script", () => {
        const seen = whatNodeSays(path.join(root, "plain"));
        const other = pathToFileURL(path.join(root, "plain", "other.mjs")).href;
        expect(isProcessEntry(other, seen.argv1)).toBe(false);
    });

    it("is false when there is no script (a REPL, `node -e`)", () => {
        expect(isProcessEntry(pathToFileURL(path.join(root, "m.mjs")).href, undefined)).toBe(false);
    });
});
