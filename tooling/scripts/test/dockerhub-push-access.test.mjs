/**
 * A release asks Docker Hub whether its credentials can push `corabase/server`
 * and the chart before it publishes anything, and stops when they cannot.
 * These pin that decision, the half of it that never meets the network.
 */
import test from "node:test";
import assert from "node:assert/strict";

import { jwtPayload, grantedActions, pushAccess } from "../dockerhub-push-access.mjs";

const b64url = (value) => Buffer.from(JSON.stringify(value)).toString("base64url");
const jwt = (payload) => `${b64url({ alg: "RS256" })}.${b64url(payload)}.signature`;
const answer = (status, body) => async () => ({ status, ok: status >= 200 && status < 300, json: async () => body });
const creds = { username: "ci", token: "secret" };

test("push is granted only when the token's access claim says so", async () => {
    const granted = jwt({ access: [{ type: "repository", name: "corabase/server", actions: ["pull", "push"] }] });
    assert.deepEqual(await pushAccess("corabase/server", { ...creds, fetchImpl: answer(200, { token: granted }) }),
        { push: true, why: "push granted" });
});

test("a pull-only grant, an empty grant or another repository's grant is not ready", async () => {
    for (const access of [
        [{ type: "repository", name: "corabase/server", actions: ["pull"] }],
        [],
        [{ type: "repository", name: "rebasepro/server", actions: ["pull", "push"] }]
    ]) {
        const result = await pushAccess("corabase/server", { ...creds, fetchImpl: answer(200, { token: jwt({ access }) }) });
        assert.equal(result.push, false, JSON.stringify(access));
    }
});

test("missing or refused credentials and a failing token service are not ready, and do not throw", async () => {
    assert.equal((await pushAccess("corabase/server", { username: "", token: "" })).push, false);
    assert.match((await pushAccess("corabase/server", { ...creds, fetchImpl: answer(401, {}) })).why, /401/);
    assert.equal((await pushAccess("corabase/server", { ...creds, fetchImpl: answer(503, {}) })).push, false);
    const offline = async () => { throw new Error("getaddrinfo ENOTFOUND auth.docker.io"); };
    assert.match((await pushAccess("corabase/server", { ...creds, fetchImpl: offline })).why, /did not answer/);
});

test("the JWT reader tolerates what is not a JWT", () => {
    assert.equal(jwtPayload("not-a-jwt"), null);
    assert.equal(jwtPayload(undefined), null);
    assert.deepEqual(grantedActions(null, "corabase/server"), []);
});
