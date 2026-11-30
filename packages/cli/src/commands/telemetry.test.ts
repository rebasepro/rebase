import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";

/**
 * `corabase telemetry`.
 *
 * The command exists to make the subsystem checkable, so the assertions are
 * about what it *shows*: that `show` refuses to invent a payload when nothing
 * is being sent, that it prints the real one when something is, and that a
 * repository trying to opt in on its members' behalf is told it did not.
 */

let home: string;
let previousHome: string | undefined;
let out: string[];

beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), "rebase-tel-cmd-"));
    previousHome = process.env.HOME;
    process.env.HOME = home;
    vi.spyOn(os, "homedir").mockReturnValue(home);
    vi.resetModules();
    delete process.env.DO_NOT_TRACK;
    delete process.env.CORABASE_TELEMETRY_DISABLED;
    delete process.env.CI;
    out = [];
    vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
        out.push(args.map(String).join(" "));
    });
});

afterEach(() => {
    vi.restoreAllMocks();
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    fs.rmSync(home, { recursive: true,
force: true });
    process.exitCode = undefined;
});

/** argv as the dispatcher passes it: ["node", "corabase", "telemetry", <sub>]. */
async function run(sub?: string) {
    const { telemetryCommand } = await import("./telemetry");
    await telemetryCommand(["node", "corabase", "telemetry", ...(sub ? [sub] : [])]);
    return out.join("\n");
}

describe("corabase telemetry", () => {

    it("defaults to status", async () => {
        expect(await run()).toMatch(/Status:/);
    });

    it("reports having asked nobody, before anyone is asked", async () => {
        expect(await run("status")).toMatch(/not configured/);
    });

    it("shows a specimen payload before anyone has said yes", async () => {
        // The consent prompt is short and points here, so this is what someone
        // deciding actually reads. Refusing until sharing is on would have made
        // the only way to find out what is sent be to start sending it.
        const text = await run("show");
        expect(text).toMatch(/what WOULD be sent/i);
        expect(text).toMatch(/"machineId"/);
        // and it must not read as though anything is being sent already
        expect(text).toMatch(/Nothing is being sent/i);
        expect(text).toMatch(/only if you say yes|generated only if you say yes/i);
    });

    it("prints the real payload once sharing is on", async () => {
        const { setConsent } = await import("../telemetry");
        setConsent(true);
        const text = await run("show");

        const json = JSON.parse(text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1));
        expect(json.schema).toBe(1);
        expect(json.machineId).toMatch(/^[0-9a-f-]{36}$/);
        expect(text).toMatch(/Both ids are random/);
    });

    it("enables and disables, and says which", async () => {
        const { readConfig } = await import("../telemetry");

        await run("enable");
        expect(readConfig().enabled).toBe(true);
        expect(out.join("\n")).toMatch(/enabled/i);

        out = [];
        await run("disable");
        expect(readConfig().enabled).toBe(false);
        expect(out.join("\n")).toMatch(/disabled/i);
    });

    it("names the unknown subcommand and fails", async () => {
        // It used to print the status/help page and set exit 1 — which made a
        // typo indistinguishable from `corabase telemetry --help` apart from an
        // exit code nobody reads at a prompt.
        const exit = vi.spyOn(process, "exit").mockImplementation(code => {
            throw new Error(`process.exit(${code})`);
        });
        const errors: string[] = [];
        vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
            errors.push(args.map(String).join(" "));
        });

        await expect(run("frobnicate")).rejects.toThrow("process.exit(1)");
        expect(errors.join("\n")).toMatch(/Unknown telemetry command "frobnicate"/);
        expect(errors.join("\n")).toMatch(/corabase telemetry --help/);
        expect(exit).toHaveBeenCalledWith(1);
    });

    it("suggests the subcommand that was meant", async () => {
        vi.spyOn(process, "exit").mockImplementation(code => {
            throw new Error(`process.exit(${code})`);
        });
        const errors: string[] = [];
        vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
            errors.push(args.map(String).join(" "));
        });

        await expect(run("stat")).rejects.toThrow("process.exit(1)");
        expect(errors.join("\n")).toMatch(/did you mean `status`/);
    });

    it("tells a project it cannot opt its members in", async () => {
        const { setConsent } = await import("../telemetry");
        setConsent(true);

        const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rebase-proj-"));
        fs.writeFileSync(path.join(dir, "corabase.json"), '{"corabase":"^1","apps":{},"telemetry":true}', "utf-8");
        const previousCwd = process.cwd();
        try {
            process.chdir(dir);
            const text = await run("status");
            expect(text).toMatch(/which is ignored/);
            expect(text).toMatch(/cannot consent on behalf/);
        } finally {
            process.chdir(previousCwd);
            fs.rmSync(dir, { recursive: true,
force: true });
        }
    });

    it("names the endpoint it would send to", async () => {
        process.env.CORABASE_TELEMETRY_ENDPOINT = "https://collector.example.com";
        expect(await run("status")).toMatch(/collector\.example\.com/);
        delete process.env.CORABASE_TELEMETRY_ENDPOINT;
    });
});
