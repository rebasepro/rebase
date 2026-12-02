import fs from "node:fs";
import path from "node:path";
import { loadBootEnv } from "../src/boot/env";

/**
 * `corabase-server --help` is the only reference a VPS deployment has.
 *
 * There is no CLI in the runtime image and none on a box that installed
 * `@corabase/server` from npm, so this text is where an operator finds out
 * what the process reads. It had drifted twice over: it did not mention
 * CORABASE_SERVICE_KEY, it did not mention the admin seed — the one thing a
 * production deployment cannot recover from omitting — and its
 * CORABASE_MIGRATE_ON_BOOT line said collection tables need `cora db push`,
 * which stopped being true when `ensure` started provisioning them at boot.
 *
 * Read from the source rather than spawned: the bin imports the built
 * `dist/index.es.js` at module load, so running it would make this test depend
 * on a build.
 */
const BIN = path.join(__dirname, "..", "bin", "corabase-server.js");
const REPO_ROOT = path.join(__dirname, "..", "..", "..");
const SELF_HOSTING_DOC = path.join(
    REPO_ROOT, "website/src/content/docs/docs/deployment/self-hosting.md"
);

const help = (() => {
    const source = fs.readFileSync(BIN, "utf8");
    const start = source.indexOf("corabase-server — run a built Corabase project bundle");
    const end = source.indexOf("Docs: https://corabase.dev", start);
    return source.slice(start, end);
})();

describe("corabase-server --help", () => {
    it("names every variable a production deployment cannot start without", () => {
        for (const name of [
            "NODE_ENV",
            "DATABASE_URL",
            "JWT_SECRET",
            "CORABASE_SERVICE_KEY",
            "CORS_ORIGINS",
            "CORABASE_ADMIN_EMAIL",
            "CORABASE_ADMIN_PASSWORD"
        ]) {
            expect(help).toContain(name);
        }
    });

    it("says boot provisions the project's tables, not that `db push` does", () => {
        const migrate = help.slice(help.indexOf("CORABASE_MIGRATE_ON_BOOT"));
        // The claim the self-hosting page makes, and the one this line
        // contradicted: `ensure` creates the project's tables too.
        expect(migrate).toMatch(/INCLUDING your schema's/);
        expect(migrate).toMatch(/additive/i);
        // `db push` still has a job, and the help has to say which one: what
        // boot will not do. Not junction-table RLS — boot creates the junction
        // tables and applies their policies with everything else, so naming it
        // here told an operator their many-to-many tables were unprotected
        // until a push nobody needed to run.
        expect(migrate).toMatch(/never alters, drops or narrows: those go through\s+'cora db push'/);
        expect(migrate).not.toMatch(/junction/i);
    });

    it("covers every variable the documented systemd unit sets", () => {
        // The VPS recipe in self-hosting.md is the deployment shape this help
        // text serves. An `Environment=` line the help does not explain is a
        // variable the reader has to find somewhere else.
        if (!fs.existsSync(SELF_HOSTING_DOC)) return; // published-package checkout
        const doc = fs.readFileSync(SELF_HOSTING_DOC, "utf8");
        const names = [...doc.matchAll(/^Environment=([A-Z0-9_]+)=/gm)].map(m => m[1]);
        expect(names.length).toBeGreaterThan(0);
        for (const name of new Set(names)) {
            expect(help).toContain(name);
        }
    });
});

/**
 * The VPS recipe is a configuration, and a configuration either boots or it
 * does not. This one did not: it set `NODE_ENV=production` with Postgres on
 * `127.0.0.1` — the ordinary single-box topology — and the runtime refuses a
 * loopback database in production unless told otherwise, so following the page
 * to the letter ended in `points at a local/loopback host` and exit 1.
 *
 * Each `Environment=` line of every `ini` fence goes through the same
 * validation `corabase-server` runs, with `...` placeholders filled in.
 */
describe("the documented systemd unit", () => {
    const originalEnv = { ...process.env };
    afterEach(() => {
        process.env = { ...originalEnv };
    });

    it("passes the runtime's environment validation", () => {
        if (!fs.existsSync(SELF_HOSTING_DOC)) return; // published-package checkout
        const doc = fs.readFileSync(SELF_HOSTING_DOC, "utf8");
        const units = [...doc.matchAll(/```ini[^\n]*\n([^]*?)```/g)]
            .map(m => m[1])
            .filter(body => /^Environment=/m.test(body));
        expect(units.length).toBeGreaterThan(0);

        for (const unit of units) {
            const env: Record<string, string> = {};
            for (const [, name, value] of unit.matchAll(/^Environment=([A-Z0-9_]+)=(.*)$/gm)) {
                // A bare `...` is a secret the reader supplies; one inside a
                // URL is the password part of it.
                env[name] = value === "..."
                    ? "a-placeholder-secret-that-is-long-enough-1234567890"
                    : value.replace(/\.\.\./g, "placeholder");
            }
            process.env = env;
            expect(() => loadBootEnv()).not.toThrow();
        }
    });
});
