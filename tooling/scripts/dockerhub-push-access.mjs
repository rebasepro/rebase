#!/usr/bin/env node
/**
 * Can these Docker Hub credentials push to these repositories?
 *
 *     DOCKERHUB_USERNAME=… DOCKERHUB_TOKEN=… \
 *       node tooling/scripts/dockerhub-push-access.mjs corabase/server corabase/corabase
 *
 * The runtime image and the Helm chart move from the `rebasepro` Docker Hub
 * namespace to `corabase`, and that namespace is an organization somebody has
 * to create by hand before anything can be pushed to it. Until then a release
 * keeps pushing `rebasepro/*` and skips `corabase/*`, and this is how it tells
 * which state it is in: it never fails a release, it reports.
 *
 * It asks the question the push itself would ask. Docker Hub's token service
 * hands out a registry token scoped to `repository:<repo>:pull,push`, and grants
 * `push` only when these credentials may write there, which covers every way of
 * not being ready: no such organization, an organization somebody else owns,
 * a token without write access, a token that expired. A repository that does
 * not exist yet still grants `push` to a member allowed to create it, because
 * the first push creates it.
 *
 * Prints one line per repository, and writes `ready=true|false` (true only when
 * every repository grants push) and `reason=…` to `$GITHUB_OUTPUT` when that is
 * set. Exits 0 whatever the answer; 2 only for a usage error.
 */
import fs from "node:fs";
import { fileURLToPath } from "node:url";

/** The payload of a JWT, or null when `token` is not one. No signature check: we only read our own grant. */
export function jwtPayload(token) {
    const parts = typeof token === "string" ? token.split(".") : [];
    if (parts.length !== 3) return null;
    try {
        return JSON.parse(Buffer.from(parts[1].replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8"));
    } catch {
        return null;
    }
}

/** The actions a registry token grants on one repository. */
export function grantedActions(payload, repo) {
    if (!payload || !Array.isArray(payload.access)) return [];
    return payload.access
        .filter(a => a && a.type === "repository" && a.name === repo && Array.isArray(a.actions))
        .flatMap(a => a.actions);
}

/**
 * `{ push: boolean, why: string }` for one repository.
 *
 * `fetchImpl` is injectable so the decision can be tested without a network.
 */
export async function pushAccess(repo, { username, token, fetchImpl = fetch }) {
    if (!username || !token) return { push: false, why: "no Docker Hub credentials were given" };
    const scope = `repository:${repo}:pull,push`;
    let res;
    try {
        res = await fetchImpl(
            `https://auth.docker.io/token?service=registry.docker.io&scope=${encodeURIComponent(scope)}`,
            { headers: { Authorization: `Basic ${Buffer.from(`${username}:${token}`).toString("base64")}` } }
        );
    } catch (err) {
        return { push: false, why: `the token service did not answer (${err instanceof Error ? err.message : String(err)})` };
    }
    if (res.status === 401) return { push: false, why: "Docker Hub refused the credentials (401)" };
    if (!res.ok) return { push: false, why: `the token service answered ${res.status}` };
    let body;
    try {
        body = await res.json();
    } catch {
        return { push: false, why: "the token service answered with something that is not JSON" };
    }
    const actions = grantedActions(jwtPayload(body.token ?? body.access_token), repo);
    if (actions.includes("push")) return { push: true, why: "push granted" };
    return {
        push: false,
        why: actions.length > 0
            ? `only ${actions.join(", ")} granted: the organization does not exist, is not ours, or the token cannot write to it`
            : "nothing granted: the organization does not exist, is not ours, or the token cannot write to it"
    };
}

async function main() {
    const repos = process.argv.slice(2).filter(a => !a.startsWith("-"));
    if (repos.length === 0 || repos.some(r => !/^[a-z0-9][a-z0-9._-]*\/[a-z0-9][a-z0-9._-]*$/.test(r))) {
        console.error("usage: dockerhub-push-access.mjs <namespace/repo> [<namespace/repo> …]");
        process.exit(2);
    }
    const username = process.env.DOCKERHUB_USERNAME;
    const token = process.env.DOCKERHUB_TOKEN;

    const reasons = [];
    for (const repo of repos) {
        const { push, why } = await pushAccess(repo, { username, token });
        console.log(`${push ? "✓" : "✗"} ${repo}: ${why}`);
        if (!push) reasons.push(`${repo}: ${why}`);
    }
    const ready = reasons.length === 0;
    if (process.env.GITHUB_OUTPUT) {
        fs.appendFileSync(
            process.env.GITHUB_OUTPUT,
            `ready=${ready}\nreason=${ready ? "push granted" : reasons.join("; ").replace(/\n/g, " ")}\n`
        );
    }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === fs.realpathSync(process.argv[1])) {
    await main();
}
