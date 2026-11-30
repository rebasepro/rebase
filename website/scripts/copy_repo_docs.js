/**
 * Mirror repository-root documents into the docs site.
 *
 * These files are authored at the repo root because that is where they are
 * referenced from — `CONTRIBUTING.md` links `docs/compatibility.md`,
 * `contracts/derived-names.txt` cites "contract 6" in it, and several audits
 * cite it by line number. Copying rather than moving keeps those references
 * working while still publishing the content, and `pnpm run check:generated`
 * diffs the copies so the two cannot drift.
 *
 * Adding a document here means adding its destination to `check:generated` in
 * the root `package.json`, or the mirror is generated but never gated.
 *
 * A document with `englishOnlyLocales` is mirrored into the other five locales
 * too, behind a note saying the translation is pending. That exists because the
 * sidebar entry is the same in every language: without the file, five of six
 * readers follow a link to a 404. They were first written by hand, which meant
 * that from the next entry onwards a German reader was served a changelog
 * missing it — the copies had no generator and nothing compared them. Generated
 * and gated here instead, so "translated later" cannot quietly become "frozen in
 * September".
 */
import fs from "fs";
import path from "path";
import { fileURLToPath, pathToFileURL } from "url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/**
 * The pending-translation banner, per locale.
 *
 * Wording is each locale's own rather than a machine translation of one string:
 * these are the exact notes the hand-written mirrors carried, kept so this
 * change alters no rendered page.
 */
const ENGLISH_ONLY_NOTE = {
    de: {
        heading: "Diese Seite ist nur auf Englisch verfügbar",
        body: "Die Übersetzung steht noch aus. Der Inhalt unten ist auf Englisch."
    },
    es: {
        heading: "Esta página solo está disponible en inglés",
        body: "La traducción está pendiente. El contenido siguiente está en inglés."
    },
    fr: {
        heading: "Cette page n'est disponible qu'en anglais",
        body: "La traduction est à venir. Le contenu ci-dessous est en anglais."
    },
    it: {
        heading: "Questa pagina è disponibile solo in inglese",
        body: "La traduzione è in arrivo. Il contenuto qui sotto è in inglese."
    },
    pt: {
        heading: "Esta página está disponível apenas em inglês",
        body: "A tradução está pendente. O conteúdo abaixo está em inglês."
    }
};

/**
 * Every page this script writes, keyed by the repository file it is made
 * from. Exported so a tool that edits the docs (the release's badge drop,
 * `tooling/scripts/docs-verify/check-unreleased-badges.mjs`) edits the source
 * too: an edit to a copy alone is undone by the next run of this script.
 * Paths are relative to this file's directory.
 */
export const DOCUMENTS = [
    {
        source: "../../CHANGELOG.md",
        dest: "../src/content/docs/docs/CHANGELOG.md",
        // Starlight renders the frontmatter title as the page heading. The
        // changelog keeps its own `# Changelog` for historical reasons; a new
        // mirror should drop the H1 rather than render two.
        stripH1: false,
        // Starlight resolves the locale from the directory, so all six pages
        // share this slug and still build to distinct URLs.
        englishOnlyLocales: "../src/content/docs/{locale}/docs/CHANGELOG.md",
        frontmatter: `---
slug: docs/changelog
title: Changelog
description: Every released change to Corabase — new features, fixes, and the breaking changes each version asks you to migrate.
---
`
    },
    {
        source: "../../docs/compatibility.md",
        dest: "../src/content/docs/docs/compatibility.md",
        stripH1: true,
        frontmatter: `---
slug: docs/compatibility
title: Compatibility
description: What Corabase promises across versions and what it does not — the six versioned contracts, how each one fails, and what may still change in a minor.
---

`
    },
    {
        // Authored at the repo root because that is where a developer with a
        // broken checkout looks first — beside the code, with no site to build.
        source: "../../docs/troubleshooting.md",
        dest: "../src/content/docs/docs/troubleshooting.md",
        stripH1: true,
        frontmatter: `---
slug: docs/troubleshooting
title: Troubleshooting
description: The failures that stop a Corabase backend from starting or serving — an unreachable database, wrong credentials, a missing extension, an RLS refusal, schema drift, a busy port, a function that will not load — and what each one looks like.
---

`
    }
];

function mirrorAll() {
    let failed = false;

    for (const doc of DOCUMENTS) {
        const sourceFile = path.resolve(__dirname, doc.source);
        const destFile = path.resolve(__dirname, doc.dest);

        if (!fs.existsSync(sourceFile)) {
            console.error(`Source file not found: ${sourceFile}`);
            failed = true;
            continue;
        }

        let content = fs.readFileSync(sourceFile, "utf-8");
        if (doc.stripH1 && content.startsWith("# ")) {
            content = content.slice(content.indexOf("\n") + 1).replace(/^\n+/, "");
        }

        fs.writeFileSync(destFile, doc.frontmatter + content, "utf-8");
        console.log(`✓ Mirrored ${path.basename(sourceFile)} → ${path.relative(process.cwd(), destFile)}`);

        if (!doc.englishOnlyLocales) continue;

        for (const [locale, note] of Object.entries(ENGLISH_ONLY_NOTE)) {
            const localeFile = path.resolve(__dirname, doc.englishOnlyLocales.replace("{locale}", locale));
            const banner = `\n:::note[${note.heading}]\n${note.body}\n:::\n`;
            // The slug has to carry the locale. Starlight keys content entries by
            // slug, not by path, so six files declaring `docs/changelog` are six
            // entries with one id: the last one loaded overwrites the rest, and the
            // build says so in a warning nobody reads. The hand-written mirrors did
            // exactly that, which is why /docs/changelog — the English page — served
            // a Portuguese "this page is English only" banner. The routes were all
            // present, so nothing 404'd and nothing looked wrong from outside.
            const frontmatter = doc.frontmatter.replace(/^slug: (.+)$/m, `slug: ${locale}/$1`);

            if (frontmatter === doc.frontmatter) {
                console.error(`No slug to localise in the frontmatter for ${doc.dest}`);
                failed = true;
                continue;
            }

            fs.mkdirSync(path.dirname(localeFile), { recursive: true });
            fs.writeFileSync(localeFile, frontmatter + banner + content, "utf-8");
            console.log(`✓ Mirrored ${path.basename(sourceFile)} → ${path.relative(process.cwd(), localeFile)}`);
        }
    }

    if (failed) process.exit(1);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) mirrorAll();
