#!/usr/bin/env node
// REBASE_* (before the rename to Corabase, 2026-11-30) → CORABASE_*, when the
// new name is unset. Before the server module reads the environment.
for (const key of Object.keys(process.env)) {
    if (key.startsWith("REBASE_") && process.env["CORABASE_" + key.slice(7)] === undefined) {
        process.env["CORABASE_" + key.slice(7)] = process.env[key];
    }
}

await import("../dist/index.js");
