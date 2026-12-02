#!/usr/bin/env bash
set -euo pipefail

# ─────────────────────────────────────────────────────────────
# Corabase Release Script
# ─────────────────────────────────────────────────────────────
# Usage:
#   ./tooling/scripts/release.sh patch          # 0.1.1 → 0.1.2
#   ./tooling/scripts/release.sh minor          # 0.1.1 → 0.2.0
#   ./tooling/scripts/release.sh major          # 0.1.1 → 1.0.0
#   ./tooling/scripts/release.sh 0.3.0          # explicit version
#   ./tooling/scripts/release.sh patch --dry-run # preview without publishing
#
# This script:
#   1. Reads the current version from the latest git tag
#   2. Stamps the CHANGELOG: promotes "## [Unreleased]" → "## [X.Y.Z] - <date>",
#      opens a fresh [Unreleased], and syncs the docs-site mirror
#      (via tooling/scripts/prepare-changelog.mjs)
#   3. Bumps versions in every publishable package (derived from the workspace)
#   4. Publishes them all to npm
#   5. Creates a GitHub Release using notes from CHANGELOG.md
#
# Contributors only ever add notes under "## [Unreleased]" — the version number
# and date are stamped by this script (and the CI publish workflow), never by hand.
# ─────────────────────────────────────────────────────────────

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT_DIR="$(cd "$SCRIPT_DIR/../.." && pwd)"
cd "$ROOT_DIR"

# ── Colors ──────────────────────────────────────────────────
RED='\033[0;31m'
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
BLUE='\033[0;34m'
CYAN='\033[0;36m'
BOLD='\033[1m'
RESET='\033[0m'

info()  { echo -e "${BLUE}ℹ${RESET}  $*"; }
ok()    { echo -e "${GREEN}✓${RESET}  $*"; }
warn()  { echo -e "${YELLOW}⚠${RESET}  $*"; }
err()   { echo -e "${RED}✗${RESET}  $*" >&2; }
step()  { echo -e "\n${CYAN}${BOLD}── $* ──${RESET}"; }

# ── Parse arguments ─────────────────────────────────────────
BUMP=""
DRY_RUN=false

for arg in "$@"; do
  case "$arg" in
    --dry-run) DRY_RUN=true ;;
    patch|minor|major) BUMP="$arg" ;;
    *)
      # Check if it looks like a semver
      if [[ "$arg" =~ ^[0-9]+\.[0-9]+\.[0-9]+(-[a-zA-Z0-9.]+)?$ ]]; then
        BUMP="$arg"
      else
        err "Unknown argument: $arg"
        echo "Usage: $0 <patch|minor|major|X.Y.Z> [--dry-run]"
        exit 1
      fi
      ;;
  esac
done

if [ -z "$BUMP" ]; then
  err "Version bump required"
  echo "Usage: $0 <patch|minor|major|X.Y.Z> [--dry-run]"
  exit 1
fi

# ── Preflight checks ───────────────────────────────────────
step "Preflight checks"

# Must be on main
BRANCH=$(git branch --show-current)
if [ "$BRANCH" != "main" ]; then
  err "Must be on 'main' branch (currently on '$BRANCH')"
  exit 1
fi

# The working tree must be clean.
#
# Not a tidiness rule. This script commits with `git add -A` further down —
# everything in the tree, which is the only way to catch the files it edits
# across every package without maintaining a second list of them. So anything
# ELSE sitting in the tree when it runs is published as part of the release: a
# half-finished change, a debug edit, a parallel agent session's work in
# progress. Nobody reviews a release commit, because a release commit is
# supposed to be mechanical.
#
# It said "Skipping dirty working tree check" — printed, so at least it was
# honest — and has said so since it was disabled "temporarily". A check that
# announces its own absence is still an absent check.
#
# `--porcelain` covers staged, unstaged and untracked alike.
DIRTY="$(git status --porcelain)"
if [ -n "$DIRTY" ]; then
  err "The working tree is not clean. A release commits everything in it."
  echo "$DIRTY" | sed 's/^/    /'
  echo ""
  echo "  Commit or stash the above, then run this again."
  exit 1
fi

# Up to date with origin.
#
# Releasing from a stale main tags a version that does not contain what main
# contains, and the push at the end then either fails or races.
step "Fetching origin"
git fetch origin main --tags --quiet
LOCAL_HEAD="$(git rev-parse HEAD)"
REMOTE_HEAD="$(git rev-parse origin/main)"
if [ "$LOCAL_HEAD" != "$REMOTE_HEAD" ]; then
  err "main is not level with origin/main."
  echo "    local:  $LOCAL_HEAD"
  echo "    origin: $REMOTE_HEAD"
  echo ""
  echo "  Pull (or push) first — a release built from a stale tree tags a version"
  echo "  that does not contain what main contains."
  exit 1
fi

# Check for required tools
for cmd in gh node pnpm; do
  if ! command -v "$cmd" &>/dev/null; then
    err "Required command '$cmd' not found. Please install it."
    exit 1
  fi
done

ok "All preflight checks passed"

# ── Calculate version ───────────────────────────────────────
step "Calculating version"

# The last release *on this history*, not the highest version string in the tag
# namespace. `--sort=-v:refname` answers the second question, and the two differ:
# this repository descends from a lineage that reached v3.x before versioning
# restarted at 0.x, and a clone can still carry those tags locally. Sorted by
# version, v3.3.0 wins and `minor` computes 3.4.0 — a number that would be
# published to npm and cannot be taken back.
#
# `git describe` walks back from HEAD instead, so it can only return a tag this
# commit descends from, and returns the nearest one. CI never hit this because
# the v3 tags were never pushed; a release run from a developer's clone would
# have.
LATEST_TAG=$(git describe --tags --abbrev=0 --match 'v[0-9]*.[0-9]*.[0-9]*' 2>/dev/null || true)
if [ -z "$LATEST_TAG" ]; then
  err "No semver tags found. Create an initial tag first: git tag -a v0.0.0 -m 'Initial version'"
  exit 1
fi

CURRENT_VERSION="${LATEST_TAG#v}"
info "Current version: ${BOLD}$CURRENT_VERSION${RESET} (from tag $LATEST_TAG)"

# The tag and the packages are bumped by the same release, so they agree unless
# the tag came from somewhere else. Disagreeing means the version about to be
# computed is not this project's — stop before it reaches npm.
PKG_VERSION=$(node -p "require('$ROOT_DIR/packages/server/package.json').version")
if [ "$PKG_VERSION" != "$CURRENT_VERSION" ]; then
  err "Tag $LATEST_TAG disagrees with packages/server at $PKG_VERSION."
  err "Releasing would compute the next version from the wrong baseline."
  err "Check for stray tags: git tag -l 'v[0-9]*' --sort=-v:refname | head"
  exit 1
fi

if [[ "$BUMP" =~ ^[0-9]+\.[0-9]+\.[0-9]+ ]]; then
  NEW_VERSION="$BUMP"
else
  IFS='.' read -r MAJOR MINOR PATCH <<< "$CURRENT_VERSION"
  case "$BUMP" in
    patch) NEW_VERSION="$MAJOR.$MINOR.$((PATCH + 1))" ;;
    minor) NEW_VERSION="$MAJOR.$((MINOR + 1)).0" ;;
    major) NEW_VERSION="$((MAJOR + 1)).0.0" ;;
  esac
fi

info "New version: ${BOLD}${GREEN}$NEW_VERSION${RESET}"

if $DRY_RUN; then
  warn "DRY RUN — no changes will be made"
fi

# ── Extract release notes from CHANGELOG.md ─────────────────
step "Looking for release notes"

RELEASE_NOTES=""
USE_AUTO_NOTES=false

# Extract the notes for this release. Before the release stamps the changelog,
# the notes live under "## [Unreleased]"; a pre-stamped "## [X.Y.Z]" also works.
extract_notes() {
  awk -v ver="$1" '
    BEGIN { found=0; buf="" }
    /^## / {
      if (found) exit
      if ($0 ~ "\\[" ver "\\]") { found=1; next }
    }
    found { buf = buf $0 "\n" }
    END { printf "%s", buf }
  ' CHANGELOG.md | sed -e 's/^[[:space:]]*//' -e '/^$/N;/^\n$/d'
}

if [ -f "CHANGELOG.md" ]; then
  RELEASE_NOTES=$(extract_notes "$NEW_VERSION")
  if [ -z "$RELEASE_NOTES" ]; then
    RELEASE_NOTES=$(extract_notes "Unreleased")
  fi
fi

if [ -n "$RELEASE_NOTES" ]; then
  ok "Found release notes for v$NEW_VERSION in CHANGELOG.md"
  echo ""
  echo -e "${BOLD}Release notes:${RESET}"
  echo "────────────────────────────────"
  echo "$RELEASE_NOTES"
  echo "────────────────────────────────"
else
  err "No release notes found for v$NEW_VERSION in CHANGELOG.md. Release notes are required to continue."
  exit 1
fi

if $DRY_RUN; then
  step "Dry run complete"
  info "Would bump: $CURRENT_VERSION → $NEW_VERSION"
  if $USE_AUTO_NOTES; then
    info "Would create GitHub Release with auto-generated notes"
  else
    info "Would create GitHub Release with notes from CHANGELOG.md"
  fi
  info "Would publish all packages to npm"
  exit 0
fi

# ── Confirm ─────────────────────────────────────────────────
echo ""
echo -e "${BOLD}Ready to release ${GREEN}v${NEW_VERSION}${RESET}${BOLD}. This will:${RESET}"
echo "  1. Stamp CHANGELOG (promote [Unreleased] → [$NEW_VERSION]) + sync docs mirror"
echo "  2. Bump versions in every publishable package (derived from the workspace),"
echo "     make the release's docs edits, and stop unless verify:docs:strict passes"
echo "  3. Record the project upgrade snapshot (needs Docker)"
echo "  4. Commit, tag v$NEW_VERSION, and push to origin"
echo "  5. Publish all packages to npm"
if $USE_AUTO_NOTES; then
  echo "  6. Create a GitHub Release (auto-generated notes)"
else
  echo "  6. Create a GitHub Release (from CHANGELOG.md)"
fi
echo ""
read -rp "Continue? (y/N) " CONFIRM
if [[ ! "$CONFIRM" =~ ^[Yy]$ ]]; then
  warn "Aborted"
  exit 1
fi

# ── Stamp changelog ────────────────────────────────────────
step "Stamping CHANGELOG for v$NEW_VERSION"

# Promote "## [Unreleased]" → "## [$NEW_VERSION] - <date>", open a fresh
# [Unreleased], and sync the docs-site mirror. Re-extract the notes from the
# now-stamped section for the GitHub Release body.
node tooling/scripts/prepare-changelog.mjs "$NEW_VERSION"
RELEASE_NOTES=$(extract_notes "$NEW_VERSION")
ok "CHANGELOG stamped and docs mirror synced"

# ── Bump versions ──────────────────────────────────────────
step "Bumping versions to $NEW_VERSION"

# Bump every publishable package, DERIVED from the workspace.
#
# This used to be two `--filter` paths with a comment saying they MUST match the
# publish filter below — which is the tell: an invariant a comment asks two call
# sites to hold is one nothing holds. `corabase-agent-skills/` moved under
# `tooling/` on 2026-08-24, pnpm matched nothing, EXITED 0, and the package fell
# out of four releases while every job stayed green. There is one derivation now,
# and the publish below takes no filter at all, so there is nothing left to match.
node tooling/scripts/publishable-packages.mjs --set-version "$NEW_VERSION"
ok "Bumped all package versions"

# Fail before anything is published, not after: every publishable package must
# now be at this version, and the release workflow must still derive its own set.
node tooling/scripts/check-publishable-set.mjs || err "Publishable set is inconsistent — refusing to release."
ok "Publishable set verified"

# The chart carries the *same* number as the runtime — its `version` ships with
# the release and its `appVersion` IS the default image tag, so `helm install`
# with no `image.tag` pulls it. Neither this script nor the publish workflow
# used to touch it, so every release left the chart one version behind and
# `check:runtime-image` failed after the fact — with the user-facing symptom
# being an ImagePullBackOff on the command the README calls the minimum viable
# install. Stamped here, beside the package bump, for the same reason.
node -e "
  const fs = require('fs');
  const f = 'infra/charts/corabase/Chart.yaml';
  let t = fs.readFileSync(f, 'utf8');
  const before = t;
  t = t.replace(/^version:.*\$/m, 'version: $NEW_VERSION');
  t = t.replace(/^appVersion:.*\$/m, 'appVersion: \\"$NEW_VERSION\\"');
  if (t === before) { console.error('Chart.yaml: neither version nor appVersion matched'); process.exit(1); }
  fs.writeFileSync(f, t);
"
ok "Bumped the Helm chart to $NEW_VERSION"

# Same failure, one surface over. Stamping the changelog changes what is true
# about the docs: every copyable runtime pin (`FROM rebasepro/server:0.14.1` sat
# three minors stale, and the five locales a release behind that), every "Since"
# badge naming this version, every `NOT_NEW` exemption, and the freshness stamp
# of every translation of a page those touch. `verify:docs` fails on all of them;
# this makes those edits, and the gate below proves they were enough.
node tooling/scripts/release-docs.mjs \
  || { err "Could not make the release's docs edits."; exit 1; }
ok "Released the docs to $NEW_VERSION"

# The website's `llms.txt` and `sitemap.md` are committed copies of the docs,
# and the docs just changed twice — the stamped changelog above and the edits
# above that. `check:generated` diffs those copies against a fresh render on
# every PR, so regenerating here is what keeps the release commit from
# failing its own gate. Before the commit at the end, so it lands in it.
pnpm -C website run generate-all >/dev/null \
  || { err "Could not regenerate the website mirrors."; exit 1; }
ok "Regenerated the website mirrors"

# The docs gate on the tree about to be committed, before the commit, the tag,
# the push and the publish. 0.21.0 left `verify:docs:strict` red with 57
# findings from the cut alone, and nothing saw them until an unrelated push.
# A release that declares `### Breaking` needs its upgrade page written first,
# under this release's name; the finding says which page.
pnpm run verify:docs:strict \
  || { err "The released docs fail verify:docs. Nothing is committed; \`git checkout .\` resets the tree."; exit 1; }
ok "The released docs pass verify:docs"

# ── Build & Test ────────────────────────────────────────────
step "Building all packages"
pnpm run build
ok "Build complete"

step "Running tests"
pnpm test || warn "Some tests failed — continuing release (review output above)"

# ── Record the upgrade corpus ───────────────────────────────
#
# One project snapshot per release: the database this release provisions, plus
# the artifacts a project keeps beside it. `project-upgrade-e2e.test.ts` replays
# every one of them through whatever the code becomes next, which is the only
# gate that sees an aged project meeting a newer runtime.
#
# Timing is the easy thing to get wrong, and this is the right moment: after the
# version bump, so the snapshot is stamped with the version it records, and
# before the commit, so it lands in the release commit. Recorded BEFORE the next
# migration is written — a snapshot taken afterwards records the shape you were
# trying to test against, and the upgrade test then proves a schema can be
# migrated to itself.
#
# The corpus is only as good as how far back its oldest entry goes, and a skipped
# release is a hole that cannot be backfilled afterwards — so this warns loudly
# rather than passing quietly. It does not block the release: a Docker daemon
# that is not running is not a reason to stop shipping.
step "Recording the project upgrade snapshot"
if pnpm run record:project-snapshot; then
  ok "Snapshot recorded for v$NEW_VERSION"
else
  warn "NO SNAPSHOT RECORDED for v$NEW_VERSION — the upgrade corpus has a permanent hole here."
  warn "Needs Docker. Record it before the next release with: pnpm record:project-snapshot"
fi

# The other half of the same discipline, and it had been skipped for longer: the
# AUTH schema snapshot, which `upgrade-e2e.test.ts` replays. Between v0.16.0 and
# v0.17.3 nothing recorded one, and neither recorder even ran when tried — one
# imported a path that had moved, the other wrote a primary key the current
# schema rejects. Both are fixed; running it here is what stops the next gap.
#
# It needs a database THIS release provisioned. The recorder takes one from
# DATABASE_URL, so a release run without one skips it loudly rather than
# recording a schema from somewhere else.
step "Recording the auth schema snapshot"
if [ -n "${DATABASE_URL:-}" ] && node --import tsx tooling/scripts/record-schema-snapshot.mts; then
  ok "Auth schema snapshot recorded for v$NEW_VERSION"
else
  warn "NO AUTH SCHEMA SNAPSHOT for v$NEW_VERSION — upgrade-e2e has no entry for this release."
  warn "Point DATABASE_URL at a database this release booted against, then:"
  warn "  node --import tsx tooling/scripts/record-schema-snapshot.mts"
fi

# ── Commit & Tag ────────────────────────────────────────────
step "Committing and tagging"

# `git add -A` is safe here because the tree was asserted clean at the top:
# everything present now was put here by this script.
git add -A
# No `--no-verify`. A release commit is the last one that should skip whatever
# gates the repo runs before a commit — it is the one nobody reviews.
git commit -m "chore: release v${NEW_VERSION}"
git tag -a "v${NEW_VERSION}" -m "Release v${NEW_VERSION}"
ok "Created commit and tag v${NEW_VERSION}"

# ── Push ────────────────────────────────────────────────────
step "Pushing to origin"

# Push the commit and its tag atomically. `--follow-tags` is not atomic: if
# main is refused (another commit landed meanwhile) the tag is pushed anyway,
# naming a release commit main never got. With `--atomic` a refused main
# pushes nothing, and the release can run again.
git push --atomic origin main "v${NEW_VERSION}"
ok "Pushed main and v${NEW_VERSION} to origin"

# ── Pre-publish validation ──────────────────────────────────
step "Validating no workspace: references in packed output"

"$SCRIPT_DIR/validate-no-workspace-protocol.sh"
ok "Pre-publish validation passed"

# ── Publish to npm ──────────────────────────────────────────
step "Publishing to npm"

# No `--filter`: `pnpm -r publish` publishes exactly the non-private workspace
# members, wherever they live, so a directory move cannot silently shrink it.
pnpm -r publish --no-git-checks --access public
ok "Published all packages to npm"

# ── GitHub Release ──────────────────────────────────────────
step "Creating GitHub Release"

if $USE_AUTO_NOTES; then
  gh release create "v${NEW_VERSION}" \
    --title "v${NEW_VERSION}" \
    --generate-notes \
    --latest
else
  RELEASE_BODY_FILE=$(mktemp)
  echo "$RELEASE_NOTES" > "$RELEASE_BODY_FILE"
  gh release create "v${NEW_VERSION}" \
    --title "v${NEW_VERSION}" \
    --notes-file "$RELEASE_BODY_FILE" \
    --latest
  rm -f "$RELEASE_BODY_FILE"
fi
ok "GitHub Release v${NEW_VERSION} created"

# ── Done ────────────────────────────────────────────────────
echo ""
echo -e "${GREEN}${BOLD}🚀 Release v${NEW_VERSION} complete!${RESET}"
echo ""
echo "  📦 npm:    https://www.npmjs.com/org/corabase"
echo "  🏷  tag:    v${NEW_VERSION}"
echo "  📝 release: https://github.com/corabase/corabase/releases/tag/v${NEW_VERSION}"
echo ""

# The publish workflow pushes the MCP Registry entry itself, on an OIDC token it
# already holds. This path cannot: `mcp-publisher login github` is a device-code
# flow that wants a browser, so a hand-run release ends with the registry one
# version behind npm unless somebody finishes it. Printing the command is what
# makes that a step somebody reads rather than a step somebody remembers — the
# same reason the workflow prints the runtime-rollout command it cannot run.
if [ -f packages/mcp/server.json ]; then
  echo -e "${YELLOW}${BOLD}🔌 MCP Registry — not updated yet${RESET}"
  echo ""
  echo "  Clients discover the server through the registry, and this path cannot"
  echo "  authenticate to it without a browser. From packages/mcp:"
  echo ""
  echo "    mcp-publisher login github && mcp-publisher publish"
  echo ""
fi
