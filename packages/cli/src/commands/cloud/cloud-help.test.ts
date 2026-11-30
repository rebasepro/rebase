/**
 * `--help` prints a page. It does not run the command.
 *
 * Every one of these was broken, and each broke differently, which is why the
 * assertions are about the dispatcher rather than about any one group:
 *
 *  - `cli.ts` rewrote the subcommand to the literal `"--help"` whenever the flag
 *    appeared anywhere, so the group never reached this dispatcher and every
 *    `corabase cloud <group> --help` printed the same index page. Seven modules
 *    carry their own `"--help": Boolean` that could not run.
 *  - Passing `--help` through as the *action* fixed only the groups that
 *    happened to switch on it. The rest take `rawArgs` and ignore the action, so
 *    the flag did nothing and the command ran: `env --help` tried to list
 *    variables and failed on "No project specified", `deploy --help` began
 *    resolving a project, and `link --help` opened an interactive project
 *    picker — a prompt, from a flag whose whole job is to print and exit.
 *
 * So the property under test is not "the right page appears" but "no handler is
 * reached at all". A regression here does not look like wrong text; it looks
 * like a CI job hanging on a prompt.
 */
import { describe, expect, it, vi, beforeEach, afterEach, type MockInstance } from "vitest";

// Every group module is mocked, so *any* call into one is a test failure rather
// than a network request or a prompt. This is the assertion — the expectations
// below just name it.
vi.mock("./auth", () => ({ loginCommand: vi.fn(), logoutCommand: vi.fn(), whoamiCommand: vi.fn() }));
vi.mock("./tokens", () => ({ tokensCommand: vi.fn() }));
vi.mock("./link", () => ({ linkCommand: vi.fn(), unlinkCommand: vi.fn(), selectOrgCommand: vi.fn(), openCommand: vi.fn() }));
vi.mock("./projects", () => ({ listProjects: vi.fn(), createProject: vi.fn(), projectInfo: vi.fn(), deleteProject: vi.fn() }));
vi.mock("./deploy", () => ({ deployCommand: vi.fn(), logsCommand: vi.fn() }));
vi.mock("./orgs", () => ({ orgsCommand: vi.fn(), printOrgsHelp: vi.fn() }));
vi.mock("./databases", () => ({ dbCommand: vi.fn(), printDbHelp: vi.fn() }));
vi.mock("./env", () => ({ envCommand: vi.fn(), printEnvHelp: vi.fn() }));
vi.mock("./domains", () => ({ domainsCommand: vi.fn(), printDomainsHelp: vi.fn() }));
vi.mock("./extensions", () => ({ extensionsCommand: vi.fn(), printExtensionsHelp: vi.fn() }));
vi.mock("./settings", () => ({ settingsCommand: vi.fn(), printSettingsHelp: vi.fn() }));
vi.mock("./deployments", () => ({ deploymentsListCommand: vi.fn(), rollbackCommand: vi.fn(), cancelCommand: vi.fn() }));
vi.mock("./power", () => ({ powerCommand: vi.fn() }));
vi.mock("./debug", () => ({ debugCommand: vi.fn(), printDebugHelp: vi.fn() }));
vi.mock("./cron", () => ({ cronCommand: vi.fn() }));
vi.mock("./connect", () => ({ connectCommand: vi.fn() }));
vi.mock("./previews", () => ({ previewsCommand: vi.fn() }));
vi.mock("./resources", () => ({
    statusCommand: vi.fn(), metricsCommand: vi.fn(), webhooksCommand: vi.fn(),
    storageCommand: vi.fn(), clustersCommand: vi.fn(), billingCommand: vi.fn(),
    printStorageHelp: vi.fn()
}));
vi.mock("./context", async (importOriginal) => {
    const actual = await importOriginal<typeof import("./context")>();
    return {
        ...actual,
        initOutputMode: vi.fn(),
        // The one that turns a missing project into a hard exit. Mocked so a
        // regression surfaces as "requireProjectRef was called" rather than as
        // the process dying mid-test.
        requireProjectRef: vi.fn(() => "proj_test")
    };
});

const { cloudCommand, CLOUD_GROUPS, CLOUD_GROUP_NAMES, GROUP_HELP, GROUP_ALIASES } = await import("./index");
const { ACTION_HELP } = await import("./action-help");
const context = await import("./context");
const link = await import("./link");
const deploy = await import("./deploy");
const env = await import("./env");
const projects = await import("./projects");
const databases = await import("./databases");
const resources = await import("./resources");
const tokens = await import("./tokens");

/**
 * The help printers, excluded from the "nothing ran" sweep because calling them
 * is the point. Held by identity: `vi.fn()` mocks are anonymous, so an earlier
 * version of this filtered on `getMockName().startsWith("print")` and matched
 * nothing — which made `storage --help` look like a failure for calling its own
 * help page.
 */
const PRINTERS: unknown[] = [
    resources.printStorageHelp, env.printEnvHelp, databases.printDbHelp
];

/** Every mocked handler, so "nothing ran" can be asserted in one place. */
function allHandlers() {
    return [
        ...Object.values(link), ...Object.values(deploy), ...Object.values(projects),
        ...Object.values(resources), env.envCommand, databases.dbCommand, tokens.tokensCommand,
        context.requireProjectRef
    ].filter(f => vi.isMockFunction(f) && !PRINTERS.includes(f));
}

function argv(...tokens: string[]): string[] {
    // rawArgs is the full process.argv; the group sits at index 3.
    return ["node", "corabase", "cloud", ...tokens];
}

let logSpy: MockInstance<typeof console.log>;

beforeEach(() => {
    vi.clearAllMocks();
    logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
});

afterEach(() => {
    logSpy.mockRestore();
});

/**
 * Groups with a page of their own, and the printer each must reach.
 * Aliases included deliberately — `domain` and `domains` are both accepted by
 * the dispatcher, so both have to route.
 */
const WITH_OWN_PAGE: Array<[string, () => unknown]> = [
    ["env", () => env.printEnvHelp],
    ["db", () => databases.printDbHelp],
    ["database", () => databases.printDbHelp],
    ["storage", () => resources.printStorageHelp]
];

describe("corabase cloud <group> --help", () => {
    it.each(WITH_OWN_PAGE)("routes %s to its own help page", async (group, printer) => {
        await cloudCommand(group, argv(group, "--help"));
        expect(printer()).toHaveBeenCalledTimes(1);
    });

    it.each([
        ["env"], ["db"], ["deploy"], ["link"], ["projects"], ["logs"],
        ["status"], ["billing"], ["storage"], ["domains"], ["settings"]
    ])("runs no handler for %s", async (group) => {
        await cloudCommand(group, argv(group, "--help"));
        for (const handler of allHandlers()) {
            expect(handler).not.toHaveBeenCalled();
        }
    });

    it("does not open the interactive picker for `link --help`", async () => {
        // The regression that motivated central handling: a flag that printed
        // text on every other command sat waiting for keyboard input here.
        await cloudCommand("link", argv("link", "--help"));
        expect(link.linkCommand).not.toHaveBeenCalled();
    });

    it("does not resolve a project for `deploy --help`", async () => {
        await cloudCommand("deploy", argv("deploy", "--help"));
        expect(deploy.deployCommand).not.toHaveBeenCalled();
        expect(context.requireProjectRef).not.toHaveBeenCalled();
    });

    it("keeps `deploy --help` in the family's piped mode: deploy's human-when-piped is for its result, not its help", async () => {
        vi.mocked(context.initOutputMode).mockClear();
        await cloudCommand("deploy", argv("deploy", "--help"));
        expect(vi.mocked(context.initOutputMode).mock.calls.some(([, opts]) => opts?.whenPiped === "human")).toBe(false);
        await cloudCommand("deploy", argv("deploy"));
        expect(vi.mocked(context.initOutputMode).mock.calls.some(([, opts]) => opts?.whenPiped === "human")).toBe(true);
    });

    it("honours -h as well as --help", async () => {
        await cloudCommand("env", argv("env", "-h"));
        expect(env.printEnvHelp).toHaveBeenCalledTimes(1);
        expect(env.envCommand).not.toHaveBeenCalled();
    });

    it("still dispatches normally without the flag", async () => {
        // The guard must not swallow real invocations — a `--help` check that
        // matched too eagerly would break every command instead of fixing help.
        await cloudCommand("env", argv("env", "list"));
        expect(env.envCommand).toHaveBeenCalledTimes(1);
        expect(env.printEnvHelp).not.toHaveBeenCalled();
    });

    it.each([
        ["projects", "create", "--subdomain"],
        ["db", "create", "--type"],
        ["deploy", undefined, "--timeout"],
        ["clusters", "verify", "--baseline"]
    ] as const)("prints %s %s's own flags, not the index page", async (group, action, flag) => {
        // The gap the action pages close. Group-level help was all there was,
        // so these printed a list of groups and no flags at all — which is how
        // `--name`, `--subdomain` and `--type` came to be found by reading a
        // sourcemap on a real first deploy.
        const line = action ? [group, action, "--help"] : [group, "--help"];
        await cloudCommand(group, argv(...line));

        const printed = logSpy.mock.calls.map(c => String(c[0])).join("\n");
        expect(printed).toContain(flag);
        for (const handler of allHandlers()) expect(handler).not.toHaveBeenCalled();
    });

    /**
     * The third word. Depth two was fixed; depth three was not, so every leaf
     * command's flags stayed undiscoverable — `storage attach`'s six were read
     * out of `dist/index.es.js` by somebody deploying a real project, and the
     * only way to learn that `storage create` takes none was the same one.
     */
    it.each([
        ["storage", "attach", "--force-path-style"],
        ["storage", "create", "platform-managed"],
        ["env", "set", "--secret"],
        ["env", "pull", "--output"],
        ["db", "pitr", "--target"],
        ["db", "backup", "--yes"],
        ["notifications", "add", "--events"],
        ["deployments", "list", "--limit"],
        ["domains", "add", "<domain>"]
    ] as const)("prints %s %s's own page, not its group's index", async (group, action, expected) => {
        await cloudCommand(group, argv(group, action, "--help"));

        const printed = logSpy.mock.calls.map(c => String(c[0])).join("\n");
        expect(printed).toContain(`corabase cloud ${group} ${action}`);
        expect(printed).toContain(expected);
        for (const handler of allHandlers()) expect(handler).not.toHaveBeenCalled();
    });

    it("finds a leaf page through the group's alias", async () => {
        // The dispatcher accepts `database` wherever it accepts `db`, so help
        // has to as well — otherwise half the spellings of a command have no
        // page and the reader cannot tell which half they typed.
        await cloudCommand("database", argv("database", "create", "--help"));

        const printed = logSpy.mock.calls.map(c => String(c[0])).join("\n");
        expect(printed).toContain("--type");
    });

    /**
     * The claim the docs make — "every group answers `--help`" — as a test.
     *
     * It was not true. Fourteen of the twenty-nine words the index lists had no
     * page of their own and fell through to the index itself, which is a list of
     * groups and not one flag: `login --password`, `link`'s positional URL, the
     * `-y` that `stop` requires and every resource dial had no discoverable
     * spelling anywhere in the CLI. A help page that answers with the table of
     * contents is indistinguishable from one that is missing, which is why this
     * asserts on the index's own headline rather than on "something printed".
     */
    it("gives every group the index lists a page of its own", () => {
        const missing = CLOUD_GROUP_NAMES.filter(
            group => !(ACTION_HELP[GROUP_ALIASES[group] ?? group] || GROUP_HELP[group])
        );
        expect(
            missing,
            `no --help page for: ${missing.join(", ")}. A group with none falls through to the index, `
            + "which lists sibling groups and not one flag."
        ).toEqual([]);
    });

    it.each(CLOUD_GROUP_NAMES)("answers `%s --help` without falling through to the index", async (group) => {
        await cloudCommand(group, argv(group, "--help"));
        const printed = logSpy.mock.calls.map(c => String(c[0])).join("\n");
        // The index page's headline. A group whose own printer is mocked here
        // prints nothing at all, which is also not the index.
        expect(printed).not.toContain("Manage your apps on Corabase Cloud");
        for (const handler of allHandlers()) expect(handler).not.toHaveBeenCalled();
    });

    it("prints the deployments page for `releases --help`, the spelling the dispatch has always taken", async () => {
        await cloudCommand("releases", argv("releases", "--help"));
        const printed = logSpy.mock.calls.map(c => String(c[0])).join("\n");
        expect(printed).toContain("corabase cloud deployments");
        expect(printed).not.toContain("Manage your apps on Corabase Cloud");
    });

    it("keeps the retired `webhooks` off the index, and still answers it with its refusal", async () => {
        expect(CLOUD_GROUP_NAMES).not.toContain("webhooks");
        await cloudCommand("webhooks", argv("webhooks", "list"));
        expect(resources.webhooksCommand).toHaveBeenCalledTimes(1);
    });

    it("still falls back to the index for a word that is not a group", async () => {
        await cloudCommand("nonesuch", argv("nonesuch", "--help"));
        expect(logSpy).toHaveBeenCalled();
        const printed = logSpy.mock.calls.map(c => String(c[0])).join("\n");
        expect(printed).toContain("Manage your apps on Corabase Cloud");
    });

    /**
     * The index lists each group once.
     *
     * `clusters` appeared twice, in the same section, under two different
     * descriptions — because the page existed as a hand-formatted template
     * literal beside the array that fed the JSON form, so nothing related the
     * two. The page is generated from the array now, and this is what keeps the
     * array from growing its own duplicate.
     */
    it("names each group exactly once", () => {
        expect(CLOUD_GROUP_NAMES).toEqual([...new Set(CLOUD_GROUP_NAMES)]);
    });

    it("prints each group exactly once on the page a person reads", async () => {
        await cloudCommand(undefined, argv());
        const printed = logSpy.mock.calls.map(c => String(c[0])).join("\n");
        for (const group of CLOUD_GROUP_NAMES) {
            const lines = printed.split("\n").filter(line => new RegExp(`^\\s{2}${group}(\\s|$)`).test(line));
            expect(lines.length, `${group} appears ${lines.length} times on the index`).toBe(1);
        }
    });

    it("gives every group on the page a description", () => {
        for (const entry of CLOUD_GROUPS) expect(entry.description.length).toBeGreaterThan(0);
    });
});
