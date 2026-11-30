import pluginJs from "@eslint/js";
import pluginReact from "eslint-plugin-react";
import tseslint from "typescript-eslint";
import pluginReactHooks from "eslint-plugin-react-hooks";
import fs from "node:fs";
import path from "node:path";

/**
 * The lucide icons `@rebasepro/ui` re-exports, read from its barrel so the list
 * cannot drift from what callers actually import.
 */
function readLucideReexports() {
    const barrel = fs.readFileSync(path.join(import.meta.dirname, "packages/ui/src/icons/index.ts"), "utf8");
    const names = new Set();
    for (const [, block] of barrel.matchAll(/export\s*\{([^}]*)\}\s*from\s*"lucide-react"/g)) {
        for (const specifier of block.split(",")) {
            const local = specifier.trim().split(/\s+as\s+/).pop();
            if (local) names.add(local);
        }
    }
    // An empty set would pass every file: the barrel changed shape, so say so.
    if (names.size === 0) throw new Error("eslint.config.mjs: found no lucide re-exports in packages/ui/src/icons/index.ts");
    return names;
}

/**
 * A lucide icon writes `size` straight into the SVG's `width` and `height`, and
 * its type is `string | number`, so `<StarIcon size="small"/>` compiles. The
 * browser then drops `width="small"` as an invalid length and the icon grows to
 * fill its container — the favourites chip on the CMS home page rendered a star
 * the size of a card. The named sizes belong to Corabase's own icon components
 * (`IconForView`, `GitHubIcon`, `AIIcon`); a lucide icon takes `iconSize.small`.
 */
const lucideIconNumericSize = {
    meta: {
        type: "problem",
        messages: {
            namedSize: "`{{icon}}` is a lucide icon, which writes `size` into the SVG's width and height: \"{{value}}\" is not a length, so the icon grows to fill its container. Pass `iconSize.{{value}}` from @rebasepro/ui."
        },
        schema: []
    },
    create(context) {
        const lucideReexports = readLucideReexports();
        const lucideLocals = new Set();
        const namedSizes = new Set(["smallest", "small", "medium", "large"]);
        const isUiIconsBarrel = (source) => source === "@rebasepro/ui" || /(^|\/)icons(\/index)?$/.test(source);
        const stringValue = (value) => {
            if (!value) return undefined;
            if (value.type === "Literal") return typeof value.value === "string" ? value.value : undefined;
            if (value.type !== "JSXExpressionContainer") return undefined;
            const expression = value.expression;
            if (expression.type === "Literal" && typeof expression.value === "string") return expression.value;
            if (expression.type === "TemplateLiteral" && expression.expressions.length === 0) return expression.quasis[0].value.cooked;
            return undefined;
        };
        return {
            ImportDeclaration(node) {
                const source = node.source.value;
                for (const specifier of node.specifiers) {
                    if (specifier.type !== "ImportSpecifier") continue;
                    const imported = specifier.imported.name ?? specifier.imported.value;
                    if (source === "lucide-react" || (isUiIconsBarrel(source) && lucideReexports.has(imported))) {
                        lucideLocals.add(specifier.local.name);
                    }
                }
            },
            JSXAttribute(node) {
                if (node.name.type !== "JSXIdentifier" || node.name.name !== "size") return;
                const element = node.parent;
                if (element.name.type !== "JSXIdentifier" || !lucideLocals.has(element.name.name)) return;
                const value = stringValue(node.value);
                if (!namedSizes.has(value)) return;
                context.report({ node, messageId: "namedSize", data: { icon: element.name.name, value } });
            }
        };
    }
};

/** @type {import("eslint").Linter.Config[]} */
/**
 * A global key listener — `keydown`/`keyup` on `window` or `document` — must
 * yield to a key something above it already acted on, or, if it listens in the
 * capture phase as a layer of its own, claim the key it acts on.
 *
 * One Escape, several listeners: the split view closes the record, the
 * inspector closes itself, every dropdown closes itself. They used to decide
 * precedence by asking the DOM for an open `role="dialog"`, which missed every
 * layer that is not a dialog — Escape to dismiss a menu or a select list closed
 * the record underneath too. The rule (`.agent/workflows/ui-components.md`,
 * "Keyboard ownership"): a handler that acts calls `preventDefault()`, and a
 * global handler checks `isKeyHandled(event)` from @rebasepro/ui first. Radix
 * layers listen on `document` in the capture phase and claim the Escape they
 * consume, so a bubble listener that checks sees it, whatever mounted first.
 *
 * Satisfied by a handler whose body mentions `isKeyHandled(` or
 * `defaultPrevented`; a capture-phase handler may instead call
 * `preventDefault()` on the keys it acts on. A handler the rule cannot see (a
 * prop, an imported function) is reported too: pass an inline function or a
 * local one.
 */
const globalKeyHandlerYields = {
    meta: {
        type: "problem",
        messages: {
            noYield: "A global {{event}} listener on `{{target}}` acts without checking whether a layer above already handled the key. Return early on `isKeyHandled(event)` from @rebasepro/ui and listen in the bubble phase (see \"Keyboard ownership\" in .agent/workflows/ui-components.md).",
            captureNoClaim: "A capture-phase {{event}} listener on `{{target}}` runs before every layer that opens later. Either listen in the bubble phase and return early on `isKeyHandled(event)`, or — if this is a layer of its own — call `event.preventDefault()` on the keys it acts on so the handlers underneath can yield.",
            unseen: "Cannot see this {{event}} listener's body. Pass an inline or local function so the yield rule (`isKeyHandled`) can be checked.",
            domQuery: "Asking the DOM whether an overlay is open misses every layer that is not a dialog. Check `isKeyHandled(event)` from @rebasepro/ui instead (see \"Keyboard ownership\" in .agent/workflows/ui-components.md)."
        },
        schema: []
    },
    create(context) {
        const KEY_EVENTS = new Set(["keydown", "keyup", "keypress"]);
        const sourceCode = context.sourceCode;
        const isGlobal = (node) => node && node.type === "Identifier" && (node.name === "window" || node.name === "document");
        const isCapture = (node) => {
            if (!node) return false;
            if (node.type === "Literal") return node.value === true;
            if (node.type === "ObjectExpression") {
                return node.properties.some((p) => p.type === "Property" && p.key && (p.key.name === "capture" || p.key.value === "capture")
                    && p.value.type === "Literal" && p.value.value === true);
            }
            return false;
        };
        const handlerText = (node, scopeNode) => {
            if (!node) return undefined;
            if (node.type === "ArrowFunctionExpression" || node.type === "FunctionExpression") return sourceCode.getText(node);
            if (node.type !== "Identifier") return undefined;
            for (let scope = sourceCode.getScope(scopeNode); scope; scope = scope.upper) {
                const variable = scope.set.get(node.name);
                if (!variable) continue;
                for (const def of variable.defs) {
                    if (def.node.type === "FunctionDeclaration") return sourceCode.getText(def.node);
                    if (def.node.type === "VariableDeclarator" && def.node.init) return sourceCode.getText(def.node.init);
                }
                return undefined;
            }
            return undefined;
        };
        return {
            CallExpression(node) {
                const callee = node.callee;
                if (callee.type !== "MemberExpression" || callee.property.type !== "Identifier") return;

                if ((callee.property.name === "querySelector" || callee.property.name === "querySelectorAll")
                    && node.arguments[0]?.type === "Literal" && typeof node.arguments[0].value === "string"
                    && /role=["']?dialog["']?\]\[data-state=["']?open/.test(node.arguments[0].value)) {
                    context.report({ node, messageId: "domQuery" });
                    return;
                }

                if (callee.property.name !== "addEventListener" || !isGlobal(callee.object)) return;
                const [eventArg, handlerArg, optionsArg] = node.arguments;
                if (eventArg?.type !== "Literal" || !KEY_EVENTS.has(eventArg.value)) return;
                const data = { event: eventArg.value, target: callee.object.name };
                const text = handlerText(handlerArg, node);
                if (text === undefined) {
                    context.report({ node, messageId: "unseen", data });
                    return;
                }
                if (/\bisKeyHandled\(|\.defaultPrevented\b/.test(text)) return;
                if (isCapture(optionsArg)) {
                    if (/\.preventDefault\(\)/.test(text)) return;
                    context.report({ node, messageId: "captureNoClaim", data });
                    return;
                }
                context.report({ node, messageId: "noYield", data });
            }
        };
    }
};

export default [
    {
        ignores: [
            "**/node_modules/**",
            "**/node_modules_backup/**",
            // Sibling git worktrees are separate checkouts of this same repo.
            // Linting them double-reports every finding and makes them look
            // like competing TSConfig roots to typescript-eslint.
            ".claude/worktrees/**",
            // The projects the CLI e2e suites scaffold and npm-install at the
            // repo root. They are in .gitignore, but eslint reads its own
            // ignores and not that file, so once a suite has run locally these
            // hold thousands of errors in installed and bundled code — 17,616
            // of them, which reads as a catastrophic regression and is instead
            // a test artefact. CI never saw it because a fresh runner has no
            // such directory, so the gate disagreed with every local run of it.
            "test-cli-init-project/**",
            "test-cli-init-baas-project/**",
            "**/dist/**",
            // The standalone Studio SPA (`pnpm --filter @rebasepro/studio build:standalone`),
            // minified bundle output the runtime image serves at `/_studio`.
            "**/dist-standalone/**",
            // `rebase build` output: the stock bundle's (check:stock-bundle) and
            // any app's. Minified, vendored code, and in .gitignore.
            "**/dist-bundle/**",
            "**/build/**",
            "**/.next/**",
            "**/.astro/**",
            "**/.turbo/**",
            "**/.yarn/**",
            "**/.idea/**",
            "**/.vscode/**",
            "**/.agent/**",
            "**/.antigravity/**",
            "**/scratch/**",
            "**/.artifacts/**",
            "**/playwright-report/**",
            "**/test-results/**",
            // The three workspace projects outside the library, each ignored for
            // a different reason and each measured rather than assumed. They are
            // not unchecked: `pnpm typecheck` reads none of them either, but
            // `check:examples` compiles `examples/*` against BUILT output — the
            // way a real user consumes them — and the website has its own
            // `astro check`. What is missing here is style rules, not types.
            //
            // `tooling/videos/` is Remotion, a React codebase whose components
            // are frames rather than UI. 2 errors today, both
            // `react/no-unescaped-entities` in a title card, where an apostrophe
            // rendered as `&apos;` would be a defect rather than a fix.
            "**/videos/**",
            // The Astro site. 88 errors, almost all `no-unescaped-entities` in
            // marketing prose — the same rule, and the same reason it is wrong
            // here: these are `.tsx` islands whose text is copy. Astro files
            // need a parser this config does not load, so linting the site means
            // linting a third of it and calling that coverage.
            "**/website/**",
            // `examples/*` used to be ignored here: each carries its own
            // tsconfig, and typescript-eslint refused them ("multiple candidate
            // TSConfigRootDirs"). `tsconfigRootDir` is pinned below now, so they
            // parse under this config and are linted with the repo's rules —
            // `examples/sdk-demo` no longer carries an eslint config of its own,
            // which ESLint's per-directory lookup would have preferred.
            "**/saas/**",
            // Ad-hoc checkouts of the saas repo alongside it — `saas-sweep`,
            // `saas-<branch>` — which agents make to avoid sharing one HEAD.
            // They are excluded from git locally, but eslint reads its own
            // ignores, so their generated SDK types surface as errors that CI,
            // on a fresh runner, will never see. Same shape as the
            // test-cli-init-* entries above.
            "**/saas-*/**",
            // …and the ones that pattern cannot catch by name. A worktree is
            // named after the work, not the repository, so `cloud-fleet-safety`
            // is a checkout of the saas repo that looks like nothing of the
            // sort. Same shape and same consequence as every entry above.
            "cloud-fleet-safety/**",
            // DesignSync's working directories: the bundle it vendors and the
            // previews it renders. Untracked output of a tool rather than
            // source, and `_vendor` alone carries 1,339 errors in third-party
            // JS — enough to read as a catastrophic regression on any machine
            // that has run it, while CI, which never has, stays green.
            // The codegen's output, checked in byte-for-byte so the typed-SDK
            // probes beside it read what `rebase generate-sdk` writes — and kept
            // that way by packages/codegen/test/baas-typecheck-fixture.test.ts,
            // so it cannot be edited to satisfy a lint rule.
            "tests/e2e/baas-typecheck/src/typed-sdk/database.types.ts",
            "ds-bundle/**",
            ".ds-sync/**",
            "tooling/design-sync/**",
            ".pnp.loader.mjs",
            "update_translations.js",
            "inspect_product.mjs",
            "screenshot.mjs"
        ]
    },
    pluginJs.configs.recommended,
    ...tseslint.configs.recommended,
    pluginReact.configs.flat.recommended,
    {

        // `mts`/`cts` included: `pluginReact.configs.flat.recommended` above is
        // unscoped, so it matches every file, while `settings.react.version`
        // below lives here. A file outside this glob got the plugin without its
        // settings, and eslint-plugin-react warned about the missing version on
        // every run — `tooling/scripts/verify-selfhost.mts` was the one such file.
        files: ["**/*.{js,jsx,mjs,cjs,ts,tsx,mts,cts}"],

        plugins: {
            "react-hooks": pluginReactHooks,
            rebase: {
                rules: {
                    "lucide-icon-numeric-size": lucideIconNumericSize,
                    "global-key-handler-yields": globalKeyHandlerYields
                }
            }
        },

        languageOptions: {
            parserOptions: {
                // Pin the root explicitly: a checked-out worktree (or any
                // nested copy of the repo) otherwise presents several
                // candidate roots and the parser refuses to guess, failing
                // every file with a parsing error.
                tsconfigRootDir: import.meta.dirname,
                ecmaFeatures: {
                    jsx: true
                }
            },
            globals: {
                // ...globals.browser,
            },

            ecmaVersion: "latest",
            sourceType: "module"
        },

        settings: {
            react: {
                version: "19.2.7"
            }
        },

        rules: {
            "no-undef": "off",
            "no-useless-escape": "off",
            "react/jsx-tag-spacing": "off",
            "space-before-function-paren": 0,
            "react/prop-types": 0,
            "react/jsx-handler-names": 0,
            "react/jsx-fragments": 0,
            "react/no-unused-prop-types": 0,
            "react/react-in-jsx-scope": "off",
            "import/export": 0,
            "no-use-before-define": "off",
            "no-empty-pattern": "off",
            "no-unused-vars": ["warn", {
                "argsIgnorePattern": "^_",
                "varsIgnorePattern": "^_",
                "caughtErrorsIgnorePattern": "^_"
            }],
            "no-shadow": "warn",
            "padded-blocks": "off",
            "brace-style": "off",
            curly: "off",
            semi: 0,
            "key-spacing": "warn",
            "no-trailing-spaces": "warn",
            "comma-dangle": "warn",
            "no-multi-spaces": "warn",
            "comma-spacing": "warn",
            "keyword-spacing": "warn",
            "no-multiple-empty-lines": "warn",
            "object-curly-spacing": ["warn", "always"],
            "multiline-ternary": "off",
            "space-before-blocks": "warn",
            "object-property-newline": "warn",
            "eol-last": "warn",
            "spaced-comment": "off",
            indent: [0, 4],

            quotes: [1, "double", {
                avoidEscape: true
            }],

            // `rules-of-hooks` is an error and source is clean of it: a hook
            // called conditionally or in a callback is wrong with no judgement
            // call to make, so there is nothing to weigh.
            //
            // `exhaustive-deps` stays a warning because it is the opposite —
            // adding the missing dependency is as often the bug as the fix
            // (`VirtualTableInput` re-runs on every keystroke and breaks its own
            // debounce if you "fix" it), so an error would be a rule that has to
            // be disabled to ship, and a rule everyone disables teaches nothing.
            //
            // What makes it useful anyway is `pnpm check:hooks`, which pins the
            // current 183 in `tooling/scripts/hooks-baseline.json` and fails on the
            // 184th. The count was never the problem; a list too long to read
            // hiding a genuinely new stale closure was.
            "react-hooks/rules-of-hooks": "error",
            "react-hooks/exhaustive-deps": "warn",
            // See `lucideIconNumericSize` at the top of this file.
            "rebase/lucide-icon-numeric-size": "error",
            "@typescript-eslint/no-unused-vars": ["warn", {
                "argsIgnorePattern": "^_",
                "varsIgnorePattern": "^_",
                "caughtErrorsIgnorePattern": "^_"
            }],
            "@typescript-eslint/no-empty-function": "warn",
            "@typescript-eslint/no-inferrable-types": "warn",
            "@typescript-eslint/ban-ts-comment": "warn",
            "@typescript-eslint/no-explicit-any": "off"
        }
    },
    {
        // The browser admin's global key listeners. See `globalKeyHandlerYields`
        // at the top of this file. Not the Firebase package: its login view is
        // an independent screen with no layers above it.
        files: ["packages/{ui,cms,studio,app,forms,plugin-ai,plugin-insights,plugin-review}/src/**/*.{ts,tsx}"],
        rules: {
            "rebase/global-key-handler-yields": "error"
        }
    },
    {
        // typescript-eslint owns unused-variable reporting on TypeScript. Both
        // rules were on, over the same files, with the same options, and the
        // base rule cannot see a type position: it counted the parameter names
        // in a function *type* (`((value: string) => string)`) and in an
        // ambient `declare function gtag(...args: unknown[])` as unused
        // bindings. Every one of the 843 findings the TypeScript rule reported
        // was duplicated here, and the base rule added 1896 more that were all
        // false — 2739 warnings, none of them signal, burying the 179
        // exhaustive-deps warnings that are.
        files: ["**/*.{ts,tsx,mts,cts}"],
        rules: {
            "no-unused-vars": "off"
        }
    },
    {
        files: [
            "packages/utils/src/**/*.{ts,tsx}",
            "packages/common/src/**/*.{ts,tsx}",
            "packages/server/src/**/*.{ts,tsx}",
            // What a reader copies first: an `any` in an example becomes an
            // `any` in their project.
            "examples/**/*.{ts,tsx}"
        ],
        rules: {
            "@typescript-eslint/no-explicit-any": "error"
        }
    },
    {
        files: ["**/__tests__/**/*.ts", "**/__tests__/**/*.tsx", "**/*.test.ts", "**/*.test.tsx", "**/*-test.ts", "**/*-test2.ts"],
        rules: {
            "prefer-const": "off",
            "no-unused-vars": "off",
            "@typescript-eslint/no-unused-vars": "off",
            "@typescript-eslint/no-unsafe-function-type": "off",
            "@typescript-eslint/no-require-imports": "off",
            "no-unassigned-vars": "off"
        }
    },
    {
        files: ["**/*.{js,jsx,mjs,cjs,ts,tsx}"],
        rules: {
            "no-useless-assignment": "off",
            "preserve-caught-error": "off",
            "no-var": "off",
            "@typescript-eslint/no-unsafe-function-type": "off"
        }
    },
    {
        files: ["**/*.cjs", "**/*.js"],
        rules: {
            "@typescript-eslint/no-require-imports": "off"
        }
    },
    {
        // A package's public API surface is only as trustworthy as its
        // barrel file. `export *` into a folder literally named "internal"
        // silently republishes every future addition to that folder as
        // public API — nobody reviewing the barrel diff would notice. Named
        // re-exports (`export { x } from "./internal/y"`) are fine: they
        // make the internal-to-public boundary an explicit, reviewable list
        // (see packages/app/src/index.ts for the pattern — pair with an
        // `@internal` JSDoc tag on each re-exported symbol).
        files: ["packages/*/src/index.{ts,tsx}"],
        rules: {
            "no-restricted-syntax": ["error", {
                selector: "ExportAllDeclaration[source.value=/internal/]",
                message: "Do not `export *` from a folder/file named 'internal' in a package barrel — it silently republishes every future export as public API. Re-export the specific symbols by name instead, each with an @internal JSDoc tag."
            }]
        }
    }
];
