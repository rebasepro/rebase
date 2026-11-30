/**
 * `@corabase/rls-check` — a read-only Row-Level Security audit for any
 * PostgreSQL database.
 *
 *   npx @corabase/rls-check   # reads DATABASE_URL, POSTGRES_URL, then ./.env
 *
 * Two entry points:
 *
 *   - {@link runCli}, which `bin/rls-check.js` calls and which returns an exit
 *     code instead of throwing or exiting;
 *   - {@link scan}, for programmatic use — connect, introspect, run the checks,
 *     hand back a {@link ScanResult}. Everything else here is the vocabulary
 *     needed to consume that result.
 *
 * The package depends on `pg` and nothing else, deliberately: it gets pointed
 * at production databases by people who have never heard of us, and the install
 * has to be something they can read in full before they run it.
 */

export { runCli, scan, scanWithSnapshot, selectCheckIds, EXIT_OK, EXIT_FINDINGS, EXIT_ERROR } from "./cli";
export type { ScanOptions, CliIo, CliOptions, OutputFormat } from "./cli";

export { introspect, introspectWith } from "./introspect";
export type { ConnectOptions, IntrospectDiagnostics, IntrospectResult, SnapshotQuery } from "./introspect";

export { CHECKS, runChecks } from "./checks";

export { findPolicyRecursion } from "./policy-recursion";
export type { PolicyRecursion, PolicyRecursionOptions, RecursionPolicy, RecursionStep, RoleContext } from "./policy-recursion";

export {
    renderReport,
    renderJson,
    renderCheckCatalog,
    severityRank,
    maxSeverity,
    exceedsThreshold,
    formatTarget
} from "./report";
export type { RenderOptions } from "./report";

export { renderAgentReport, findingKey, AGENT_FORMAT_VERSION } from "./report-agent";
export type { AgentFinding, AgentReport, AgentRenderOptions } from "./report-agent";

export { remediationFor } from "./remediation";
export type { Remediation, RemediationApply, Placeholder, AlternativeFix, CorabaseEquivalent, RebaseEquivalent } from "./remediation";

export { renderHtml, escapeHtml } from "./report-html";
export type { HtmlRenderOptions } from "./report-html";

export { redactConnectionString, redactSecrets, parseConnectionString, formatEndpoint } from "./redact";
export type { ConnectionTarget } from "./redact";

export { SEVERITIES } from "./types";
export type {
    Check,
    DbColumn,
    DbForeignKey,
    DbGrant,
    DbPolicy,
    DbRelation,
    DbRole,
    DbRoutine,
    DbSnapshot,
    DbView,
    Finding,
    FindingTarget,
    PolicyCommand,
    PgRelationKind,
    ScanResult,
    Severity
} from "./types";
