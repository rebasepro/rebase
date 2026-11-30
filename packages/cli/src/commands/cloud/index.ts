/**
 * CLI command: `corabase cloud <group> [action] [options]`
 *
 * A single entry point for everything you do against Corabase Cloud — the hosted
 * control plane. Auth, project link, deploys, databases, and the rest are all
 * dispatched from here. Individual groups live in sibling modules; this file
 * only routes and prints help.
 */
import { eventsCommand } from "./maintenance";
import arg from "arg";
import chalk from "chalk";
import { accessTokenCommand, loginCommand, logoutCommand, whoamiCommand } from "./auth";
import { tokensCommand } from "./tokens";
import { linkCommand, unlinkCommand, selectOrgCommand, openCommand, resolveDeployProjectRef } from "./link";
import { listProjects, createProject, projectInfo, deleteProject, transferProject, resolveProjectArg } from "./projects";
import { cloudInitCommand } from "./init";
import { claimCommand } from "./claim";
import { deployCommand, logsCommand } from "./deploy";
import { orgsCommand, printOrgsHelp } from "./orgs";
import { accessCommand, printAccessHelp } from "./access";
import { dbCommand, printDbHelp } from "./databases";
import { envCommand, printEnvHelp } from "./env";
import { domainsCommand, printDomainsHelp } from "./domains";
import { extensionsCommand, printExtensionsHelp } from "./extensions";
import { settingsCommand, printSettingsHelp } from "./settings";
import { deploymentsListCommand, rollbackCommand, cancelCommand } from "./deployments";
import { powerCommand } from "./power";
import { sleepCommand } from "./sleep";
import { debugCommand, printDebugHelp } from "./debug";
import { cronCommand } from "./cron";
import { connectCommand } from "./connect";
import { previewsCommand } from "./previews";
import { usageCommand } from "./usage";
import { appKeyCommand } from "./app-key";
import { serviceKeyCommand } from "./service-key";
import { guestsCommand } from "./guests";
import { activityCommand } from "./activity";
import { notificationsCommand } from "./notifications";
import { deployHooksCommand } from "./deploy-hooks";
import { alertsCommand } from "./alerts";
import {
    statusCommand,
    metricsCommand,
    webhooksCommand,
    storageCommand,
    computeCommand,
    clustersCommand,
    billingCommand,
    printStorageHelp
} from "./resources";
import { declaredResourcesCommand } from "./declared-resources";
import {
    requireProjectRef,
    initOutputMode,
    printGroupHelp,
    fail,
    GLOBAL_CLOUD_FLAGS,
    type HelpAction
} from "./context";
import { ACTION_HELP, printActionHelp } from "./action-help";

/**
 * Every flag in the `corabase cloud` family that takes a value, and the short
 * spellings of them — the globals aside, which `GLOBAL_CLOUD_FLAGS` declares.
 *
 * {@link positionals} needs them for one reason: `arg` only consumes a flag's
 * value when the flag is declared, and an undeclared one leaves its value
 * behind as a bare word in the action's position. `corabase cloud deployments
 * --limit 5` dispatched to an action called "5", `corabase cloud debug --host
 * staging.example.com` to one called "staging.example.com", and `corabase cloud
 * projects --name shop create` to one called "shop" — each refused as an unknown
 * command, for a line the command's own help offers.
 *
 * Every value is `String` whatever the command reads it as: only consumption
 * matters here, and the command parses the value itself. One list for the whole
 * family works because no flag takes a value in one command and none in
 * another; `value-flags.test.ts` holds that, and holds this list to the specs
 * the commands declare in both directions, so a new value flag fails a test
 * until it is added here.
 */
export const CLOUD_VALUE_FLAGS = {
    "--access-key-id": String,
    "--action": String,
    "--actor": String,
    "--after": String,
    "--allow": String,
    "--allow-header": String,
    "--allow-method": String,
    "--allow-origin": String,
    "--autoscale-cpu-target": String,
    "--autoscale-max": String,
    "--backup-access-key-id": String,
    "--backup-bucket": String,
    "--backup-endpoint": String,
    "--backup-secret-access-key": String,
    "--base-domain": String,
    "--before": String,
    "--branch": String,
    "--bucket": String,
    "--bundle-dir": String,
    "--ca-out": String,
    "--can": String,
    "--collection": String,
    "--connection-string": String,
    "--cpu": String,
    "--day": String,
    "--database": String,
    "--db": String,
    "--db-autoscale-max-cpu": String,
    "--db-autoscale-max-memory": String,
    "--db-cpu": String,
    "--db-instances": String,
    "--db-memory": String,
    "--egress-address": String,
    "--email": String,
    "--endpoint": String,
    "--events": String,
    "--expires-in": String,
    "--file": String,
    "--format": String,
    "--from": String,
    "--from-import": String,
    "--function": String,
    "--grep": String,
    "--host": String,
    "--hour": String,
    "--hours": String,
    "--ingress-address": String,
    "--ingress-address-v6": String,
    "--kubeconfig": String,
    "--level": String,
    "--limit": String,
    "--live-timeout": String,
    "--managed-storage": String,
    "--memory": String,
    "--message": String,
    "--minutes": String,
    "--month": String,
    "--name": String,
    "--older-than": String,
    "--org": String,
    "--output": String,
    "--password": String,
    "--platform-rebuilds": String,
    "--port": String,
    "--preview-name": String,
    "--provider": String,
    // `clusters registry` (b403f036d5): its three values, so a flag's value is
    // never read as the action.
    "--pull-key-file": String,
    "--push-service-account": String,
    "--region": String,
    "--remove": String,
    "--replicas": String,
    "--repo": String,
    "--repository": String,
    "--role": String,
    "--scale-to-zero": String,
    "--schemas": String,
    "--secret-access-key": String,
    "--series": String,
    "--since": String,
    "--slug": String,
    "--source": String,
    "--spot": String,
    "--status": String,
    "--storage": String,
    "--studio": String,
    "--subdomain": String,
    "--table": String,
    "--tail": String,
    "--tables": String,
    "--target": String,
    "--timeout": String,
    "--to": String,
    "--to-org": String,
    "--type": String,
    "--out": "--output",
    "-e": "--email",
    "-m": "--message",
    "-n": "--name"
} as const;

/**
 * Positional tokens after `corabase cloud` (group, action, …).
 *
 * Two things stop a flag being mistaken for the group or the action.
 * `GLOBAL_CLOUD_FLAGS` and {@link CLOUD_VALUE_FLAGS} are declared so `arg`
 * *consumes* every flag of the family that takes a value — critically together
 * with its value, which is the half that filtering cannot do. The leading-`-`
 * skip then covers a flag nobody declared, so an unrecognised boolean shifts
 * nothing.
 *
 * A flag this family has never heard of, that takes a value, is the one shape
 * still unresolvable here — there is no way to know whether the token after it
 * is its value or the action. The command's own strict parse refuses that flag
 * anyway, so the only cost is which refusal the caller reads.
 *
 * Exported so its tests can drive the real thing. The dispatch test used to
 * re-implement it locally as `slice(3).filter(a => !a.startsWith("-"))` — which
 * filtered flags, while this function did not — so the test asserted the
 * behaviour we wanted against a copy that had it, and stayed green for as long
 * as the real dispatcher was broken.
 */
export function positionals(rawArgs: string[]): string[] {
    let rest: string[];
    try {
        rest = arg({ ...CLOUD_VALUE_FLAGS, ...GLOBAL_CLOUD_FLAGS }, { argv: rawArgs.slice(3), permissive: true })._;
    } catch {
        // A value flag at the end of the line with no value. The command's own
        // parse names that problem in the family's refusal envelope; here it is
        // enough to find the words as the globals alone see them.
        rest = arg(GLOBAL_CLOUD_FLAGS, { argv: rawArgs.slice(3), permissive: true })._;
    }
    let i = 0;
    while (i < rest.length && rest[i].startsWith("-")) i++;
    return rest.slice(i);
}

/**
 * The help page for each group, keyed by every alias the dispatch below accepts.
 *
 * Aliases are listed explicitly rather than normalised first, so a group that
 * gains one and forgets it here degrades to the index page — wrong, but a page.
 * `cloud-help.test.ts` asserts the two stay in step.
 *
 * A group absent from this map has no page of its own; the index lists it.
 */
/**
 * The second spelling of a group, mapped to the one the pages are keyed on.
 *
 * The dispatch below accepts both (`case "db": case "database":`), so help has
 * to as well, or half the spellings of a command have no page.
 */
export const GROUP_ALIASES: Record<string, string> = {
    database: "db",
    domain: "domains",
    extension: "extensions",
    org: "orgs",
    preview: "previews",
    project: "projects",
    // `releases` has always dispatched to `deployments`; its help page is that one.
    releases: "deployments"
};

export const GROUP_HELP: Record<string, () => void> = {
    env: printEnvHelp,
    domains: printDomainsHelp,
    domain: printDomainsHelp,
    extensions: printExtensionsHelp,
    extension: printExtensionsHelp,
    settings: printSettingsHelp,
    orgs: printOrgsHelp,
    org: printOrgsHelp,
    access: printAccessHelp,
    db: printDbHelp,
    database: printDbHelp,
    debug: printDebugHelp,
    storage: printStorageHelp
};

export async function cloudCommand(subcommand: string | undefined, rawArgs: string[]): Promise<void> {
    // Latch the output mode FIRST — before anything can print or `fail` — so the
    // whole command family agrees on human vs. machine-readable output.
    initOutputMode(rawArgs);

    const pos = positionals(rawArgs);
    // The positionals win over the `subcommand` the top-level parser handed us.
    // Both describe the same token, but only this one is resolved against a
    // flag spec: `cli.ts` is generic across every command and cannot know which
    // flags `cloud` takes, so with `cloud --json storage create` it reported the
    // subcommand as `"--json"`. Falling back to it keeps the parameter useful
    // when a caller passes a group that is not in `rawArgs` at all.
    const group = pos[0] ?? (subcommand !== "--help" ? subcommand : undefined);
    // A piped `cloud deploy` prints its summary, not JSON — see `initOutputMode`.
    // Re-latched here rather than decided above because the group is only known
    // now; nothing between the two calls prints.
    // `--help` has to be recovered from `rawArgs` rather than read off `pos`.
    // `positionals()` resolves against `GLOBAL_CLOUD_FLAGS`, which declares
    // `--help`, so `arg` *consumes* it — correct for `--project` and `--json`,
    // which modify a command, but wrong for `--help`, which replaces it.
    const wantsHelp = rawArgs.includes("--help") || rawArgs.includes("-h");
    // Not for `--help`: a help page is a reference a program reads, and every
    // other page in the family is one JSON value when piped. `deploy --help`
    // alone printed text, so an agent reading the family's help as JSON
    // choked on exactly the command it most needed to read.
    if ((group === "deploy" || group === "access-token") && !wantsHelp) initOutputMode(rawArgs, { whenPiped: "human" });
    // A flag is never an action. `corabase cloud env --frobnicate` used to read
    // the flag as the action and refuse it as an unknown *command* — a refusal,
    // but about the wrong half of the line; the group's own parser is what
    // knows the flag is undeclared, and it never got the chance to say so.
    // Skipped here rather than in `positionals()`, whose contract past the
    // action is deliberately "these are somebody else's positionals".
    const action = pos.slice(1).find(token => !token.startsWith("-"));

    // The index help is for `corabase cloud` and `corabase cloud --help` — that is,
    // when no group was named. It used to also fire whenever `subcommand` was
    // the literal `"--help"`, which `cli.ts` set for *any* `--help` anywhere in
    // the line, so `corabase cloud env --help` printed this page instead of env's
    // and the per-group help in seven modules was unreachable. Keyed on the
    // group now, which is the thing that actually decides whose help this is.
    if (!group) {
        printCloudHelp();
        return;
    }

    // `--help` is answered here, before dispatch, and never by the command.
    //
    // Routing it as an action instead only worked for the groups that happened
    // to have a `case "--help"`. The others took `rawArgs` and ignored the
    // action entirely, so the flag did nothing and the command ran: `rebase
    // cloud env --help` tried to list variables and failed on "No project
    // specified", `corabase cloud deploy --help` started resolving a project, and
    // `corabase cloud link --help` opened an *interactive project picker* — a
    // prompt, from a flag whose entire job is to print text and exit.
    //
    // Answering centrally makes that structurally impossible: `--help` cannot
    // reach a handler, so it cannot prompt, call the API, or need a linked
    // project. A group without its own page falls back to the index rather than
    // to running something.
    //
    // Resolved most-specific-first. Group-level was all there was, so `rebase
    // cloud projects create --help` and `corabase cloud deploy --help` printed the
    // index — a list of groups, no flags — and `--name`, `--subdomain` and
    // `--type` had no discoverable spelling anywhere in the CLI. They were found
    // on a real first deploy by reading `dist/index.es.js.map`.
    if (wantsHelp) {
        // Through the alias, because the dispatch accepts both spellings and a
        // page keyed on one of them is not a page for the other: `corabase cloud
        // database create --help` reached the group index while
        // `corabase cloud db create --help` printed the flags.
        const canonical = GROUP_ALIASES[group] ?? group;
        // Most specific first: `storage keys create --help` has a page of its
        // own, and falls back to `storage keys`'s when the third word is an
        // argument rather than an action (`storage create my-bucket --help`).
        const subAction = action ? pos.slice(1).filter(token => !token.startsWith("-"))[1] : undefined;
        const forSubAction = subAction ? ACTION_HELP[`${canonical} ${action} ${subAction}`] : undefined;
        const forAction = action ? ACTION_HELP[`${canonical} ${action}`] : undefined;
        const page = forSubAction ?? forAction ?? ACTION_HELP[canonical];
        if (page) {
            printActionHelp(page);
            return;
        }
        (GROUP_HELP[group] ?? printCloudHelp)();
        return;
    }

    switch (group) {
        /* auth */
        case "login":
            await loginCommand(rawArgs);
            break;
        case "logout":
            await logoutCommand(rawArgs);
            break;
        case "whoami":
            await whoamiCommand(rawArgs);
            break;
        case "access-token":
            await accessTokenCommand(rawArgs);
            break;
        case "tokens":
            await tokensCommand(action, rawArgs);
            break;

        /* context / link */
        case "link":
            await linkCommand(rawArgs);
            break;
        case "unlink":
            unlinkCommand(rawArgs);
            break;
        case "use":
            await selectOrgCommand(rawArgs);
            break;
        case "open":
            openCommand(rawArgs);
            break;
        case "connect":
            await connectCommand(rawArgs);
            break;

        /* projects */
        case "init":
            await cloudInitCommand(rawArgs);
            break;
        case "claim":
            await claimCommand(rawArgs);
            break;
        case "projects":
        case "project":
            await projectsGroup(action, rawArgs);
            break;

        /* deploy + logs (operate on linked/--project) */
        case "deploy":
            await deployCommand(rawArgs, () => resolveDeployProjectRef(rawArgs));
            break;
        case "logs":
            await logsCommand(rawArgs, requireProjectRef(rawArgs));
            break;
        case "previews":
        case "preview":
            await previewsCommand(action, rawArgs);
            break;
        case "deployments":
        case "releases":
            await deploymentsGroup(action, rawArgs);
            break;
        case "rollback":
            await rollbackCommand(rawArgs);
            break;
        case "cancel":
            await cancelCommand(rawArgs);
            break;
        case "start":
        case "stop":
        case "restart":
            await powerCommand(group, rawArgs);
            break;
        case "sleep":
            await sleepCommand(action, rawArgs);
            break;
        case "status":
            await statusCommand(rawArgs);
            break;
        case "metrics":
            await metricsCommand(rawArgs);
            break;
        case "debug":
            await debugCommand(action, rawArgs);
            break;
        case "cron":
            await cronCommand(action, rawArgs);
            break;
        case "deploy-hooks":
            await deployHooksCommand(action, rawArgs);
            break;
        case "alerts":
            await alertsCommand(action, rawArgs);
            break;

        /* env / domains / extensions / settings */
        case "env":
            await envCommand(action, rawArgs);
            break;
        case "domains":
        case "domain":
            await domainsCommand(action, rawArgs);
            break;
        case "extensions":
        case "extension":
            await extensionsCommand(action, rawArgs);
            break;
        case "settings":
            await settingsCommand(action, rawArgs);
            break;

        /* orgs */
        case "orgs":
        case "org":
            await orgsCommand(action, rawArgs);
            break;
        case "access":
            await accessCommand(rawArgs);
            break;

        /* databases */
        case "db":
        case "database":
            await dbCommand(action, rawArgs);
            break;

        /* other resources */
        case "webhooks":
            // Retired, and so not on the index any more: it still answers, with
            // the refusal that names where its two uses went.
            await webhooksCommand(action, rawArgs);
            break;
        case "notifications":
            await notificationsCommand(action, rawArgs);
            break;
        case "storage":
            await storageCommand(action, rawArgs);
            break;
        case "compute":
            await computeCommand(action, rawArgs);
            break;
        case "events":
            await eventsCommand(rawArgs);
            break;
        case "resources":
            // The word means the graph now, on both sides of the wire: what the
            // code declares against what the platform holds. What it used to
            // show — CPU, memory, cost — is `compute`, and a dial flag arriving
            // here is the one thing worth a pointed refusal.
            if (action === "set") {
                fail(
                    "`corabase cloud resources set` is now `corabase cloud compute set` — CPU, memory, replicas and cost.",
                    "`corabase cloud resources` lists what this project declares against what the platform provisioned.",
                    "renamed"
                );
            }
            await declaredResourcesCommand(action, rawArgs);
            break;
        case "clusters":
            await clustersCommand(action, rawArgs);
            break;
        case "usage":
            await usageCommand(rawArgs);
            break;
        case "app-key":
            await appKeyCommand(rawArgs);
            break;
        case "service-key":
            await serviceKeyCommand(rawArgs);
            break;
        case "guests":
            await guestsCommand(rawArgs);
            break;
        case "activity":
            await activityCommand(rawArgs);
            break;
        case "billing":
            await billingCommand(rawArgs);
            break;

        default:
            // Through `fail`, like every other refusal in the family — and like
            // the two group dispatchers below, which now match.
            //
            // It used to print a red line to stderr and then the ENTIRE help
            // page to stdout before exiting 1. Two things wrong with that: a
            // piped `corabase cloud typo` handed its caller ~60 lines of
            // ANSI-coloured help where the contract promises one JSON value,
            // and even on a terminal it put the remedy on the RESULTS stream of
            // a command that produced no result. The hint names `--help`, which
            // is the one command whose result the page actually is.
            fail(`Unknown cloud command: ${group}`, "Run `corabase cloud --help`.", "unknown_command");
    }
}

async function projectsGroup(action: string | undefined, rawArgs: string[]): Promise<void> {
    switch (action) {
        case "list":
        case undefined:
            await listProjects(rawArgs);
            break;
        case "create":
            await createProject(rawArgs);
            break;
        // The id is resolved by the handlers' own module, against their own flag
        // spec. `positionals()` cannot do it: it declares only the global cloud
        // flags and skips only LEADING `-` tokens, so any other flag written
        // after the action became the id — `projects delete --force` looked up
        // a project named "--force".
        case "info":
            await projectInfo(rawArgs, resolveProjectArg(rawArgs, "info"));
            break;
        case "delete":
            await deleteProject(rawArgs, resolveProjectArg(rawArgs, "delete"));
            break;
        case "transfer":
            await transferProject(rawArgs, resolveProjectArg(rawArgs, "transfer"));
            break;
        case "--help":
            printCloudHelp();
            break;
        default:
            fail(`Unknown projects command: ${action}`, "Run `corabase cloud --help`.", "unknown_command");
    }
}

async function deploymentsGroup(action: string | undefined, rawArgs: string[]): Promise<void> {
    switch (action) {
        case "list":
        case undefined:
            await deploymentsListCommand(rawArgs);
            break;
        case "--help":
            printCloudHelp();
            break;
        default:
            fail(`Unknown deployments command: ${action}`, "Run `corabase cloud --help`.", "unknown_command");
    }
}

/**
 * Every group `cloudCommand` dispatches, canonical name first, with the line the
 * index page prints for it.
 *
 * One list, rendered twice. It used to be two: a bare array of words for the
 * JSON form and a hand-formatted template literal for the terminal — which is
 * how `clusters` came to be listed on the page twice, under two different
 * descriptions, in the same section. The page is generated from this now, so a
 * group appears exactly as often as it appears here, and `cloud-help.test.ts`
 * holds the list to the dispatch switch and to the pages.
 *
 * Sub-actions are deliberately not here. Every group answers `--help` with its
 * own page now, listing its actions, their arguments and their flags; repeating
 * a subset of that on the index is the duplication this replaced.
 */
export const CLOUD_GROUPS: HelpAction[] = [
    { action: "login", section: "Auth", description: "Sign in to the control plane" },
    { action: "logout", section: "Auth", description: "Sign out" },
    { action: "whoami", section: "Auth", description: "Show the current session, or what CORABASE_TOKEN may do" },
    { action: "access-token", section: "Auth", description: "Print the bearer this CLI would send now, refreshed if close to expiry" },
    { action: "tokens", section: "Auth", description: "Tokens for CI and agents, each narrowed to one project" },

    { action: "link", section: "Project link", args: "[url]", description: "Bind this directory to a cloud project, or straight to a backend URL" },
    { action: "unlink", section: "Project link", description: "Remove the link" },
    { action: "use", section: "Project link", args: "[org]", description: "Select the active organization" },
    { action: "open", section: "Project link", description: "Open the console in a browser" },
    { action: "connect", section: "Project link", args: "<url>", description: "Add a self-hosted instance to your account, so the Corabase connector in Claude reaches it" },

    { action: "init", section: "Projects", description: "With --claim: a live backend with no account, and a link to claim it within 72 hours" },
    { action: "claim", section: "Projects", description: "The claim link of the project `init --claim` made here, and the time left; --open opens it" },
    { action: "projects", section: "Projects", description: "Create, list, inspect, transfer and delete projects" },

    { action: "deploy", section: "Deploy & observe", args: "[app]", description: "Build, upload and ship an app, following it to a terminal state" },
    { action: "logs", section: "Deploy & observe", description: "Build logs, or the runtime's with --runtime" },
    { action: "deployments", section: "Deploy & observe", description: "Deployment history: status, duration, trigger" },
    { action: "previews", section: "Deploy & observe", description: "Builds served on their own address by `deploy --preview`" },
    { action: "rollback", section: "Deploy & observe", args: "[id]", description: "Put a previous successful deployment back into service" },
    { action: "cancel", section: "Deploy & observe", description: "Stop the build in flight" },
    { action: "start", section: "Deploy & observe", description: "Bring a stopped project back" },
    { action: "stop", section: "Deploy & observe", description: "Stop the project. Downtime, so it confirms" },
    { action: "restart", section: "Deploy & observe", description: "Stop and start it again" },
    { action: "sleep", section: "Deploy & observe", args: "[status|on|off|wake]", description: "Sleep when nobody uses it, and wake on the next request" },
    { action: "status", section: "Deploy & observe", description: "One glance: URL, last deploy, and what it is waiting on" },
    { action: "metrics", section: "Deploy & observe", description: "Live CPU, memory and disk; requests and errors with --runtime; history with --history" },
    { action: "debug", section: "Deploy & observe", description: "Diagnose a misbehaving deployment. Read-only" },
    { action: "cron", section: "Deploy & observe", description: "The app's cron jobs and their run history. Read-only" },
    { action: "deploy-hooks", section: "Deploy & observe", description: "URLs that build and ship the connected repository when POSTed to" },
    { action: "alerts", section: "Deploy & observe", description: "What the platform has seen go wrong, and acknowledging or snoozing it" },

    { action: "env", section: "Config", description: "Environment variables" },
    { action: "domains", section: "Config", description: "Custom domains, their DNS records, and verification" },
    { action: "extensions", section: "Config", description: "The Postgres extension allowlist" },
    { action: "settings", section: "Config", description: "Name, subdomain, repository, branch, Studio access" },
    { action: "app-key", section: "Config", args: "[rotate]", description: "The app key `init --claim` wrote into .env, and replacing it. Owners and admins" },
    { action: "service-key", section: "Config", args: "[rotate] [--preview <name>]", description: "CORABASE_SERVICE_KEY, admin on the app's API: its state, and replacing it; a backend preview's own with --preview. Owners and admins" },

    { action: "orgs", section: "Organizations", description: "Organizations you belong to, and their members" },
    { action: "access", section: "Organizations", description: "Who can reach one project, with what role, and its invitations" },
    { action: "activity", section: "Organizations", description: "Who did what in the organization: deploys, env vars, domains, backups, members. Owners and admins" },

    { action: "db", section: "Data", description: "Attach a database, back it up, restore, point-in-time recovery" },
    { action: "storage", section: "Data", description: "The project's object storage" },
    { action: "guests", section: "Data", args: "[delete|prune]", description: "The guest users anonymous sign-in left behind: count them, delete one, delete the old ones. Owners and admins" },

    { action: "notifications", section: "Deploy & observe", description: "Send deploy, backup, billing and usage events to Slack, Discord or any URL" },
    // Both of these dispatch and have a page, and both were absent from this
    // list — so the command that names what a project costs, and the one that
    // names what it declares, were undiscoverable from `corabase cloud --help`,
    // which is where an agent finds the family.
    { action: "resources", section: "Other resources", description: "What the code declares against what the platform provisioned" },
    { action: "compute", section: "Other resources", description: "What this project reserves, what it costs, and how to change it" },
    { action: "events", section: "Other resources", description: "What happened to the backend: scaling, database changes, failovers" },
    { action: "clusters", section: "Other resources", description: "The clusters tenants run on. Platform-admin only" },
    { action: "billing", section: "Other resources", description: "The organization's billing account and card on file" },
    { action: "usage", section: "Other resources", args: "[org]", description: "Requests used this month against the allowance, and the overage so far" }
];

/** The dispatch words alone — what `--help` routing and the tests iterate. */
export const CLOUD_GROUP_NAMES = CLOUD_GROUPS.map(g => g.action);

function printCloudHelp(): void {
    printGroupHelp({
        command: "cloud",
        title: "Manage your apps on Corabase Cloud",
        actions: CLOUD_GROUPS,
        notes: [
            "Most commands act on the linked project (.rebase/cloud.json) unless --project is given.",
            "With CORABASE_TOKEN set (a token from `corabase cloud tokens create`), commands use it instead of your login.",
            "Every group answers `--help` with its own page: actions, arguments and flags.",
            "Docs: https://corabase.dev/docs"
        ]
    });
}
