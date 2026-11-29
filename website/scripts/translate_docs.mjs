import { promises as fs, readFileSync } from 'fs';
import path from 'path';
import crypto from 'crypto';
import { fileURLToPath } from 'url';
import { createRequire } from 'module';
import { GoogleGenerativeAI } from '@google/generative-ai';

/**
 * Read `website/.env` into the environment, without adding a dependency.
 *
 * The key used to have to be exported by hand on every run, which is a step
 * nobody remembers and the failure is a hard exit before anything is
 * translated. `.env` is already gitignored here and is where the site's other
 * secrets live, so it is the obvious home for this one too.
 *
 * A value already in the environment wins, so `GEMINI_API_KEY=… node …` still
 * overrides the file.
 */
function loadDotEnv() {
    const envPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '.env');
    let text;
    try {
        text = readFileSync(envPath, 'utf8');
    } catch {
        return; // No file is fine: the variable may be exported already.
    }
    for (const line of text.split('\n')) {
        const match = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
        if (!match) continue;                       // blank, or a `#` comment
        const [, key, rawValue] = match;
        if (process.env[key] !== undefined) continue;
        // Strip one layer of matching quotes, and anything after an unquoted `#`.
        let value = rawValue.trim();
        if (/^(".*"|'.*')$/s.test(value)) value = value.slice(1, -1);
        else value = value.split(' #')[0].trim();
        if (value) process.env[key] = value;
    }
}
loadDotEnv();

// `--dry-run` lists what is missing or stale and calls nothing, so the state of
// the translations can be inspected without a key and without spending a run.
const dryRun = process.argv.includes('--dry-run');
// `--only <path>` restricts the run to one English source, relative to
// src/content/docs (e.g. `docs/backend/branching.md`). Re-translating one page
// is the common case after an edit; re-translating 79 is not.
const onlyIndex = process.argv.indexOf('--only');
const only = onlyIndex === -1 ? null : process.argv[onlyIndex + 1];

// Initialize Gemini API. The key comes from the environment or from
// `website/.env` (see `loadDotEnv` above) — no need to export it by hand.
const apiKey = process.env.GEMINI_API_KEY;
if (!apiKey && !dryRun) {
    console.error('Error: GEMINI_API_KEY is missing.');
    console.error('Put it in website/.env (gitignored) as GEMINI_API_KEY=..., or export it.');
    console.error('Pass --dry-run to see what is missing or stale without translating.');
    process.exit(1);
}
const genAI = apiKey ? new GoogleGenerativeAI(apiKey) : null;
// Flash: fast, cheap, and translation is the task it is best at. Overridable
// with GEMINI_MODEL so a model bump does not need a code change — but the
// default is pinned rather than floating, so two runs a month apart produce
// prose from the same model instead of silently changing voice mid-tree.
const MODEL = process.env.GEMINI_MODEL || 'gemini-3.8-flash';
const model = genAI ? genAI.getGenerativeModel({ model: MODEL }) : null;

const TARGET_LANGUAGES = ['es', 'de', 'fr', 'it', 'pt'];
const CONTENT_DIR = path.resolve('./src/content/docs');

/**
 * Directories that are generated, and must not be translated.
 *
 * `docs/ui/**` is written by the AST generator from the `tooling/design-sync`
 * previews — it is regenerated wholesale, and nothing regenerates a
 * translation of it. Translating it once produces ~495 files (99 pages × 5
 * locales) that the generator does not own and will never update, so they
 * start drifting from the components they document on the next UI change.
 *
 * Starlight already falls back to English per-page, so an untranslated API
 * reference renders fine in every locale today. That fallback is the intended
 * behaviour here, not a gap.
 */
const EXCLUDED_DIRS = ['docs/ui'];

/**
 * Individual generated files, excluded for the same reason.
 *
 * `docs/CHANGELOG.md` is copied from the repo-root CHANGELOG by
 * `scripts/copy_repo_docs.js` on every `generate-all`, and `check:generated`
 * gates that it matches. The same script writes each locale's copy as the
 * English text behind a pending-translation note, so a translation made here
 * would be overwritten on the next run — and it is the one document where
 * being one release behind is worst.
 */
const EXCLUDED_FILES = ['docs/CHANGELOG.md'];

/**
 * The English source this translation was made from.
 *
 * Until now the script's only question was "does the target file exist", so a
 * translation was written once and never again: every later edit to the English
 * page stayed English-only, and five locales quietly described the software as
 * it had been on the day they were generated. Nothing reported it — a stale
 * translation is a *present* file, which is exactly what the check was looking
 * for.
 *
 * So each translated file records the hash of the source it was made from.
 * A mismatch is a re-translation; a match is a skip; no stamp at all means the
 * file predates this and its source is unknown, which is treated as stale
 * rather than as fresh. That backlog is real — it is every translation in the
 * tree — so it is reported before it is acted on: `--dry-run` lists it, and
 * `--only <path>` works through it a page at a time.
 */
export function sourceHash(content) {
    return crypto.createHash('sha256').update(content, 'utf8').digest('hex').slice(0, 16);
}

/** The `sourceHash:` a translated file records, or null if it has none. */
export function readSourceHash(text) {
    const frontmatter = text.match(/^---\n([\s\S]*?)\n---/);
    if (!frontmatter) return null;
    const line = frontmatter[1].match(/^sourceHash:\s*([0-9a-f]+)\s*$/m);
    return line ? line[1] : null;
}

/** Writes (or replaces) the `sourceHash` line in a file's frontmatter. */
/**
 * Re-point `../`-relative imports at the translated file's own depth.
 *
 * A locale page lives one directory deeper than its English source
 * (`docs/collections/x.mdx` -> `de/docs/collections/x.mdx`), so an import
 * copied across verbatim resolves one level short. It is invisible in every
 * check that reads the file as text — the frontmatter is valid, the prose is
 * fine — and surfaces only as UNRESOLVED_IMPORT from `astro build`, which
 * then leaves `dist/` empty and makes `check:site` report ~31 phantom
 * failures about pages "not in dist/" that have nothing wrong with them.
 *
 * Computed from the two paths rather than by adding a fixed `../`: the depth
 * difference is only constant while every source sits at the same level, and
 * the pages that broke were exactly the ones a directory deeper than the
 * `<locale>/docs/index.mdx` case that a hardcoded guess was right about.
 */
function repointRelativeImports(text, sourceFilePath, targetFilePath) {
    const SRC_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'src');
    const toDir = path.dirname(path.resolve(targetFilePath));
    // Anchored on `src/` rather than re-derived from the English file's own
    // depth, which makes it idempotent: running it twice, or over a file some
    // earlier pass already corrected, lands on the same answer. The
    // source-relative version does not — it reads whatever `../` depth the
    // text currently has as if it were still the English one, so a file that
    // was already fixed gets pushed one level further out on every pass.
    return text.replace(
        /(from\s*|import\s*\(\s*)(['"])(?:\.\.\/)+((?:components|utils|styles)\/[^'"]*)\2/g,
        (whole, lead, quote, rest) => {
            let rebuilt = path.relative(toDir, path.join(SRC_DIR, rest)).split(path.sep).join('/');
            if (!rebuilt.startsWith('.')) rebuilt = './' + rebuilt;
            return `${lead}${quote}${rebuilt}${quote}`;
        }
    );
}

function stampSourceHash(text, hash) {
    const stripped = text.replace(/^(---\n[\s\S]*?)^sourceHash:.*\n([\s\S]*?^---\n)/m, '$1$2');
    return stripped.replace(/^---\n/, `---\nsourceHash: ${hash}\n`);
}

// Helper to recursively get all markdown files
async function getMarkdownFiles(dir, fileList = []) {
    const entries = await fs.readdir(dir, { withFileTypes: true });

    for (const entry of entries) {
        const fullPath = path.join(dir, entry.name);
        
        if (entry.isDirectory()) {
            // Skip target language directories to avoid translating translations
            if (dir === CONTENT_DIR && TARGET_LANGUAGES.includes(entry.name)) {
                continue;
            }
            // Skip generated trees — see EXCLUDED_DIRS.
            const fromContentRoot = path.relative(CONTENT_DIR, fullPath);
            if (EXCLUDED_DIRS.some(excluded => fromContentRoot === excluded || fromContentRoot.startsWith(`${excluded}/`))) {
                console.log(`Skipping generated directory: ${fromContentRoot}`);
                continue;
            }
            await getMarkdownFiles(fullPath, fileList);
        } else if (entry.isFile() && (fullPath.endsWith('.md') || fullPath.endsWith('.mdx'))) {
            if (EXCLUDED_FILES.includes(path.relative(CONTENT_DIR, fullPath))) {
                console.log(`Skipping generated file: ${path.relative(CONTENT_DIR, fullPath)}`);
                continue;
            }
            fileList.push(fullPath);
        }
    }
    
    return fileList;
}

// Function to translate text using Gemini
async function translateWithGemini(content, targetLang) {
    const langNames = {
        'es': 'Spanish',
        'de': 'German',
        'fr': 'French',
        'it': 'Italian',
        'pt': 'Portuguese'
    };

    const targetLangName = langNames[targetLang];

    const prompt = `You are a professional technical translator. Translate the following Markdown/MDX documentation file into ${targetLangName}.

STRICT RULES:
1. Preserve ALL Markdown and MDX formatting, tags, and structure exactly as they are.
2. DO NOT translate any code blocks (content between \`\`\`).
3. DO NOT translate frontmatter keys (the YAML at the top between ---).
4. You MAY translate the VALUES of frontmatter fields like "title" and "description".
5. DO NOT translate URLs or file paths.
6. Return ONLY the raw translated file content, without the <file> tags. Do not add any conversational text before or after the markdown.

File content to translate, between the <file> tags:
<file>
${content}
</file>`;

    try {
        // Streamed, not one blocking call: Node's fetch gives up when no
        // response headers arrive within five minutes, and a long page
        // (backend/errors.md, 84 KB) takes longer than that to generate in
        // full. A stream sends its headers at once and its body as it is made.
        const result = await model.generateContentStream(prompt);
        let translatedText = (await result.response).text();
        
        // Clean up markdown block if Gemini wraps it
        if (translatedText.startsWith('\`\`\`markdown')) {
            translatedText = translatedText.replace(/^\`\`\`markdown\n?/, '').replace(/\n?\`\`\`$/, '');
        } else if (translatedText.startsWith('\`\`\`mdx')) {
            translatedText = translatedText.replace(/^\`\`\`mdx\n?/, '').replace(/\n?\`\`\`$/, '');
        } else if (translatedText.startsWith('\`\`\`')) {
            translatedText = translatedText.replace(/^\`\`\`\n?/, '').replace(/\n?\`\`\`$/, '');
        }

        // The model may still echo the <file> tags that wrap the file in the prompt.
        translatedText = translatedText.replace(/^\s*<file>\s*\n/, '').replace(/\n\s*<\/file>\s*$/, '');
        translatedText = stripStrayClosingRule(translatedText, content);

        translatedText = translatedText.trim() + '\n';

        // Post-process: fix slug to include locale prefix
        translatedText = translatedText.replace(
            /^(slug:\s*)(.+)$/m,
            (match, prefix, slug) => {
                const trimmedSlug = slug.trim();
                if (!trimmedSlug.startsWith(`${targetLang}/`)) {
                    return `${prefix}${targetLang}/${trimmedSlug}`;
                }
                return match;
            }
        );

        // Post-process: quote one-line values containing `: `, which YAML reads as a
        // second key. A title or label can carry one as easily as a description.
        // Only inside the frontmatter: a `title:` line in a code sample is the page's.
        translatedText = translatedText.replace(/^---\n[\s\S]*?\n---/, (block) => block.replace(
            /^((?:title|sidebar_label|description):\s*)([^"'\s].*)$/gm,
            (match, prefix, value) => {
                if (value.includes(': ')) {
                    const escaped = value.trim().replace(/"/g, '\\"');
                    return `${prefix}"${escaped}"`;
                }
                return match;
            }
        ));

        return translatedText;
    } catch (error) {
        console.error(`Gemini API Error translating to ${targetLang}:`, error.message);
        throw error;
    }
}

/**
 * A thematic break (`---`, `***`, `___`) standing alone on the last line.
 */
const TRAILING_THEMATIC_BREAK = /\n {0,3}(?:(?:-[ \t]*){3,}|(?:\*[ \t]*){3,}|(?:_[ \t]*){3,})\s*$/;

/**
 * Drops a final `---` the English page does not end with.
 *
 * The prompt used to wrap the file in `---` … `---`, the same line that fences
 * frontmatter and draws a horizontal rule, and the model read the closing one
 * as part of the page: 188 translated pages across the five locales ended in a
 * rule their English source does not have, rendered as a stray line under the
 * last paragraph. (The doubled opening `---` that `assertValidFrontmatter`
 * rejects is the same echo at the other end.) The prompt now uses `<file>`
 * tags, and this keeps the output right if the model echoes a rule anyway.
 *
 * A page whose English source does end with a rule keeps its own, and so does
 * a page that is all frontmatter, whose last `---` is the closing fence.
 */
export function stripStrayClosingRule(text, sourceContent) {
    if (TRAILING_THEMATIC_BREAK.test(sourceContent)) return text;
    const match = TRAILING_THEMATIC_BREAK.exec(text);
    if (!match) return text;
    const frontmatter = text.match(/^---\n[\s\S]*?\n---/);
    if (frontmatter && match.index < frontmatter[0].length) return text;
    return text.slice(0, match.index).trimEnd() + '\n';
}

/** js-yaml as Astro resolves it: the parser `astro build` runs on every frontmatter block. */
let yamlParser;
function astroYaml() {
    if (!yamlParser) {
        const fromWebsite = createRequire(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'package.json'));
        yamlParser = createRequire(fromWebsite.resolve('astro/package.json'))('js-yaml');
    }
    return yamlParser;
}

/**
 * Rejects output Astro would refuse to load.
 *
 * The model occasionally opens the file with an empty fence — `---\n---\ntitle:
 * …` — which makes the real frontmatter part of the body and the entry fails
 * the content-collection schema with `title: Required`. Nothing here caught
 * that: the file was written, the run reported ✅, and the break only surfaced
 * later as a build error naming the *collection*, not the translator.
 *
 * Throwing instead lets the retry in the caller have another go, and a file
 * that never validates is simply not written — the missing translation falls
 * back to English, which is the intended behaviour anyway.
 */
function assertValidFrontmatter(text, sourceContent, label) {
    if (!sourceContent.startsWith('---')) return;   // source has no frontmatter; nothing to check

    if (!text.startsWith('---\n')) {
        throw new Error(`${label}: output does not open with a frontmatter fence`);
    }
    const match = text.match(/^---\n([\s\S]*?)\n?---\n/);
    if (!match) {
        throw new Error(`${label}: frontmatter fence is never closed`);
    }
    if (match[1].trim() === '') {
        throw new Error(`${label}: empty frontmatter block — the model doubled the opening ---`);
    }
    if (/^title:/m.test(sourceContent) && !/^title:\s*\S/m.test(match[1])) {
        throw new Error(`${label}: frontmatter has no title, but the English source does`);
    }
    // Parsed with the YAML parser the site build uses: a block it refuses stops
    // `astro build` for the whole site, not just this page.
    try {
        astroYaml().load(match[1]);
    } catch (error) {
        throw new Error(`${label}: frontmatter is not valid YAML (${String(error.reason ?? error.message).split('\n')[0]})`);
    }

    // Fence parity: a dropped or invented ``` silently swallows the rest of the page.
    const fenceCount = (s) => (s.match(/^```/gm) || []).length;
    if (fenceCount(text) !== fenceCount(sourceContent)) {
        throw new Error(
            `${label}: ${fenceCount(text)} code fences against the source's ${fenceCount(sourceContent)}`
        );
    }
}

async function main() {
    console.log('Starting translation process...');
    console.log(`Target languages: ${TARGET_LANGUAGES.join(', ')}`);

    const allFiles = await getMarkdownFiles(CONTENT_DIR);
    const sources = only
        ? allFiles.filter(f => path.relative(CONTENT_DIR, f) === only)
        : allFiles;
    if (only && sources.length === 0) {
        console.error(`--only ${only} matches no English source under ${CONTENT_DIR}.`);
        process.exit(1);
    }
    console.log(`Found ${sources.length} source file(s) to check.`);

    const missing = [];
    const stale = [];
    let fresh = 0;

    for (const sourceFilePath of sources) {
        // Calculate the relative path from CONTENT_DIR
        const relativePath = path.relative(CONTENT_DIR, sourceFilePath);

        const content = await fs.readFile(sourceFilePath, 'utf-8');
        const hash = sourceHash(content);

        for (const lang of TARGET_LANGUAGES) {
            // Construct target path, e.g., src/content/docs/es/docs/architecture/index.mdx
            const targetFilePath = path.join(CONTENT_DIR, lang, relativePath);
            const targetDir = path.dirname(targetFilePath);

            let reason = 'missing';
            try {
                const existing = await fs.readFile(targetFilePath, 'utf-8');
                const stamped = readSourceHash(existing);
                if (stamped === hash) {
                    console.log(`Skipping: [${lang}] ${relativePath} (up to date)`);
                    fresh++;
                    continue;
                }
                reason = stamped === null ? 'never stamped' : 'source changed';
            } catch (err) {
                // File doesn't exist, proceed with translation
            }

            if (reason === 'missing') missing.push(`[${lang}] ${relativePath}`);
            else stale.push(`[${lang}] ${relativePath} (${reason})`);

            if (dryRun) continue;

            console.log(`Translating: [${lang}] ${relativePath} (${reason}) ...`);
            
            try {
                // Ensure target directory exists
                await fs.mkdir(targetDir, { recursive: true });

                // Call Gemini. Validate before writing — a file that fails the
                // content-collection schema breaks the whole build, so two extra
                // attempts here are cheaper than a red build nobody traces back
                // to this script.
                const label = `[${lang}] ${relativePath}`;
                let translatedContent = null;
                for (let attempt = 1; attempt <= 3; attempt++) {
                    const candidate = await translateWithGemini(content, lang);
                    try {
                        assertValidFrontmatter(candidate, content, label);
                        translatedContent = candidate;
                        break;
                    } catch (invalid) {
                        console.warn(`  ⚠ attempt ${attempt}/3 rejected — ${invalid.message}`);
                        await new Promise(resolve => setTimeout(resolve, 2000));
                    }
                }
                if (!translatedContent) {
                    console.error(`❌ ${label}: no valid output after 3 attempts, leaving untranslated`);
                    continue;
                }

                // Write translated file, stamped with the source it came from.
                const repointed = repointRelativeImports(translatedContent, sourceFilePath, targetFilePath);
                await fs.writeFile(targetFilePath, stampSourceHash(repointed, hash), 'utf-8');
                console.log(`✅ Saved: ${targetFilePath}`);

                // Add a small delay to avoid hitting rate limits
                await new Promise(resolve => setTimeout(resolve, 2000));
            } catch (error) {
                console.error(`❌ Failed to translate [${lang}] ${relativePath}: ${error.message}`);
                // Stop or continue depending on preference; here we continue to the next one
            }
        }
    }
    
    console.log('');
    console.log(`Up to date: ${fresh}`);
    console.log(`Missing:    ${missing.length}`);
    for (const m of missing) console.log(`  ${m}`);
    console.log(`Stale:      ${stale.length}`);
    for (const m of stale) console.log(`  ${m}`);
    console.log(dryRun ? 'Dry run — nothing was translated.' : 'Translation process complete!');
}

// Importable for the freshness gate, which needs `readSourceHash` and
// `sourceHash` and must not start a translation run to get them.
if (process.argv[1] && process.argv[1].endsWith('translate_docs.mjs')) {
    main().catch(console.error);
}
