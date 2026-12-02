#!/usr/bin/env node
/**
 * Can these Docker Hub credentials push to these repositories?
 *
 *     DOCKERHUB_USERNAME=… DOCKERHUB_TOKEN=… \
 *       node tooling/scripts/dockerhub-push-access.mjs --require corabase/server corabase/corabase
 *
 * A release pushes the runtime image to `corabase/server` and the Helm chart to
 * `corabase/corabase` on Docker Hub, and does so after npm publish and the tag,
 * which cannot be taken back. So it asks first, the way the push itself would
 * ask: Docker Hub's token service hands out a registry token scoped to
 * `repository:<repo>:pull,push`, and grants `push` only when these credentials
 * may write there. That covers every way of not being ready: a token for some
 * other account, a namespace nobody created, a token without write access, a
 * token that expired. A repository that does not exist yet still grants `push`
 * to the account that owns the namespace, because the first push creates it.
 *
 * Prints one line per repository, and writes `ready=true|false` (true only when
 * every repository grants push) and `reason=…` to `$GITHUB_OUTPUT` when that is
 * set. With `--require` it exits 1 unless every repository grants push;
 * without it, 0 whatever the answer. 2 is a usage error.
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
    if (!ready && process.argv.includes("--require")) {
        console.error(
            "\nThese Docker Hub credentials cannot push every repository above, so this release would\n" +
            "publish to npm and push its tag, then fail at the image or chart push. Stopping first.\n" +
            "DOCKERHUB_USERNAME must be the account that owns the namespace (corabase) and\n" +
            "DOCKERHUB_TOKEN one of its personal access tokens with Read & Write access:\n" +
            "  gh secret set DOCKERHUB_USERNAME -R corabase/corabase\n" +
            "  gh secret set DOCKERHUB_TOKEN    -R corabase/corabase"
        );
        process.exit(1);
    }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === fs.realpathSync(process.argv[1])) {
    await main();
}
