/**
 * `blockedOn` / `nextAction` — the difference between "working on it" and
 * "waiting for you".
 *
 * `corabase cloud status` reported `status: "provisioning"` for a project with no
 * database, and a caller has no way to read that as anything but async work in
 * progress. The correct response to work in progress is to wait; the correct
 * response to this state is a command nothing named. That is not a slow path,
 * it is a non-terminating one — no timeout is long enough, because the value
 * never changes. It cost 43 minutes of polling on a real first deploy, and an
 * unattended agent would still be polling.
 *
 * So the property under test is narrow and total: `blockedOn` is null EXACTLY
 * when polling is the right thing to do, and names a command otherwise.
 */
import { describe, expect, it } from "vitest";
import { readAuthConfig, resolveBlockedState } from "./resources";

describe("resolveBlockedState", () => {
    it("names the missing database, and the command that attaches it", () => {
        const state = resolveBlockedState({ projectStatus: "provisioning",
database: undefined });
        expect(state.blockedOn).toBe("no_database");
        expect(state.nextAction).toBe("corabase cloud db create --type managed");
    });

    it("still says so when the project reads `provisioning`", () => {
        // The whole point: the project status is the misleading half, so it
        // must not be able to suppress the verdict.
        const state = resolveBlockedState({
            projectStatus: "provisioning",
            database: undefined,
            lastDeploy: { status: "deploying" }
        });
        expect(state.blockedOn).toBe("no_database");
    });

    it("does not call a serving project undeployable, or offer to replace its database", () => {
        // The regression this exists for. A project deployed the documented way
        // provisions its managed Postgres in the deploy pipeline, and for a long
        // time nothing wrote a `databases` row for it. This function then
        // reported `no_database` for projects that were serving traffic — and
        // named `db create`, which against a live database is the one command
        // that can repoint the app at an empty one.
        //
        // A successful deploy is proof: it cannot succeed without a database.
        const state = resolveBlockedState({
            projectStatus: "active",
            database: undefined,
            lastDeploy: { status: "success" }
        });
        expect(state.blockedOn).toBeNull();
        expect(state.nextAction).toBeNull();
    });

    it("is null while a deploy is actually in flight", () => {
        const state = resolveBlockedState({
            projectStatus: "provisioning",
            database: { connectionStatus: "untested" },
            lastDeploy: { status: "deploying" }
        });
        expect(state.blockedOn).toBeNull();
        expect(state.nextAction).toBeNull();
    });

    it("asks for the first deploy once a database is attached", () => {
        const state = resolveBlockedState({
            projectStatus: "provisioning",
            database: { connectionStatus: "untested" },
            lastDeploy: undefined
        });
        expect(state).toEqual({ blockedOn: "never_deployed",
nextAction: "corabase cloud deploy" });
    });

    it("points at the log after a failed deploy", () => {
        const state = resolveBlockedState({
            projectStatus: "active",
            database: { connectionStatus: "connected" },
            lastDeploy: { status: "failed" }
        });
        expect(state).toEqual({ blockedOn: "last_deploy_failed",
nextAction: "corabase cloud logs" });
    });

    it("reports a database that has been attached and cannot be reached", () => {
        const state = resolveBlockedState({
            projectStatus: "active",
            database: { connectionStatus: "failed" },
            lastDeploy: { status: "success" }
        });
        expect(state).toEqual({ blockedOn: "database_unreachable",
nextAction: "corabase cloud db test" });
    });

    it("is null for a healthy, deployed project", () => {
        const state = resolveBlockedState({
            projectStatus: "active",
            database: { connectionStatus: "connected" },
            lastDeploy: { status: "success" }
        });
        expect(state).toEqual({ blockedOn: null,
nextAction: null });
    });

    it("does not call an untested database a blocker", () => {
        // `connectionStatus` is written "untested" at creation and only ever
        // changed by `db test`, so treating it as a fault would report every
        // healthy project as blocked on a manual step it does not need.
        const state = resolveBlockedState({
            projectStatus: "active",
            database: { connectionStatus: "untested" },
            lastDeploy: { status: "success" }
        });
        expect(state.blockedOn).toBeNull();
    });

    it("always pairs a blocker with a command", () => {
        // The contract a caller branches on: a named blocker is actionable, and
        // a null one means wait. Neither half may be half-populated.
        const cases = [
            { database: undefined },
            { database: { connectionStatus: "untested" } },
            { database: { connectionStatus: "connected" },
lastDeploy: { status: "failed" } },
            { database: { connectionStatus: "failed" },
lastDeploy: { status: "success" } },
            { database: { connectionStatus: "connected" },
lastDeploy: { status: "success" } },
            { database: { connectionStatus: "connected" },
lastDeploy: { status: "deploying" } }
        ];
        for (const input of cases) {
            const state = resolveBlockedState(input);
            expect(state.blockedOn === null).toBe(state.nextAction === null);
        }
    });
});

/**
 * Which log holds the reason.
 *
 * `corabase cloud logs` is the BUILD log. A deploy that timed out waiting for
 * readiness had a build that succeeded — the image was pushed and the pod was
 * started — so that log is clean, and pointing at it describes a deploy that
 * failed for no reason at all. The reason is in the container's own log, behind
 * `--runtime`, which nothing named. On one real project four consecutive boot
 * failures were diagnosed this way, at five minutes and one wrong log each.
 */
describe("which log a failed deploy sends you to", () => {
    const failedWith = (logs: string | null) => resolveBlockedState({
        database: { connectionStatus: "connected" },
        lastDeploy: { status: "failed", logs }
    });

    it("sends a boot failure to the runtime log", () => {
        const state = failedWith(
            "rebase-backend did not become ready within 300s (1/1 updated, 0 available, " +
            "1 old pod(s) still up). Rolled back to the previous version, which is serving again."
        );
        expect(state.blockedOn).toBe("last_deploy_failed");
        expect(state.nextAction).toBe("corabase cloud logs --runtime");
    });

    it("sends a build failure to the build log", () => {
        const state = failedWith("Step 6/12 : RUN pnpm build\nerror TS2345: ...\nThe command failed.");
        expect(state.nextAction).toBe("corabase cloud logs");
    });

    it("sends a deploy with no log at all to the build log", () => {
        // The safe default: the build log is the one that exists for every
        // failure, including the ones that never reached a container.
        expect(failedWith(null).nextAction).toBe("corabase cloud logs");
        expect(resolveBlockedState({
            database: { connectionStatus: "connected" },
            lastDeploy: { status: "failed" }
        }).nextAction).toBe("corabase cloud logs");
    });

    it("names missing email when the live app has magic-link sign-in on and cannot send it", () => {
        const state = resolveBlockedState({
            projectStatus: "active",
            database: { connectionStatus: "connected" },
            lastDeploy: { status: "success" },
            authConfig: { unavailable: { magicLink: "EMAIL_NOT_CONFIGURED" } }
        });
        expect(state.blockedOn).toBe("email_not_configured");
        expect(state.nextAction).toContain("SMTP_HOST");
        expect(resolveBlockedState({
            projectStatus: "active",
            database: { connectionStatus: "connected" },
            lastDeploy: { status: "success" },
            authConfig: {}
        }).blockedOn).toBeNull();
    });
});

describe("readAuthConfig", () => {
    it("reads `unavailable`, and answers undefined for an app that does not answer", async () => {
        const answering = (async () => new Response(JSON.stringify({ magicLink: false, unavailable: { magicLink: "EMAIL_NOT_CONFIGURED" } }), { status: 200 })) as typeof fetch;
        expect(await readAuthConfig("shop.rebase.app", answering)).toEqual({ unavailable: { magicLink: "EMAIL_NOT_CONFIGURED" } });
        const fine = (async () => new Response(JSON.stringify({ magicLink: true }), { status: 200 })) as typeof fetch;
        expect(await readAuthConfig("https://shop.example.com", fine)).toEqual({});
        const down = (async () => { throw new Error("ECONNREFUSED"); }) as typeof fetch;
        expect(await readAuthConfig("shop.rebase.app", down)).toBeUndefined();
        const notRebase = (async () => new Response("<html>", { status: 404 })) as typeof fetch;
        expect(await readAuthConfig("shop.rebase.app", notRebase)).toBeUndefined();
    });
});
