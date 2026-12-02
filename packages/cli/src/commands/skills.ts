import chalk from "chalk";
import { createHash } from "crypto";
import fs from "fs";
import path from "path";
import inquirer from "inquirer";
import { createRequire } from "module";
import os from "os";
import { findProjectRoot } from "../utils/project";
import { type RootPointerResult, writeRootPointers } from "../utils/root-pointer";
import { parseCommandArgs, UsageError, wantsHelp } from "../utils/args";
import { unknownCommand } from "../utils/unknown-command";

const require = createRequire(import.meta.url);

/**
 * Supported agent environments and their target directories.
 *
 * Every agent `cora init` writes a pointer file for has an entry here. That
 * was not true: `cora init` writes `CLAUDE.md`, `AGENTS.md`, `.cursorrules`,
 * `.windsurfrules` and `.github/copilot-instructions.md`, and the installer
 * covered four of the five — so a Codex or Copilot user was told, by a file in
 * their own repository, to run an installer that had nothing to offer them.
 *
 * `flatLayout` marks the agents whose rules directory is loaded *whole*, into
 * every request. Writing 21 skills there put ~84,000 characters of always-on
 * context in front of every question a person asked Cursor — more than the task
 * itself, on every turn, most of it about parts of Corabase they were not
 * touching. Those agents get one short index rule instead, and the skill bodies
 * go in per-skill subdirectories the index names, which the agent reads when it
 * needs one. `indexFile` is the name of that rule.
 *
 * A subdirectory layout has no such problem: the rule file already sits beside
 * its own assets, so `references/x.md` resolves as written and nothing is
 * loaded until it is opened.
 *
 * `homeMarkers` are the directories under `~` that say the assistant is
 * installed on this machine. They answer a different question from
 * `detectDir`: a fresh scaffold has no `.claude/skills` of its own, so `cora init`
 * asks the machine which assistants the developer has and pre-selects those.
 *
 * `mcp` is where the assistant reads a *project-level* MCP server list, and in
 * which shape — see `agent-setup.ts`. `projectDir` is what `CORABASE_PROJECT_DIR`
 * is set to: `"."` where the server is spawned in the project, the editor's own
 * workspace variable where it may not be. `null` means there is no project
 * file to write: Windsurf reads only a user-level config, and one entry there
 * cannot name every project on the machine.
 */
export const AGENTS = {
    cursor: {
        label: "Cursor",
        detectDir: ".cursor",
        homeMarkers: [".cursor"],
        targetDir: ".cursor/rules",
        flatLayout: true,
        indexFile: "corabase.mdc",
        mcp: {
            file: ".cursor/mcp.json",
            format: "mcpServers",
            projectDir: "${workspaceFolder}"
        },
        /** The body is not a rule file here — `indexFile` is. */
        transformFile: (skillName: string, content: string) => ({
            fileName: path.join(skillName, "SKILL.md"),
            content
        })
    },
    claude: {
        label: "Claude Code",
        // Not `.claude`: every scaffold ships `.claude/settings.json` and the
        // `cora verify` hook, so the directory says nothing about who uses
        // Claude Code. `.claude/skills` is there only once someone installed
        // Claude skills into the project.
        detectDir: ".claude/skills",
        homeMarkers: [".claude"],
        targetDir: ".claude/skills",
        flatLayout: false,
        // The scaffold already ships this file; writing it is then a no-op.
        mcp: {
            file: ".mcp.json",
            format: "mcpServers",
            projectDir: "."
        },
        /** Claude Code uses the standard SKILL.md format in subdirectories. */
        transformFile: (skillName: string, content: string) => ({
            fileName: path.join(skillName, "SKILL.md"),
            content
        })
    },
    windsurf: {
        label: "Windsurf",
        detectDir: ".windsurf",
        homeMarkers: [".codeium/windsurf", ".windsurf"],
        targetDir: ".windsurf/rules",
        flatLayout: true,
        indexFile: "corabase.md",
        mcp: null,
        /** The body is not a rule file here — `indexFile` is. */
        transformFile: (skillName: string, content: string) => ({
            fileName: path.join(skillName, "SKILL.md"),
            content
        })
    },
    gemini: {
        label: "Gemini CLI / Antigravity",
        detectDir: ".agents",
        homeMarkers: [".gemini"],
        targetDir: ".agents/skills",
        flatLayout: false,
        mcp: {
            file: ".gemini/settings.json",
            format: "mcpServers",
            projectDir: "."
        },
        /** Gemini uses the standard SKILL.md format in subdirectories. */
        transformFile: (skillName: string, content: string) => ({
            fileName: path.join(skillName, "SKILL.md"),
            content
        })
    },
    codex: {
        label: "Codex CLI",
        detectDir: ".codex",
        homeMarkers: [".codex"],
        // Codex reads repository skills from `.agents/skills` — every directory
        // from the working directory up to the repository root — and nothing
        // under `.codex/`. This entry used to write `.codex/skills`, so `--agent
        // codex` reported 21 skills installed into a directory Codex never
        // opens. It shares the directory with Gemini; the installer writes it
        // once.
        targetDir: ".agents/skills",
        flatLayout: false,
        // Project-scoped, and read only once the developer trusts the project.
        mcp: {
            file: ".codex/config.toml",
            format: "codexToml",
            projectDir: "."
        },
        /** Codex uses the standard SKILL.md format in subdirectories. */
        transformFile: (skillName: string, content: string) => ({
            fileName: path.join(skillName, "SKILL.md"),
            content
        })
    },
    kiro: {
        label: "Kiro",
        detectDir: ".kiro",
        homeMarkers: [".kiro"],
        targetDir: ".kiro/steering",
        flatLayout: true,
        indexFile: "corabase.md",
        mcp: {
            file: ".kiro/settings/mcp.json",
            format: "mcpServers",
            projectDir: "."
        },
        /** The body is not a rule file here — `indexFile` is. */
        transformFile: (skillName: string, content: string) => ({
            fileName: path.join(skillName, "SKILL.md"),
            content
        })
    },
    copilot: {
        label: "GitHub Copilot",
        // Deliberately undetectable. `.github/` is the one directory in this
        // table that is not evidence of an assistant: `cora init` writes
        // `.github/copilot-instructions.md` into every scaffold, and half the
        // repositories on the internet have a `.github/` for workflows and
        // issue templates. Listing it made bare `cora skills install` resolve
        // to `[copilot]` in every project — so a Claude Code user who ran the
        // command `cora init` printed got a success message and nothing in
        // `.claude/skills`. Copilot is `--agent copilot`.
        detectDir: null,
        // Same reasoning on the machine: Copilot lives inside VS Code or a
        // JetBrains IDE, and neither's directory says the extension is there.
        homeMarkers: [],
        targetDir: ".github/instructions",
        flatLayout: true,
        indexFile: "corabase.instructions.md",
        mcp: {
            file: ".vscode/mcp.json",
            format: "vscode",
            projectDir: "${workspaceFolder}"
        },
        /** The body is not a rule file here — `indexFile` is. */
        transformFile: (skillName: string, content: string) => ({
            fileName: path.join(skillName, "SKILL.md"),
            content
        })
    }
} as const;

export type AgentKey = keyof typeof AGENTS;

/** Narrows a string to an agent name, by the table's own keys. */
export function isAgentKey(value: string): value is AgentKey {
    return Object.hasOwn(AGENTS, value);
}

/** Every agent, in table order. */
export const AGENT_KEYS: AgentKey[] = Object.keys(AGENTS).filter(isAgentKey);

/**
 * Resolve the path to the skills directory from @corabase/agent-skills.
 * Works in both workspace (symlink) and published (real files) layouts.
 */
function getSkillsSourceDir(): string {
    const pkgJsonPath = require.resolve("@corabase/agent-skills/package.json");
    const pkgRoot = path.dirname(pkgJsonPath);
    const skillsDir = path.join(pkgRoot, "skills");

    if (!fs.existsSync(skillsDir)) {
        throw new Error(
            `Skills directory not found at ${skillsDir}. ` +
            "Make sure @corabase/agent-skills is installed."
        );
    }

    return skillsDir;
}

export interface LoadedSkill {
    name: string;
    /** Absolute path of the skill's source directory. */
    dir: string;
    content: string;
    /** Every file the skill ships besides SKILL.md, relative to `dir`. */
    assets: string[];
}

/**
 * Everything a skill ships alongside its SKILL.md — the `references/` tree the
 * Agent Skills format uses for progressive disclosure.
 *
 * These used to be dropped on install, because the installer read exactly
 * `<skill>/SKILL.md` and nothing else. That left `corabase-design-language`
 * telling the agent three separate times to read `references/view-patterns.md`
 * — 379 lines of view skeletons — in a project where the file had never
 * landed, and the instruction it carries is "extend an existing pattern; do not
 * invent a layout".
 */
function loadSkillAssets(skillDir: string): string[] {
    const found: string[] = [];

    const walk = (dir: string, prefix: string) => {
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
            // Dotfiles are bookkeeping — `.gitkeep` is what holds the empty
            // `references/` directories in git — and install nothing.
            if (entry.name.startsWith(".")) continue;
            const rel = prefix ? path.join(prefix, entry.name) : entry.name;
            if (entry.isDirectory()) walk(path.join(dir, entry.name), rel);
            else if (rel !== "SKILL.md") found.push(rel);
        }
    };

    walk(skillDir, "");
    return found.sort();
}

/** Read all skill directories and return their names, content and assets. */
export function loadSkills(skillsDir: string): LoadedSkill[] {
    const entries = fs.readdirSync(skillsDir, { withFileTypes: true });
    const skills: LoadedSkill[] = [];

    for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        const skillDir = path.join(skillsDir, entry.name);
        const skillMdPath = path.join(skillDir, "SKILL.md");
        if (!fs.existsSync(skillMdPath)) continue;
        skills.push({
            name: entry.name,
            dir: skillDir,
            content: fs.readFileSync(skillMdPath, "utf-8"),
            assets: loadSkillAssets(skillDir)
        });
    }

    return skills;
}

/**
 * The skills this CLI ships, from its own `@corabase/agent-skills`.
 *
 * Throws rather than exiting, so `cora init` can report a missing bundle as a
 * warning and still finish the scaffold.
 */
export function loadBundledSkills(): LoadedSkill[] {
    const skillsDir = getSkillsSourceDir();
    const skills = loadSkills(skillsDir);
    if (skills.length === 0) throw new Error(`No skills found in ${skillsDir}`);
    return skills;
}

/**
 * The one always-on rule a flat-layout agent gets, in place of every skill.
 *
 * Cursor and Windsurf load their whole rules directory into each request. With
 * a rule file per skill that was ~84,000 characters of Corabase reference in
 * front of every question, whether or not the question was about Corabase — and
 * an instruction an assistant skims is an instruction it does not follow.
 *
 * So the always-on part is this: a table of what exists and where to read it.
 * `alwaysApply: true` because knowing the skills are there costs a few hundred
 * characters and is the whole point; the bodies stay on disk until the agent
 * opens one.
 */
export function renderSkillIndex(skills: LoadedSkill[], agentKey: AgentKey): string {
    const agent = AGENTS[agentKey];
    const bodyPath = (name: string) => agent.transformFile(name, "").fileName.split(path.sep).join("/");
    const rows = skills
        .map((skill) => `| \`${skill.name}\` | ${describe(skill)} | \`${bodyPath(skill.name)}\` |`)
        .join("\n");

    return [
        "---",
        "description: Corabase — the skills index. Read the file named for the task before writing Corabase code.",
        "alwaysApply: true",
        "---",
        "",
        "# Corabase skills",
        "",
        `This project uses [Corabase](https://corabase.dev). ${skills.length} reference skills are`,
        "installed beside this file. **Read the one that covers the task before writing",
        "code** — they are the difference between a table the server accepts and one it",
        "refuses.",
        "",
        "| Skill | Covers | Read |",
        "|---|---|---|",
        rows,
        "",
        "Start with `corabase-basics` if you are not sure: it opens with the recipes for",
        "adding a table, a function and an RLS rule, and names the commands.",
        ""
    ].join("\n");
}

/**
 * The body of a YAML block scalar, given the offset of its `description:` line.
 *
 * Everything indented more than the key belongs to the value; the first line
 * that is not blank and not indented ends it.
 */
function blockScalarBody(frontMatter: string, keyOffset: number): string {
    const lines = frontMatter.slice(keyOffset).split("\n").slice(1);
    const body: string[] = [];
    for (const line of lines) {
        if (line.trim() === "") { body.push(""); continue; }
        if (!/^[ \t]/.test(line)) break;
        body.push(line.trim());
    }
    return body.join(" ");
}

/**
 * A skill's one-line summary, from its own front matter.
 *
 * Read rather than written here so a new skill needs no edit in this file, and
 * truncated because the index is only worth having while it stays short.
 */
function describe(skill: LoadedSkill): string {
    const frontMatter = skill.content.split("---")[1] ?? "";
    const described = /^description:[ \t]*(.*)$/m.exec(frontMatter);
    // `description: |` (or `>`) is a YAML block scalar: the value is the
    // indented lines that follow, and capturing the line itself captured the
    // `|`. That rendered an empty "Covers" cell for `corabase-design-language`,
    // the one skill whose description says agents MUST read it.
    const raw = /^[|>][-+]?$/.test((described?.[1] ?? "").trim())
        ? blockScalarBody(frontMatter, described?.index ?? 0)
        : (described?.[1] ?? "");
    const text = raw.trim().replace(/\s+/g, " ").replace(/\|/g, "\\|");
    const firstSentence = /^.*?\.(?:\s|$)/.exec(text)?.[0]?.trim() ?? text;
    const fallback = skill.name.replace(/^corabase-/, "").replace(/-/g, " ");
    if (!firstSentence) return fallback;
    if (firstSentence.length <= 140) return firstSentence;
    // Cut at a word boundary. A description sliced mid-word ("using the collect")
    // reads as a corrupted file rather than as a summary.
    const cut = firstSentence.slice(0, 140);
    return `${cut.slice(0, cut.lastIndexOf(" ")).replace(/[,;:]$/, "")}…`;
}

/**
 * Detect which agent environments already exist in the project.
 *
 * A `detectDir` has to be evidence *the user* created, not something a scaffold
 * ships. An agent whose only marker fails that test declares `detectDir: null`
 * and is reachable by `--agent` alone; guessing wrong here is worse than not
 * guessing, because the wrong guess installs 21 files and reports success.
 */
export function detectAgents(projectDir: string): AgentKey[] {
    return AGENT_KEYS.filter((key) => {
        const { detectDir } = AGENTS[key];
        return detectDir !== null && fs.existsSync(path.join(projectDir, detectDir));
    });
}

/**
 * The assistants this project already has Corabase skills installed for: one
 * per target directory that holds an install manifest ({@link SKILLS_MANIFEST}).
 *
 * Stricter than {@link detectAgents} on purpose. That answers "which
 * assistants does this project use?" for someone who just ran `cora skills
 * install`; this answers "whose skills would an upgrade leave behind?" for a
 * command that refreshes them unasked, so only a directory an install wrote
 * counts. A `.cursor/` holding the developer's own settings is not a reason to
 * write 21 rule files into it.
 *
 * Gemini and Codex share `.agents/skills`, so the directory is named by its
 * first agent only: the files are the same whichever key wrote them.
 */
export function agentsWithInstalledSkills(projectDir: string): AgentKey[] {
    const seen = new Set<string>();
    return AGENT_KEYS.filter((key) => {
        const { targetDir } = AGENTS[key];
        if (seen.has(targetDir)) return false;
        seen.add(targetDir);
        return fs.existsSync(path.join(projectDir, targetDir, SKILLS_MANIFEST)) || fs.existsSync(path.join(projectDir, targetDir, LEGACY_SKILLS_MANIFEST));
    });
}

/** What `detectInstalledAgents` found for one assistant. */
export interface InstalledAgent {
    key: AgentKey;
    label: string;
    /** The home directory checked, as `~/…` — the one found, else the first. */
    marker: string | null;
    found: boolean;
}

/**
 * Which assistants are installed on this machine, from their home directories.
 *
 * The question `cora init` needs answered, and one `detectAgents` cannot: a
 * project that does not exist yet has no `.claude/` in it. What the machine has
 * is only a default — the developer confirms it — so a false positive costs an
 * unticked box, not 21 files nobody asked for.
 */
export function detectInstalledAgents(home: string = os.homedir()): InstalledAgent[] {
    return AGENT_KEYS.map((key) => {
        const agent = AGENTS[key];
        const markers: readonly string[] = agent.homeMarkers;
        const hit = markers.find((m) => fs.existsSync(path.join(home, m)));
        const shown = hit ?? markers[0];
        return {
            key,
            label: agent.label,
            marker: shown === undefined ? null : `~/${shown}`,
            found: hit !== undefined
        };
    });
}

/** Install skills for a specific agent into the project directory. */
/**
 * The file in each target directory that records what the installer wrote:
 * relative path → sha256 of the bytes written. A dotfile, so no agent loads it
 * as a rule.
 */
export const SKILLS_MANIFEST = ".corabase-skills.json";

/** The manifest's name before the rename to Corabase: read when the new one is absent, removed once the new one is written. */
export const LEGACY_SKILLS_MANIFEST = ".rebase-skills.json";

/**
 * Skills the bundle once shipped under these names and no longer does. An
 * install with a manifest removes them by its record; this list reaches the
 * installs made before manifests existed, which recorded nothing.
 * `rebase-collections` became `rebase-tables` when the schema moved to
 * `defineTable` (0.31), and every `rebase-*` skill became `corabase-*` with the
 * rename to Corabase, so a project does not end up with both sets.
 */
export const RETIRED_SKILLS: readonly string[] = [
    "rebase-collections",
    "rebase-admin",
    "rebase-api",
    "rebase-auth",
    "rebase-backend-postgres",
    "rebase-basics",
    "rebase-cloud",
    "rebase-cron-jobs",
    "rebase-custom-functions",
    "rebase-custom-views",
    "rebase-customize-admin",
    "rebase-dashboards",
    "rebase-deployment",
    "rebase-design-language",
    "rebase-email",
    "rebase-entity-history",
    "rebase-local-env-setup",
    "rebase-realtime",
    "rebase-sdk",
    "rebase-security",
    "rebase-storage",
    "rebase-studio",
    "rebase-tables",
    "rebase-ui-components",
    "rebase-webhooks"
];

interface SkillsManifest {
    version: 1;
    files: Record<string, string>;
}

function sha256(bytes: Buffer | string): string {
    return createHash("sha256").update(bytes).digest("hex");
}

/**
 * Whether a manifest path names a file inside the target directory.
 *
 * The manifest is committed with the project, so whoever wrote the repository
 * wrote it too, and the retired-file sweep below deletes what it lists — with
 * `--force`, whatever it holds. A path that climbs out (`../../.bashrc`) or is
 * absolute was never written by an install, and is not this command's to touch.
 */
function insideTarget(targetBase: string, relPath: string): boolean {
    const relative = path.relative(targetBase, path.resolve(targetBase, relPath));
    return relative !== "" && !relative.startsWith("..") && !path.isAbsolute(relative);
}

/** An index rule's name from before the rename to Corabase: `corabase.mdc` → `rebase.mdc`. */
function legacyIndexFileOf(indexFile: string): string {
    return indexFile.replace(/^corabase\./, "rebase.");
}

function readManifest(targetBase: string): SkillsManifest | null {
    try {
        const current = path.join(targetBase, SKILLS_MANIFEST);
        const file = fs.existsSync(current) ? current : path.join(targetBase, LEGACY_SKILLS_MANIFEST);
        const parsed: unknown = JSON.parse(fs.readFileSync(file, "utf-8"));
        if (parsed && typeof parsed === "object" && "files" in parsed) {
            const files = (parsed as { files: unknown }).files;
            if (files && typeof files === "object") {
                const entries = Object.entries(files)
                    .filter((e): e is [string, string] => typeof e[1] === "string" && insideTarget(targetBase, e[0]));
                return { version: 1, files: Object.fromEntries(entries) };
            }
        }
    } catch {
        // No manifest, or one that is not ours: the first install, or one made
        // before manifests existed.
    }
    return null;
}

/** What one agent's install did. */
export interface AgentInstallResult {
    skills: number;
    assets: number;
    /** Files left as they are because they were edited since the last install (relative to the target dir). */
    kept: string[];
    /** Files of skills the bundle no longer ships, removed because nobody edited them. */
    removed: string[];
}

export function installForAgent(
    agentKey: AgentKey,
    skills: LoadedSkill[],
    projectDir: string,
    options: { force?: boolean } = {}
): AgentInstallResult {
    const agent = AGENTS[agentKey];
    const targetBase = path.join(projectDir, agent.targetDir);

    // Ensure the target directory exists
    fs.mkdirSync(targetBase, { recursive: true });

    // A re-run used to overwrite every file unconditionally and never remove
    // one: a note a team appended to an installed skill and committed — as
    // the command tells them to — vanished on the next `skills install`, and a
    // skill a release retired stayed installed beside its replacement. The
    // manifest records what was written, so an edit is told apart from an
    // older bundle's copy. A file with no record (an install from before
    // manifests) is overwritten, as before.
    const previous = readManifest(targetBase);
    const recorded: Record<string, string> = {};
    const kept: string[] = [];

    const place = (relPath: string, bytes: Buffer | string) => {
        const target = path.join(targetBase, relPath);
        const wanted = sha256(bytes);
        const last = previous?.files[relPath];
        if (fs.existsSync(target)) {
            const current = sha256(fs.readFileSync(target));
            if (current === wanted) {
                recorded[relPath] = wanted;
                return;
            }
            if (last !== undefined && current !== last && !options.force) {
                // Edited since it was installed: left alone, and still recorded
                // as what was installed, so the next run says so again.
                kept.push(relPath);
                recorded[relPath] = last;
                return;
            }
        }
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, bytes);
        recorded[relPath] = wanted;
    };

    let count = 0;
    let assetCount = 0;
    for (const skill of skills) {
        // Every layout now writes the body into a per-skill subdirectory, so a
        // link the skill spells `references/x.md` resolves as written and no
        // rewriting is needed. What differs is whether that file is also the
        // agent's *rule* file (subdirectory layouts) or something the index
        // points at (flat ones).
        const { fileName, content } = agent.transformFile(skill.name, skill.content);
        place(fileName, content);
        count++;

        // A skill's assets always land in a directory named after the skill,
        // whatever the rule file's layout, so two skills' `references/` trees
        // cannot collide in a flat target directory.
        for (const asset of skill.assets) {
            place(path.join(skill.name, asset), fs.readFileSync(path.join(skill.dir, asset)));
            assetCount++;
        }
    }

    if (agent.flatLayout && agent.indexFile) {
        place(agent.indexFile, renderSkillIndex(skills, agentKey));
    }

    // Retired files: removed when they are exactly what was installed, kept
    // (and reported) when someone edited them.
    const removed: string[] = [];
    for (const [relPath, last] of Object.entries(previous?.files ?? {})) {
        if (relPath in recorded) continue;
        const target = path.join(targetBase, relPath);
        if (!fs.existsSync(target)) continue;
        if (sha256(fs.readFileSync(target)) !== last && !options.force) {
            kept.push(relPath);
            continue;
        }
        fs.rmSync(target);
        removed.push(relPath);
        // Empty directories the removal leaves behind, up to the target dir.
        for (let dir = path.dirname(target); dir.startsWith(targetBase + path.sep); dir = path.dirname(dir)) {
            if (fs.readdirSync(dir).length > 0) break;
            fs.rmdirSync(dir);
        }
    }

    // Retired skills an install from before manifests left behind: nothing
    // records them, so the sweep above cannot see them. A body is removed only
    // when its front matter still names the retired skill — the file Corabase
    // wrote, not a directory of the same name someone made — and, as for any
    // unrecorded file, an earlier install would have overwritten it anyway.
    const shipped = new Set(skills.map((skill) => skill.name));
    for (const retired of RETIRED_SKILLS) {
        if (shipped.has(retired)) continue;
        const relPath = agent.transformFile(retired, "").fileName;
        if (relPath in (previous?.files ?? {})) continue;
        const target = path.join(targetBase, relPath);
        if (!fs.existsSync(target)) continue;
        const named = /^name:[ \t]*["']?([\w-]+)["']?[ \t]*$/m.exec(fs.readFileSync(target, "utf-8").split("---")[1] ?? "");
        if (named?.[1] !== retired) continue;
        fs.rmSync(target);
        removed.push(relPath);
        for (let dir = path.dirname(target); dir.startsWith(targetBase + path.sep); dir = path.dirname(dir)) {
            if (fs.readdirSync(dir).length > 0) break;
            fs.rmdirSync(dir);
        }
    }

    // The index rule under its name from before the rename (`rebase.mdc`,
    // `rebase.md`, `rebase.instructions.md`) when no manifest recorded it: an
    // install from before manifests wrote it. Removed only when its front
    // matter is the index's own, so a rule someone wrote under that name stays.
    if (agent.flatLayout && agent.indexFile) {
        const legacyIndex = legacyIndexFileOf(agent.indexFile);
        const target = path.join(targetBase, legacyIndex);
        if (!(legacyIndex in recorded) && !(legacyIndex in (previous?.files ?? {})) && fs.existsSync(target)
            && /^description:.*the skills index\./m.test(fs.readFileSync(target, "utf-8").split("---")[1] ?? "")) {
            fs.rmSync(target);
            removed.push(legacyIndex);
        }
    }

    fs.writeFileSync(
        path.join(targetBase, SKILLS_MANIFEST),
        JSON.stringify({ version: 1, files: recorded } satisfies SkillsManifest, null, 2) + "\n",
        "utf-8"
    );
    fs.rmSync(path.join(targetBase, LEGACY_SKILLS_MANIFEST), { force: true });

    return { skills: count, assets: assetCount, kept, removed };
}

/** What `installSkills` did for one agent. */
export interface SkillsInstallResult extends AgentInstallResult {
    agent: AgentKey;
    /** An earlier agent in the same run that already wrote this directory. */
    sharedWith?: AgentKey;
}

/**
 * Install for several agents, writing each target directory once.
 *
 * Gemini and Codex both read `.agents/skills`; installing twice would write the
 * same 21 files twice and report two installs of one directory.
 */
export function installSkills(
    agents: readonly AgentKey[],
    skills: LoadedSkill[],
    projectDir: string,
    options: { force?: boolean } = {}
): SkillsInstallResult[] {
    const written = new Map<string, SkillsInstallResult>();
    return agents.map((agent) => {
        const earlier = written.get(AGENTS[agent].targetDir);
        if (earlier) return { ...earlier, agent, sharedWith: earlier.agent };
        const result = { agent, ...installForAgent(agent, skills, projectDir, options) };
        written.set(AGENTS[agent].targetDir, result);
        return result;
    });
}

/** Everything the switch below dispatches, for the did-you-mean. */
export const SKILLS_SUBCOMMANDS = ["install"] as const;

export async function skillsCommand(subcommand: string | undefined, rawArgs: string[]) {
    // `--help` cannot reach `skillsInstall`. `cli.ts` only rewrites the
    // subcommand to `"--help"` when none was named, so `cora skills install
    // --help` used to run the install: it detected the agents and overwrote
    // `.claude/skills/*/SKILL.md`, `.cursor/rules/*.mdc` and the rest. A flag
    // that prints text must not write files.
    if (wantsHelp(rawArgs)) {
        printSkillsHelp();
        return;
    }

    switch (subcommand) {
        case "install":
            await skillsInstall(rawArgs);
            break;
        case "--help":
        case undefined:
            // `cora skills --hooks`: the Claude Code guardrail on its own,
            // for a project scaffolded before `cora init` shipped it.
            if (subcommand === undefined && rawArgs.includes("--hooks")) {
                await skillsHooks(rawArgs);
                break;
            }
            printSkillsHelp();
            break;
        default:
            unknownCommand(subcommand, SKILLS_SUBCOMMANDS, "skills");
    }
}

/** `cora skills --hooks [--force]`: install the guardrail hook and nothing else. */
async function skillsHooks(rawArgs: string[]): Promise<void> {
    const { flags } = parseCommandArgs({
        spec: { "--hooks": Boolean, "--force": Boolean },
        rawArgs,
        commandWords: 1,
        command: "skills",
        maxPositionals: 0
    });
    const projectDir = findProjectRoot() ?? process.cwd();
    console.log("");
    await installHooksAndReport(projectDir, flags["--force"] === true);
    console.log("");
}

/**
 * Install the Claude Code guardrail (`installAgentHooks`) and say what it did,
 * one line per file.
 */
async function installHooksAndReport(projectDir: string, force: boolean): Promise<void> {
    const { installAgentHooks, AGENT_HOOK_SCRIPT } = await import("./agent-setup");
    const shown = (file: string) => path.relative(process.cwd(), path.join(projectDir, file)) || file;
    for (const { file, status } of installAgentHooks(projectDir, { force })) {
        if (status === "added" || status === "replaced") {
            console.log(`  ${chalk.green("✓")} ${status === "added" ? "Wrote" : "Replaced"} ${chalk.gray(shown(file))}`);
        } else if (status === "present") {
            console.log(`  ${chalk.green("✓")} ${chalk.gray(shown(file))} already in place`);
        } else if (status === "kept") {
            console.log(chalk.yellow(`  ! ${shown(file)} was edited, so it was kept — pass --force to replace it with the shipped hook.`));
        } else {
            console.log(chalk.yellow(`  ! ${shown(file)} is not plain JSON, so it was left alone — register ${AGENT_HOOK_SCRIPT} as a PostToolUse hook (matcher "Edit|MultiEdit|Write") by hand.`));
        }
    }
    console.log(chalk.gray("  Claude Code now runs `cora verify --quiet` after each edit under backend/schema/ or frontend/src/cms/."));
}

/**
 * Agents named explicitly on the command line, e.g. `--agent claude --agent cursor`
 * (also accepts a comma-separated list, and `all`). Returns null when none were
 * given.
 */
export function parseAgentFlags(rawArgs: string[]): AgentKey[] | null {
    return parseSkillsInstallLine(rawArgs).agents;
}

/** `cora skills install`'s whole line: the agents it names, `--mcp`, `--hooks` and `--force`. */
export function parseSkillsInstallLine(rawArgs: string[]): { agents: AgentKey[] | null; mcp: boolean; hooks: boolean; force: boolean } {
    // Strict, and before anything is written. This used to scan `rawArgs` for
    // `--agent` and ignore every other token, so `cora skills install
    // --frobnicate --agent claude` exited 0 after writing 21 files — the CLI's
    // other families reject an unknown flag, and an installer is the last place
    // to guess what the person meant.
    const { flags } = parseCommandArgs({
        spec: { "--agent": [String], "-a": "--agent", "--mcp": Boolean, "--hooks": Boolean, "--force": Boolean },
        rawArgs,
        commandWords: 2,
        command: "skills install",
        maxPositionals: 0
    });

    return {
        agents: resolveAgentNames(flags["--agent"] ?? []),
        mcp: flags["--mcp"] === true,
        hooks: flags["--hooks"] === true,
        force: flags["--force"] === true
    };
}

/**
 * The agents a list of `--agent` values names, or null when it names none.
 *
 * Shared by `cora skills install` and `cora init`, so both accept the same
 * spellings. Throws a UsageError on a name that is not an agent.
 */
export function resolveAgentNames(values: readonly string[]): AgentKey[] | null {
    const requested = values
        .flatMap(value => value.split(",").map(v => v.trim()))
        .filter(Boolean);
    if (requested.length === 0) return null;

    // `all` exists for the non-interactive case. Detection cannot help there: a
    // scaffolded project ships `.cursorrules`, `CLAUDE.md`, `.windsurfrules`,
    // `AGENTS.md` and `.github/copilot-instructions.md` all at once, so every
    // pointer file is present and none of them says which assistant the
    // developer actually uses. Guessing from them would install several agents'
    // skills unasked; refusing leaves a scripted setup with no way through.
    // Naming `all` is the developer saying it out loud.
    if (requested.includes("all")) return [...AGENT_KEYS];

    const unknown = requested.filter(a => !isAgentKey(a));
    if (unknown.length > 0) {
        throw new UsageError(`Unknown agent(s): ${unknown.join(", ")}. Available: ${AGENT_KEYS.join(", ")}, all`);
    }
    // Deduplicated, in the order given: `--agent claude,claude` is one install.
    return [...new Set(requested.filter(isAgentKey))];
}

async function skillsInstall(rawArgs: string[] = []) {
    // Parse the line before anything else touches the disk: a bad flag must
    // cost nothing, and everything below this writes or resolves paths.
    const { agents: namedAgents, mcp: withMcp, hooks: withHooks, force } = parseSkillsInstallLine(rawArgs);

    // The project root, not the cwd. Agent skills belong beside the repository's
    // other agent configuration — `.claude/`, `.cursor/` — which is both what
    // `detectAgents` looks for and where an assistant reads them from. Resolving
    // against wherever the command happened to be typed put them in
    // `backend/.claude/skills` when run from `backend/`, detected no agent
    // there, and left the skills somewhere nothing would look. Outside a project
    // the cwd is still the honest answer: this command is useful in a repository
    // that is not a Corabase one.
    const projectDir = findProjectRoot() ?? process.cwd();

    // 1. Load skills from @corabase/agent-skills
    let skills: LoadedSkill[];
    try {
        skills = loadBundledSkills();
    } catch (err) {
        console.error(`${chalk.red.bold("ERROR")} ${err instanceof Error ? err.message : String(err)}`);
        process.exit(1);
    }

    // 2. Explicit --agent wins; otherwise detect existing agent environments
    let agents = namedAgents ?? detectAgents(projectDir);

    // 3. If none detected, ask the user
    if (agents.length === 0) {
        // A scaffolded project ships `.cursorrules`, `CLAUDE.md`, `AGENTS.md`
        // and `.github/copilot-instructions.md`, but none of the *directories*
        // detectAgents looks for, so a fresh project always lands here — which
        // is correct: those files say what `cora init` writes, not what the
        // developer uses. On a non-TTY that used to abort with a raw
        // ExitPromptError.
        if (!process.stdin.isTTY) {
            console.error(chalk.red("Cannot prompt: this is a non-interactive terminal (no TTY)."));
            console.error(chalk.yellow(`  Name the agents explicitly, e.g. cora skills install --agent ${Object.keys(AGENTS)[0]}`));
            console.error(chalk.yellow("  Or install for every supported agent:  cora skills install --agent all"));
            console.error(chalk.gray(`  Available: ${Object.keys(AGENTS).join(", ")}`));
            process.exit(1);
        }

        // The project says nothing, but the machine may: pre-tick the agents
        // whose home directory exists, as `cora init` does.
        const installed = detectInstalledAgents();
        const choices = installed.map(({ key, label, found }) => ({
            name: label,
            value: key,
            checked: found
        }));

        const { selectedAgents } = await inquirer.prompt([{
            type: "checkbox",
            name: "selectedAgents",
            message: "No AI agent configuration in this project. Which agents do you use?",
            choices,
            validate: (input: readonly unknown[]) => {
                if (input.length === 0) return "Please select at least one agent.";
                return true;
            }
        }]);

        agents = AGENT_KEYS.filter(key => selectedAgents.includes(key));
    }

    // 4. Install skills for each agent
    console.log("");
    console.log(chalk.gray(`  Found ${chalk.white(skills.length)} Corabase skills`));
    console.log("");

    let anyKept = false;
    for (const result of installSkills(agents, skills, projectDir, { force })) {
        const agent = AGENTS[result.agent];
        // Relative to where the command was typed, now that the destination is
        // the project root rather than the cwd — otherwise `.claude/skills`
        // names a directory that is not the one it wrote to.
        const shown = path.relative(process.cwd(), path.join(projectDir, agent.targetDir)) || agent.targetDir;
        if (result.sharedWith) {
            console.log(`  ${chalk.green("✓")} ${chalk.bold(agent.label)} — reads the same ${chalk.gray(shown)} as ${AGENTS[result.sharedWith].label}`);
            continue;
        }
        const withAssets = result.assets > 0 ? ` (+ ${result.assets} reference file${result.assets === 1 ? "" : "s"})` : "";
        console.log(`  ${chalk.green("✓")} ${chalk.bold(agent.label)} — ${result.skills} skills installed${withAssets} to ${chalk.gray(shown)}`);
        for (const file of result.removed) {
            console.log(chalk.gray(`    − removed ${path.join(shown, file)} (no longer in the bundle)`));
        }
        for (const file of result.kept) {
            anyKept = true;
            console.log(chalk.yellow(`    ! kept ${path.join(shown, file)}: edited since it was installed`));
        }
    }
    if (anyKept) {
        console.log(chalk.yellow("  Edited files were left as they are. To replace them with the bundle's copy:"));
        console.log(`    ${chalk.cyan("cora skills install --force")}`);
    }

    // The MCP server, as `cora init --agent` registers it. Imported here
    // rather than at the top: agent-setup imports this module.
    const {
        MCP_SERVER_NAME, ensureMcpDependency, mcpDependencyNote, mcpServerRegistered, writeMcpConfig, cliPackageRoot
    } = await import("./agent-setup");
    const { detectPackageManager } = await import("../utils/package-manager");
    const shownFile = (file: string) => path.relative(process.cwd(), path.join(projectDir, file)) || file;
    if (withMcp) {
        console.log("");
        const pm = detectPackageManager(projectDir);
        let registered = false;
        for (const agentKey of agents) {
            const agent = AGENTS[agentKey];
            const result = writeMcpConfig(agentKey, projectDir, pm);
            if (result && result.status !== "unreadable") registered = true;
            if (!result) {
                console.log(chalk.gray(`  · ${agent.label} has no project-level MCP config — add @corabase/mcp in its MCP settings.`));
            } else if (result.status === "added") {
                console.log(`  ${chalk.green("✓")} ${chalk.bold(agent.label)} — MCP server in ${chalk.gray(shownFile(result.file))}`);
            } else if (result.status === "present") {
                console.log(`  ${chalk.green("✓")} ${chalk.bold(agent.label)} — MCP server already in ${chalk.gray(shownFile(result.file))}`);
            } else {
                console.log(chalk.yellow(`  ! ${agent.label}: ${shownFile(result.file)} is not plain JSON, so it was left alone — add the "${MCP_SERVER_NAME}" server by hand.`));
            }
        }
        // The configs run the project's own copy of the server.
        const note = registered ? mcpDependencyNote(ensureMcpDependency(projectDir), pm) : undefined;
        if (note) console.log(chalk.yellow(`  ${note}`));
    }

    if (withHooks) {
        console.log("");
        await installHooksAndReport(projectDir, force);
    }

    // A project below its repository's root: an assistant started at that root
    // loads none of the project's own files, so the rules go there too.
    // Only for a Corabase project: this command also runs in repositories that are not one.
    if (findProjectRoot(projectDir) === projectDir) {
        reportRootPointers(writeRootPointers(projectDir, path.join(cliPackageRoot(), "templates", "template")));
    }

    console.log("");
    console.log(chalk.gray("  Skills are project-local. Commit them to share with your team."));
    // The skills ship inside the CLI's own pinned `@corabase/agent-skills`,
    // so a re-run reinstalls that version; newer ones come with a newer CLI,
    // and `cora upgrade` refreshes them once it has installed one.
    console.log(chalk.gray("  Re-run this command to restore them. `cora upgrade` moves the project to a newer release and refreshes them."));
    if (!withMcp) {
        // Only the agents whose config does not have the server yet: on a
        // project `init --agent` set up, a refresh says nothing about it.
        const missing = agents.filter(agentKey => mcpServerRegistered(agentKey, projectDir) === false);
        if (missing.length > 0) {
            console.log(chalk.gray("  To register the Corabase MCP server for them too, as `cora init --agent` does:"));
            console.log(`    ${chalk.cyan(`cora skills install --agent ${missing.join(",")} --mcp`)}`);
        }
    }
    console.log("");
}

function printSkillsHelp() {
    console.log(`
${chalk.bold("cora skills")} — Manage AI agent skills

${chalk.green.bold("Usage")}
  cora skills ${chalk.blue("<subcommand>")}

${chalk.green.bold("Subcommands")}
  ${chalk.blue.bold("install")}    Install Corabase agent skills for your AI coding assistant
               Supports: ${Object.values(AGENTS).map(a => a.label).join(", ")}

${chalk.green.bold("Options")}
  ${chalk.blue("--force")}       Replace installed skill files you edited, and remove edited files of
                skills the bundle no longer ships. Without it, edits are kept.
  ${chalk.blue("--mcp")}         Also register the Corabase MCP server in each agent's project config
                (.mcp.json, .cursor/mcp.json, …), as ${chalk.cyan("cora init --agent")} does.
                Servers already in the file are kept.
  ${chalk.blue("--hooks")}       Also install the Claude Code guardrail: a PostToolUse hook in
                .claude/settings.json that runs ${chalk.cyan("cora verify --quiet")} after each edit
                under backend/schema/ or frontend/src/cms/ and hands any problem back.
                ${chalk.cyan("cora skills --hooks")} installs the hook alone.
  ${chalk.blue("--agent, -a")}   Agent(s) to install for, skipping detection and the prompt.
                Repeat the flag or pass a comma-separated list, or ${chalk.bold("all")}.
                Required without a TTY: detection looks for an agent's own
                directory (${Object.values(AGENTS).filter(a => a.detectDir).map(a => a.detectDir).join(", ")}),
                and a fresh scaffold has none. GitHub Copilot is never detected
                — ${chalk.gray(".github/")} is not evidence anyone uses it — so name it.
                Available: ${Object.keys(AGENTS).join(", ")}, all

${chalk.green.bold("Examples")}
  ${chalk.cyan("cora skills install")}
  ${chalk.cyan("cora skills install --agent claude")}
  ${chalk.cyan("cora skills install --agent claude,cursor")}
  ${chalk.cyan("cora skills install --agent cursor --mcp")}   ${chalk.gray("# skills + the MCP server")}
  ${chalk.cyan("cora skills install --agent all")}   ${chalk.gray("# scripted / CI")}
  ${chalk.cyan("cora skills --hooks")}   ${chalk.gray("# the Claude Code guardrail hook only")}
`);
}

/** One line per repository-root agent file the project's rules were written into, or left alone. */
export function reportRootPointers(result: RootPointerResult): void {
    const shown = (file: string) => path.relative(process.cwd(), file) || file;
    for (const file of result.changed) {
        console.log(`  ${chalk.green("✓")} Corabase rules in ${chalk.gray(shown(file))}, outside the project, for an assistant started at the repository root ${chalk.gray("(CORABASE_ROOT_RULES=0 skips this)")}`);
    }
    for (const { file, reason } of result.untouched) {
        console.warn(`  ${chalk.yellow("!")} Left ${chalk.gray(shown(file))} as it is: ${reason}. Fix or remove them and run ${chalk.cyan("cora skills install")} again.`);
    }
    if (result.refused !== null) {
        console.log(chalk.gray(`  No Corabase rules at the repository root: ${result.refused}.`));
    }
}
