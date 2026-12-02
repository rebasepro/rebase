import { warnDeprecated } from "./deprecation";

/**
 * A file or directory Corabase keeps under a name, and the name an older
 * release wrote it under, which is still read.
 */
export interface RenamedFileName {
    /** The name every write uses. */
    readonly name: string;
    /** The name older releases wrote, which is still read. */
    readonly legacyName: string;
}

/**
 * The files and directories Corabase keeps in a project, beside `corabase.json`.
 *
 * - `stateDir`: the gitignored per-checkout directory (the dev server's
 *   `state.json`, the Cloud link `cloud.json`, the development database, the
 *   generated `sql/`).
 * - `resourceGraph`: the committed resource graph `cora resources --write`
 *   generates.
 * - `devUrl`, `devPort`, `devSecrets`: what a running `cora dev` leaves beside
 *   `.env`.
 * - `contextIgnore`: what `cora cloud deploy` leaves out of the source it
 *   uploads, beside `.gitignore`.
 */
export const PROJECT_FILES = {
    stateDir: { name: ".corabase", legacyName: ".rebase" },
    resourceGraph: { name: "corabase.resources.json", legacyName: "rebase.resources.json" },
    devUrl: { name: ".corabase-dev-url", legacyName: ".rebase-dev-url" },
    devPort: { name: ".corabase-dev-port", legacyName: ".rebase-dev-port" },
    devSecrets: { name: ".corabase-dev-secrets.json", legacyName: ".rebase-dev-secrets.json" },
    contextIgnore: { name: ".corabaseignore", legacyName: ".rebaseignore" }
} as const satisfies Record<string, RenamedFileName>;

/** A kind of project file, a key of {@link PROJECT_FILES}. */
export type ProjectFileKind = keyof typeof PROJECT_FILES;

/** The per-user directory in the home directory: credentials, sessions, the telemetry id. */
export const USER_CONFIG_DIR: RenamedFileName = { name: ".corabase", legacyName: ".rebase" };

/**
 * What a resolver needs from the file system. Node callers pass
 * `{ exists: fs.existsSync, join: path.join }`; this module imports nothing
 * Node-only, so the browser bundles that load `@corabase/common` stay clean.
 */
export interface PathProbe {
    exists(path: string): boolean;
    join(...segments: string[]): string;
}

/** Which of the two names a path was found under. */
export interface ChosenRenamedPath {
    /** The path to use: the current name's, else the legacy name's, else the current name's again (nothing exists yet). */
    readonly path: string;
    /** The current name's path, which every write uses. */
    readonly currentPath: string;
    /** The legacy name's path. */
    readonly legacyPath: string;
    /** `"current"`, `"legacy"`, or `"none"` when neither exists. */
    readonly found: "current" | "legacy" | "none";
    /** Both exist; the current one is used. */
    readonly both: boolean;
}

/**
 * The path `inner` has under `base/<name>`, choosing between the two names.
 *
 * The current name wins whenever it exists. Only when it does not and the
 * legacy name does is the legacy path chosen, so a checkout an older CLI set
 * up keeps its state until `cora upgrade` renames it. With neither, the
 * current path is the answer, which is where a write creates it.
 *
 * Pure: nothing is printed. {@link resolveProjectPath} and
 * {@link resolveUserConfigPath} are the resolvers that say what they chose.
 */
export function chooseRenamedPath(base: string, names: RenamedFileName, inner: readonly string[], probe: PathProbe): ChosenRenamedPath {
    const currentPath = probe.join(base, names.name, ...inner);
    const legacyPath = probe.join(base, names.legacyName, ...inner);
    if (probe.exists(currentPath)) {
        return { path: currentPath, currentPath, legacyPath, found: "current", both: probe.exists(legacyPath) };
    }
    if (probe.exists(legacyPath)) {
        return { path: legacyPath, currentPath, legacyPath, found: "legacy", both: false };
    }
    return { path: currentPath, currentPath, legacyPath, found: "none", both: false };
}

function label(names: RenamedFileName, kind: ProjectFileKind | "userConfigDir"): { current: string; legacy: string } {
    if (kind === "userConfigDir") return { current: `~/${names.name}/`, legacy: `~/${names.legacyName}/` };
    if (kind === "stateDir") return { current: `${names.name}/`, legacy: `${names.legacyName}/` };
    return { current: names.name, legacy: names.legacyName };
}

function sayWhatWasChosen(chosen: ChosenRenamedPath, names: RenamedFileName, kind: ProjectFileKind | "userConfigDir"): void {
    const { current, legacy } = label(names, kind);
    const fix = kind === "userConfigDir"
        ? `Files written from now on go under ${current}.`
        : "Run `cora upgrade` to rename it.";
    if (chosen.found === "legacy") {
        warnDeprecated(`project-files.${kind}`, `${legacy} is the old name of ${current}; Corabase reads ${chosen.legacyPath} for now. ${fix}`);
    } else if (chosen.both) {
        warnDeprecated(`project-files.${kind}.both`, `both ${current} and ${legacy} exist; Corabase uses ${chosen.currentPath}. ` +
            (kind === "userConfigDir" ? `Delete ${legacy} once no older CLI needs it.` : "Run `cora upgrade` to merge them, or delete the old one."));
    }
}

/**
 * Where a project keeps a file of `kind`, under either name, saying once per
 * process when the legacy name was the one found (or when both exist).
 *
 * `inner` is a path inside it, for the directory kinds:
 * `resolveProjectPath(root, "stateDir", probe, "cloud.json")` is
 * `.corabase/cloud.json`, else an existing `.rebase/cloud.json`, else
 * `.corabase/cloud.json`. Each entry resolves on its own, so a checkout whose
 * `.corabase/` holds only what a new CLI wrote still finds the link and the
 * development database an older one left in `.rebase/`.
 *
 * A write goes to the current name: `probe.join(root, PROJECT_FILES[kind].name, ...inner)`.
 */
export function resolveProjectPath(root: string, kind: ProjectFileKind, probe: PathProbe, ...inner: string[]): string {
    const names = PROJECT_FILES[kind];
    const chosen = chooseRenamedPath(root, names, inner, probe);
    sayWhatWasChosen(chosen, names, kind);
    return chosen.path;
}

/**
 * Where the per-user directory keeps `inner` (`credentials.json`,
 * `sessions.json`, ...): `~/.corabase/<inner>`, else an existing
 * `~/.rebase/<inner>`, else `~/.corabase/<inner>`, saying once per process
 * when the legacy one was found.
 */
export function resolveUserConfigPath(home: string, probe: PathProbe, ...inner: string[]): string {
    const chosen = chooseRenamedPath(home, USER_CONFIG_DIR, inner, probe);
    sayWhatWasChosen(chosen, USER_CONFIG_DIR, "userConfigDir");
    return chosen.path;
}

/**
 * Both paths a project file of `kind` can have, the current name's first:
 * for a reader that must look at both, such as the dev server's `state.json`,
 * which a backend from an older release still writes under the legacy name.
 */
export function projectPathCandidates(root: string, kind: ProjectFileKind, probe: Pick<PathProbe, "join">, ...inner: string[]): [current: string, legacy: string] {
    const names = PROJECT_FILES[kind];
    return [probe.join(root, names.name, ...inner), probe.join(root, names.legacyName, ...inner)];
}
