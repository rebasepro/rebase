import type { AdminModeController } from "@corabase/app";

/**
 * Where a panel mode lives under the app's base path: the CMS at the base
 * path itself, the Studio at `<basePath>/s`. An admin mounted at `/admin`
 * has its CMS at `/admin` and its Studio at `/admin/s`; one mounted at the
 * root has them at `/` and `/s`.
 *
 * The one place this is spelled out, for the drawer's logo and mode switch,
 * the command palette and the route syncer.
 */
export function modePath(mode: AdminModeController["mode"], basePath: string | undefined): string {
    const trimmed = (basePath ?? "").replace(/^\/+|\/+$/g, "");
    const home = trimmed ? `/${trimmed}` : "/";
    if (mode === "studio") return trimmed ? `${home}/s` : "/s";
    return home;
}
