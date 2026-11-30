/**
 * The per-action `--help` pages, held to the specs they describe.
 *
 * A help page that lists flags is only worth having if it is the SAME list the
 * command parses. `corabase cloud projects create --help` printed the generic
 * index — no flags at all — so `--name`, `--subdomain` and `--type` were found
 * by reading `dist/index.es.js.map` on a real first deploy. A page that lists
 * them but drifts is the same problem one release later, and worse, because it
 * looks authoritative.
 *
 * So the pairing below is the guard: every entry in `ACTION_HELP` is matched to
 * the `arg` spec its command actually parses, and both directions are checked.
 * A flag added to a command with no line in its page fails here, on the commit
 * that adds it.
 */
import { describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { ACTION_HELP, printActionHelp } from "./action-help";
import { GLOBAL_SPEC_KEYS } from "./context";
import { CREATE_PROJECT_FLAGS, LIST_PROJECTS_FLAGS, TRANSFER_PROJECT_FLAGS } from "./projects";
import { CREATE_DATABASE_FLAGS, DB_BACKUP_FLAGS } from "./databases";
import { DB_CONNECT_FLAGS } from "./db-connect";
import { DB_QUERY_FLAGS } from "./db-query";
import { DB_ACCESS_FLAGS } from "./db-access";
import { DEPLOY_FLAGS, LOGS_FLAGS } from "./deploy";
import { ENV_SET_FLAGS } from "./env";
import {
    COMPUTE_SET_FLAGS,
    BILLING_ACTIONS,
    CLUSTER_ADD_FLAGS,
    CLUSTER_REGISTRY_FLAGS,
    CLUSTERS_ACTIONS,
    CLUSTER_BASELINE_FLAGS,
    METRICS_FLAGS
} from "./resources";
import { LOGIN_FLAGS } from "./auth";
import { CREATE_TOKEN_FLAGS } from "./tokens";
import { INIT_FLAGS } from "./init";
import { CLAIM_FLAGS } from "./claim";
import { CRON_LIST_FLAGS, CRON_LOGS_FLAGS } from "./cron";
import { CONNECT_FLAGS } from "./connect";
import { PREVIEWS_LIST_FLAGS, PREVIEWS_DELETE_FLAGS } from "./previews";
import { USAGE_FLAGS, USAGE_ACTIONS } from "./usage";
import { APP_KEY_FLAGS, APP_KEY_ACTIONS } from "./app-key";
import { SERVICE_KEY_FLAGS, SERVICE_KEY_ACTIONS } from "./service-key";
import { GUESTS_ACTIONS, GUESTS_FLAGS } from "./guests";
import { ACTIVITY_FLAGS } from "./activity";
import { NOTIFICATIONS_ADD_FLAGS } from "./notifications";
import { COMPUTE_WINDOW_FLAGS, EVENTS_FLAGS } from "./maintenance";
import { SLEEP_ON_FLAGS } from "./sleep";
import { DEPLOY_HOOKS_ACTIONS, DEPLOY_HOOKS_FLAGS } from "./deploy-hooks";
import { ALERTS_ACTIONS, ALERTS_FLAGS } from "./alerts";

/**
 * Which spec backs which page.
 *
 * `null` means "this command declares no spec of its own" — `status` takes only
 * the global flags. Spelled
 * out rather than omitted so that the completeness check below can tell a
 * command with nothing to declare from one somebody forgot.
 */
const SPECS: Record<string, Record<string, unknown> | null> = {
    init: INIT_FLAGS,
    claim: CLAIM_FLAGS,
    projects: LIST_PROJECTS_FLAGS,
    clusters: null,
    "projects create": CREATE_PROJECT_FLAGS,
    "projects delete": {},
    "projects transfer": TRANSFER_PROJECT_FLAGS,
    "resources prune": {},
    "db create": CREATE_DATABASE_FLAGS,
    "db connect": DB_CONNECT_FLAGS,
    "db query": DB_QUERY_FLAGS,
    "db access": DB_ACCESS_FLAGS,
    "db backup": DB_BACKUP_FLAGS,
    "db pitr": { "--target": String },
    deploy: DEPLOY_FLAGS,
    deployments: null,
    "deployments list": { "--limit": Number, "--all": Boolean },
    "domains add": {},
    "domains primary": {},
    "domains redirect": { "--off": Boolean },
    "domains remove": {},
    "env set": ENV_SET_FLAGS,
    "env pull": { "--output": String, "--out": "--output" },
    "storage create": {},
    "storage delete": {},
    "storage keys": {},
    "storage keys create": { "--name": String, "--read-only": Boolean, "--bucket": String, "--source": String },
    "storage keys rotate": {},
    "storage keys revoke": {},
    "storage usage": {},
    "storage limit": {},
    "storage cors": {
        "--allow-origin": [String],
        "--allow-method": [String],
        "--allow-header": [String],
        "--clear": Boolean,
        "--file": String
    },
    "storage import": {
        "--from": String,
        "--endpoint": String,
        "--region": String,
        "--access-key-id": String,
        "--secret-access-key": String,
        "--to": String,
        "--switch-app": Boolean,
        "--from-app-storage": Boolean,
        "--from-import": String,
        "--wait": Boolean,
        "--status": String
    },
    "storage attach": {
        "--bucket": String,
        "--access-key-id": String,
        "--secret-access-key": String,
        "--endpoint": String,
        "--region": String,
        "--force-path-style": Boolean,
        "--source": String
    },
    webhooks: null,
    notifications: null,
    "notifications add": NOTIFICATIONS_ADD_FLAGS,
    "notifications test": {},
    "notifications remove": {},
    billing: { "--limit": Number },
    usage: USAGE_FLAGS,
    "app-key": APP_KEY_FLAGS,
    "service-key": SERVICE_KEY_FLAGS,
    guests: GUESTS_FLAGS,
    activity: ACTIVITY_FLAGS,
    logs: LOGS_FLAGS,
    status: null,
    "clusters verify": null,
    "clusters baseline": CLUSTER_BASELINE_FLAGS,
    "clusters registry": CLUSTER_REGISTRY_FLAGS,
    "clusters open": {},
    "clusters close": {},
    // The graph. Neither listing nor pruning declares a flag of its own —
    // `prune`'s `--yes` is the global one.
    resources: null,
    // The dials. `compute set` scans `rawArgs` rather than parsing a spec —
    // `--no-autoscale` is value-less — so `COMPUTE_SET_FLAGS` is the
    // description of that line, derived from `DIAL_FLAGS`.
    compute: null,
    "compute set": COMPUTE_SET_FLAGS,
    "compute apply": {},
    "compute window": COMPUTE_WINDOW_FLAGS,
    events: EVENTS_FLAGS,
    // Sleep when idle: only `on` takes a flag of its own.
    sleep: null,
    "sleep status": {},
    "sleep on": SLEEP_ON_FLAGS,
    "sleep off": {},
    "sleep wake": {},
    // Session, link and the operations whose only options are the global ones.
    // `{}` rather than `null` on purpose: it says "this command declares nothing
    // of its own", which turns the reverse check on — a page inventing a flag
    // here fails rather than being skipped.
    login: LOGIN_FLAGS,
    logout: {},
    whoami: null,
    "access-token": {},
    tokens: null,
    "tokens list": {},
    "tokens create": CREATE_TOKEN_FLAGS,
    "tokens revoke": {},
    link: {},
    unlink: null,
    use: null,
    open: null,
    connect: CONNECT_FLAGS,
    rollback: {},
    cancel: {},
    start: {},
    stop: {},
    restart: {},
    metrics: METRICS_FLAGS,
    "deploy-hooks": DEPLOY_HOOKS_FLAGS,
    "deploy-hooks create": DEPLOY_HOOKS_FLAGS,
    "deploy-hooks revoke": {},
    alerts: ALERTS_FLAGS,
    "alerts ack": {},
    // The page for one action documents that action's flag; `--all` is
    // refused beside `snooze`.
    "alerts snooze": { "--hours": String },
    cron: null,
    "cron list": CRON_LIST_FLAGS,
    "cron logs": CRON_LOGS_FLAGS,
    previews: null,
    "previews list": PREVIEWS_LIST_FLAGS,
    "previews delete": PREVIEWS_DELETE_FLAGS,
    "clusters add": CLUSTER_ADD_FLAGS
};

/** `--name, -n <name>` → `--name`. The page spells flags for a reader. */
function documentedNames(entry: { flags: Array<[string, string]> }): Set<string> {
    const names = new Set<string>();
    for (const [spelling] of entry.flags) {
        for (const token of spelling.split(",")) {
            const flag = token.trim().split(/\s/)[0];
            if (flag.startsWith("-")) names.add(flag);
        }
    }
    return names;
}

/**
 * The action words a usage line offers — `cloud billing [setup|checkout]` →
 * `["setup", "checkout"]`.
 *
 * Only the bracketed group, so `cloud billing` itself and a `<slug>` placeholder
 * are not mistaken for actions.
 */
function actionWordsIn(usage: string): string[] {
    const group = /[[<]([a-z|-]+)[\]>]/.exec(usage);
    return group ? group[1].split("|") : [];
}

/** Spec keys a page has to document: not the globals, not the aliases. */
function documentableKeys(spec: Record<string, unknown>): string[] {
    return Object.entries(spec)
        .filter(([key, value]) => !GLOBAL_SPEC_KEYS.has(key) && typeof value !== "string")
        .map(([key]) => key);
}

/**
 * Every command that names itself, read out of the source.
 *
 * `parseCloudArgs({ command: "cloud storage attach", … })` is a command
 * declaring, in one place, that it parses its own line — so it is also the list
 * of commands whose line a reader needs described. Derived rather than
 * hand-listed, because a hand-listed one is exactly what was missing: thirteen
 * commands had their own flag spec and no page, `--help` fell through to their
 * group's index, and nothing failed. `storage attach`'s six flags were read out
 * of `dist/index.es.js` by somebody deploying a real project.
 */
function commandsThatParseTheirOwnLine(): string[] {
    const found = new Set<string>();
    for (const source of cloudSources()) {
        for (const match of source.matchAll(/command:\s*"cloud ([^"]+)"/g)) {
            found.add(match[1]);
        }
    }
    // A group page names itself the same way — `printGroupHelp({ command:
    // "cloud db", … })` — and IS the page for that word. Subtracted rather than
    // pattern-matched apart, so the two producers of the literal cannot be
    // told apart by regex luck.
    for (const group of commandsWithAGroupPage()) found.delete(group);
    return [...found].sort();
}

/** Every non-test module in this directory, minus the page file itself. */
function cloudSources(): string[] {
    const dir = __dirname;
    return fs.readdirSync(dir)
        // Not action-help.ts: its own entries carry the same literal, so
        // including it would make the check compare the list with itself.
        .filter(file => file.endsWith(".ts") && !file.includes(".test.") && file !== "action-help.ts")
        .map(file => fs.readFileSync(path.join(dir, file), "utf8"));
}

/** The commands answered by a rendered group page rather than an `ACTION_HELP` entry. */
function commandsWithAGroupPage(): string[] {
    const found = new Set<string>();
    for (const source of cloudSources()) {
        for (const match of source.matchAll(/printGroupHelp\(\{\s*command:\s*"cloud ?([^"]*)"/g)) {
            if (match[1]) found.add(match[1]);
        }
    }
    return [...found].sort();
}

/**
 * Every flag declared in a `spec:` handed to `parseCloudArgs`, from the source.
 *
 * Only that property, and deliberately not every `arg({…})` in the family: a
 * command that parses the raw line itself — `login`, `power`, `link` — MUST
 * declare `--project`, `-p` and `--yes`, because `arg` only consumes a flag
 * together with its value when the flag is in its spec, and an undeclared
 * `--project acme` would leave `acme` as a positional. Those declarations are
 * separate, permissive parses of the same line, not entries in a merge.
 *
 * A `spec:` is different. `parseCloudArgs` spreads it OVER the globals, so a key
 * that repeats one silently replaces it.
 */
function specFlagsBySource(): Array<{ file: string; flag: string }> {
    const found: Array<{ file: string; flag: string }> = [];
    for (const file of fs.readdirSync(__dirname)) {
        if (!file.endsWith(".ts") || file.includes(".test.")) continue;
        // context.ts DECLARES the globals; it is the one file allowed to.
        if (file === "context.ts") continue;
        const source = fs.readFileSync(path.join(__dirname, file), "utf8");
        for (const match of source.matchAll(/\bspec:\s*\{([^}]*)\}/g)) {
            for (const flag of match[1].matchAll(/"(-{1,2}[A-Za-z][\w-]*)"\s*:/g)) {
                found.push({ file,
flag: flag[1] });
            }
        }
    }
    // The specs hoisted into named constants, which the regex above cannot see
    // because they are not written at the call. `CREATE_DATABASE_FLAGS` is not
    // here: `db create` parses with `arg` directly, so it is in the first
    // category and has to declare `--project` for itself.
    for (const [name, spec] of [
        ["deploy.ts", DEPLOY_FLAGS],
        ["projects.ts", CREATE_PROJECT_FLAGS],
        ["projects.ts", LIST_PROJECTS_FLAGS],
        ["projects.ts", TRANSFER_PROJECT_FLAGS],
        ["env.ts", ENV_SET_FLAGS],
        ["tokens.ts", CREATE_TOKEN_FLAGS],
        ["init.ts", INIT_FLAGS],
        ["claim.ts", CLAIM_FLAGS],
        ["cron.ts", CRON_LIST_FLAGS],
        ["cron.ts", CRON_LOGS_FLAGS],
        ["connect.ts", CONNECT_FLAGS],
        ["previews.ts", PREVIEWS_LIST_FLAGS],
        ["previews.ts", PREVIEWS_DELETE_FLAGS]
    ] as const) {
        for (const flag of Object.keys(spec)) found.push({ file: name,
flag });
    }
    return found;
}

/**
 * Every "I do not know that word" refusal carries `unknown_command`.
 *
 * `fail`'s code defaults to the string `"error"`, and four groups took it:
 * `env`, `domains`, `extensions` and `settings` answered a mistyped action with
 * `{"error":{"code":"error"}}`. An envelope whose only machine-readable field is
 * the word "error" is not machine-readable — it forces the substring-matching on
 * `message` that the envelope exists to remove — and it made a typo
 * indistinguishable from a server failure to anything reading the code.
 *
 * Read from the source rather than driven per command, because the point is the
 * class: a new group written in the same shape fails here on the commit that
 * adds it, not the day an agent branches on the code.
 */
describe("unknown-action refusals", () => {
    /** `fail("Unknown … command: …", hint, code)` occurrences, with their code. */
    function unknownActionRefusals(): Array<{ text: string; code: string | null }> {
        const found: Array<{ text: string; code: string | null }> = [];
        for (const source of cloudSources()) {
            for (const match of source.matchAll(/fail\(\s*`Unknown [^`]*`,([\s\S]{0,200}?)\);/g)) {
                const code = /,\s*"([a-z_]+)"\s*$/.exec(match[1].trim());
                found.push({ text: match[0].split("\n")[0],
code: code ? code[1] : null });
            }
        }
        return found;
    }

    it("finds the refusals it is checking, so an empty sweep cannot pass", () => {
        expect(unknownActionRefusals().length).toBeGreaterThan(6);
    });

    it("all carry unknown_command, never `fail`'s default", () => {
        const wrong = unknownActionRefusals().filter(r => r.code !== "unknown_command");
        expect(
            wrong.map(r => `${r.text} → ${r.code ?? "(default: \"error\")"}`),
            "a mistyped action and a server failure must not answer with the same code"
        ).toEqual([]);
    });

    /**
     * …and every command that HAS an action list has one of those refusals.
     *
     * The check above reads the refusals that exist and holds them to a code. It
     * says nothing about a dispatcher with no refusal at all, which is the other
     * half of the class and the half that survived: `db backup` ended in an
     * unguarded `// default: list`, so `db backup restre` and `db backup lst`
     * listed the backups and read as "ran, nothing to do" — on a command whose
     * other actions overwrite the live database.
     *
     * Derived from each page's own usage line, so a group written tomorrow with
     * an action list and no refusal fails on the commit that adds it.
     */
    describe("every documented action list has one", () => {
        /**
         * The alternatives a page's usage line puts immediately after its
         * command words — `<list|create|delete>`, `[setup|checkout]`.
         *
         * Only the FIRST token counts: a group later on the line is a flag's
         * value (`db create --type <managed|byodb>`), and refusing an unknown
         * one is the flag parser's job, not the dispatcher's.
         */
        function actionAlternatives(page: { command: string; usage: string }): string[] {
            const rest = page.usage.startsWith(page.command)
                ? page.usage.slice(page.command.length).trim()
                : "";
            const group = /^[[<]([a-z][a-z0-9|-]*)[\]>]/.exec(rest);
            if (!group) return [];
            const words = group[1].split("|");
            return words.length > 1 ? words : [];
        }

        /**
         * Whether those alternatives are ACTIONS rather than metavariables.
         *
         * `projects delete <slug|id>` has the same shape and means something
         * else entirely: it names what the positional may be, and there is
         * nothing for a dispatcher to refuse. The page's own examples tell them
         * apart — an action shows up in one as the word right after the command,
         * a metavariable never does.
         */
        function isActionGroup(page: { command: string; usage: string; examples?: string[] }): boolean {
            const alternatives = actionAlternatives(page);
            if (!alternatives.length) return false;
            const prefix = `corabase ${page.command} `;
            return (page.examples ?? []).some(example =>
                example.startsWith(prefix)
                && alternatives.includes(example.slice(prefix.length).split(/\s+/)[0])
            );
        }

        /**
         * Whether some module in this directory refuses an unknown action for
         * that command.
         *
         * Two shapes count, because both ship. Most groups call the shared
         * `requireKnownAction(group, action, KNOWN)` before the client is built;
         * a few carry their own `fail(\`Unknown <group> command: …\`)`. What is
         * NOT accepted is neither.
         */
        function refuses(command: string): boolean {
            const group = command.replace(/^cloud /, "");
            const shared = new RegExp(`requireKnownAction\\(\\s*"${group}"`);
            const literal = new RegExp("fail\\(\\s*`Unknown " + group + " command:");
            return cloudSources().some(source => shared.test(source) || literal.test(source));
        }

        const withActionLists = Object.values(ACTION_HELP).filter(isActionGroup);

        it("finds the action lists it is checking, so an empty sweep cannot pass", () => {
            expect(withActionLists.map(p => p.command).sort()).toContain("cloud db backup");
            expect(withActionLists.length).toBeGreaterThan(4);
        });

        it("reads `projects delete <slug|id>` as a positional, not as actions", () => {
            expect(withActionLists.map(p => p.command)).not.toContain("cloud projects delete");
        });

        it("refuses a word outside the list, for every one of them", () => {
            const unguarded = withActionLists.filter(page => !refuses(page.command));
            expect(
                unguarded.map(p => `${p.command} — ${p.usage}`),
                "a dispatcher with no refusal runs its default action for a typo, which reads as "
                + "\"ran, nothing to do\" on commands that overwrite live data"
            ).toEqual([]);
        });
    });
});

describe("no command's spec redeclares a global flag", () => {
    /**
     * `parseCloudArgs` merges `GLOBAL_CLOUD_FLAGS` UNDER the command's own spec,
     * so a per-command key that repeats a global one wins the merge — and it
     * does not shadow the global's other readers, which go on reading the raw
     * line for themselves.
     *
     * `webhooks create --url` was the live instance. `resolveCloudUrl` reads
     * `--url` off the raw line for every command in this family, so
     * `webhooks create --name x --table y --url https://example.com/hook` sent
     * the customer's webhook endpoint to `requireClient` as the control plane to
     * authenticate against. The documented example could not create a webhook.
     * The flag is `--endpoint` now; this is the sweep for the class.
     */
    it("finds the specs it is checking, so an empty sweep cannot pass", () => {
        expect(specFlagsBySource().length).toBeGreaterThan(20);
    });

    it("declares no flag that GLOBAL_SPEC_KEYS already covers", () => {
        const collisions = specFlagsBySource().filter(entry => GLOBAL_SPEC_KEYS.has(entry.flag));
        expect(
            collisions.map(c => `${c.file}: ${c.flag}`),
            "a spec key with a global's spelling replaces the global in the merge, while the global's "
            + "other readers keep reading the raw line — so the two disagree about what the value means."
        ).toEqual([]);
    });

    /**
     * …and no PAGE declares one either.
     *
     * The renderer appends the globals under every page's own flag list, so a
     * page that also declares one prints it twice, with two descriptions that do
     * not have to agree — and did not: `corabase cloud resources prune --help`
     * showed `"--yes": "Skip the confirmation. Off a terminal it refuses rather
     * than assuming."` followed by `"--yes, -y": "Skip confirmation prompts"`,
     * and `db backup` and `db pitr` each had a third wording of their own.
     *
     * What a command DOES with a global belongs in its notes, where it reads as
     * a fact about that command rather than as a competing definition of the
     * flag.
     */
    it("no page redeclares a global flag either", () => {
        const collisions: string[] = [];
        for (const [command, page] of Object.entries(ACTION_HELP)) {
            for (const [flag] of page.flags ?? []) {
                // Pages spell a flag with its metavariable — `--target <timestamp>`.
                const name = flag.split(/[\s,]/)[0];
                if (GLOBAL_SPEC_KEYS.has(name)) collisions.push(`${command}: ${flag}`);
            }
        }
        expect(
            collisions,
            "the renderer appends the globals to every page, so a page declaring one prints it twice"
        ).toEqual([]);
    });
});

describe("ACTION_HELP", () => {
    it("has a page for every command that parses its own line", () => {
        const missing = commandsThatParseTheirOwnLine().filter(command => !ACTION_HELP[command]);
        expect(
            missing,
            `no --help page for: ${missing.join(", ")}. A command with its own flags and no page ` +
            "falls through to its group's index, which lists sibling actions and not one flag."
        ).toEqual([]);
    });

    it("finds the commands it is checking, so an empty sweep cannot pass", () => {
        // Without this, a rename of `parseCloudArgs`'s `command` field would
        // make the check above vacuous and silent.
        expect(commandsThatParseTheirOwnLine().length).toBeGreaterThan(10);
    });

    it("finds the group pages it subtracts, so the subtraction cannot swallow the sweep", () => {
        // The other half of the same guard: if `printGroupHelp` were renamed,
        // this would return nothing and the subtraction would be a no-op — which
        // is the safe direction, but silent. If it returned everything, the
        // sweep above would pass vacuously.
        expect(commandsWithAGroupPage().sort()).toEqual(
            ["access", "db", "debug", "domains", "env", "extensions", "orgs", "settings", "storage"]
        );
    });

    it("pairs every page with a spec, or with an explicit null", () => {
        // Without this, adding a page and forgetting the pairing would silently
        // exempt it from every check below.
        expect(Object.keys(SPECS).sort()).toEqual(Object.keys(ACTION_HELP).sort());
    });

    it.each(Object.keys(ACTION_HELP))("%s documents every flag its command parses", (key) => {
        const spec = SPECS[key];
        if (!spec) return;
        const documented = documentedNames(ACTION_HELP[key]);
        for (const flag of documentableKeys(spec)) {
            expect(documented, `${key} does not document ${flag}`).toContain(flag);
        }
    });

    it.each(Object.keys(ACTION_HELP))("%s documents no flag its command would reject", (key) => {
        const spec = SPECS[key];
        if (!spec) return;
        // The other direction, and the one that catches a renamed flag: a page
        // naming a flag the parser does not declare sends the reader to a
        // command that exits on `ARG_UNKNOWN_OPTION`.
        for (const flag of documentedNames(ACTION_HELP[key])) {
            expect(
                Object.keys(spec).includes(flag) || GLOBAL_SPEC_KEYS.has(flag),
                `${key} documents ${flag}, which its spec does not declare`
            ).toBe(true);
        }
    });

    it.each(Object.keys(ACTION_HELP))("%s carries a usage line and at least one example", (key) => {
        const entry = ACTION_HELP[key];
        expect(entry.usage.startsWith("cloud ")).toBe(true);
        expect(entry.examples.length).toBeGreaterThan(0);
        // Every example is a runnable line, not a fragment — this is what a
        // reader copies, and `check-doc-commands.mjs` checks the same shape for
        // the markdown.
        for (const example of entry.examples) expect(example.startsWith("corabase cloud ")).toBe(true);
    });

    /**
     * A group's usage line lists action words, and those words have to be the
     * ones the group dispatches.
     *
     * `cloud billing [portal|usage]` was the page; the dispatch answered `setup`
     * and `checkout`. So both documented words fell out of the chain into the
     * default action and printed the billing account — a page describing two
     * commands that do not exist, answering as if they did.
     */
    it.each([
        ["billing", BILLING_ACTIONS],
        ["usage", USAGE_ACTIONS],
        ["app-key", APP_KEY_ACTIONS],
        ["service-key", SERVICE_KEY_ACTIONS],
        ["guests", GUESTS_ACTIONS],
        ["clusters", CLUSTERS_ACTIONS],
        ["deploy-hooks", DEPLOY_HOOKS_ACTIONS],
        ["alerts", ALERTS_ACTIONS]
    ])("%s's usage line names the actions it dispatches", (key, dispatched) => {
        expect(actionWordsIn(ACTION_HELP[key].usage).sort()).toEqual([...dispatched].sort());
    });

    it("says, on the two commands that hide it, where a managed database comes from", () => {
        // The fact the whole ticket turns on: nothing is provisioned until the
        // first deploy, so `db test` failing before then is not a fault, and
        // polling for readiness never terminates.
        const notes = [...(ACTION_HELP["db create"].notes ?? []), ...(ACTION_HELP["projects create"].notes ?? [])]
            .join(" ");
        expect(notes.toLowerCase()).toContain("first deploy");
    });
});

describe("printActionHelp", () => {
    it("prints the flags rather than the index page", () => {
        const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
        try {
            printActionHelp(ACTION_HELP["projects create"]);
            const printed = log.mock.calls.map(c => String(c[0])).join("\n");
            expect(printed).toContain("--subdomain");
            expect(printed).toContain("--db <managed|byodb|none>");
        } finally {
            log.mockRestore();
        }
    });
});

/**
 * What the compute pages say about a database change and the default size —
 * both were wrong once: a database change "waited for the maintenance window"
 * on a control plane that applies it on consent, and the default app "burst to
 * 2 CPU / 2 GiB" in every region.
 */
describe("the compute pages", () => {
    const text = (key: string) => {
        const page = ACTION_HELP[key];
        return [page.summary, ...page.flags.map(([, d]) => d), ...(page.notes ?? [])].join("\n");
    };

    it("says the default per region, once, and the CPU and memory flags point at it", () => {
        const set = text("compute set");
        expect(set).toContain(
            "On Belgium (europe-west1) the default reserves 100m CPU and 384Mi and can burst to 2 CPU and 2 GiB; "
            + "in Falkenstein and Helsinki memory may stretch to 1.4× the request and CPU to 10× (at most 1.7 vCPU). "
            + "`corabase cloud compute` shows your project's numbers."
        );
        expect(set).not.toMatch(/bursting to 2/);
    });

    it("says a database change applies now, restarts the database, and is billed at the current size until it runs", () => {
        const set = text("compute set");
        expect(set).toContain("A database change applies now; billed at the current size until it is running.");
        expect(set).toContain("about a minute, 3 minutes at worst; the app answers with an error until it is back");
        expect(set).toContain("acknowledgeDatabaseRestart");
        for (const key of ["compute", "compute set", "compute apply"]) {
            expect(text(key)).not.toMatch(/waits for the maintenance window|scheduled for the project's maintenance window|instead of in its maintenance window/);
        }
    });
});
