import { useEffect, useRef, useState } from "react";
import * as neatModule from "@firecms/neat";

interface NeatGradientConfig {
    ref: HTMLCanvasElement;
    [key: string]: unknown;
}

interface NeatGradientInstance {
    yOffset: number;
    colorBrightness: number;
    colorSaturation: number;
    cameraX: number;
    cameraY: number;
    cameraRotationX: number;
    cameraRotationY: number;
    cameraZoom: number;
    planeBend: number;
    planeTwist: number;
    horizontalPressure: number;
    verticalPressure: number;
    waveFrequencyX: number;
    waveFrequencyY: number;
    waveAmplitude: number;
    flowScale: number;
    flowDistortionA: number;
    flowDistortionB: number;
    colors: { color: string; enabled: boolean }[];
    textureSeed: number;
    destroy: () => void;
}

type NeatGradientCtor = new (config: NeatGradientConfig) => NeatGradientInstance;

/**
 * Find the constructor, wherever this build of the package put it.
 *
 * `@firecms/neat` publishes UMD and ESM, and which shape a bundler hands back
 * — and how many `default` wrappers it arrives under — varies with the bundler
 * and its interop setting. The three shapes seen in practice are the namespace
 * itself, `.default`, and `.default.default`. `tooling/videos` walks the same
 * three; if it ever stops being necessary, it stops being necessary in both
 * places at once.
 *
 * It is a *search*, not an assertion, and that is the point: a type describing
 * all three shapes at once is a claim about a module tsc can already see, and
 * it was wrong — the package's own types export `NeatGradient` at the top
 * level, so the declaration only type-checked by being laundered through
 * `unknown` first, which also discarded the check on the constructor's
 * signature. Here `typeof === "function"` is a fact established at runtime,
 * and returning `undefined` is a real outcome the caller already renders for.
 */
function findNeatGradient(mod: unknown): NeatGradientCtor | undefined {
    let level: unknown = mod;
    for (let depth = 0; depth < 3 && level && typeof level === "object"; depth++) {
        const candidate = (level as { NeatGradient?: unknown }).NeatGradient;
        // The one irreducible claim: a `function` is this constructor's
        // signature. Nothing observable at runtime can narrow further.
        if (typeof candidate === "function") return candidate as NeatGradientCtor;
        level = (level as { default?: unknown }).default;
    }
    return undefined;
}

const NeatGradient = findNeatGradient(neatModule);

const NEAT_BASE_CONFIG = {
    // A WebGL context flag, read once when the instance is built — Neat warns
    // and ignores it if set later. Off, every facet edge of the ribbon is a
    // staircase, which the subtle register hid under 0.55 opacity and the
    // loud one puts in plain view (Francesco, 2026-09-10: "some shapes are
    // visibly pixelated"). Multisampling on the default framebuffer; the cost
    // is fill rate on the four canvases the home page mounts, and the frames
    // still come in well under budget on a throttled phone.
    antialias: true,
    // Multisampling only covers the facet edges. The stripes and bars ACROSS
    // a facet are Neat's procedural texture, which `bitmap` (the default)
    // draws through Canvas2D into a fixed 1024px square and then magnifies
    // across a full-viewport ribbon — so every band edge is a coarse grid no
    // amount of MSAA touches. `baked` rasterises the same shapes analytically
    // on the GPU at a resolution derived from the canvas: exact edge
    // coverage, the same mipmapped texture afterwards, the same per-frame
    // cost. Needs WebGL2 and falls back to `bitmap` (with a console warning)
    // without it; does not do squiggles, and this config draws none. Landed in
    // @firecms/neat 1.0.3-canary.20260731173236, which is why the site is on
    // that build rather than 1.0.2.
    textureMode: "baked" as const,
    licenseKey: "NEAT-eyJkb21haW4iOiJyZWJhc2UucHJvIiwiZG9tYWlucyI6WyJyZWJhc2UucHJvIiwiY29yYWJhc2UuZGV2Il0sImVtYWlsIjoiZnJhbmNlc2NvQGZpcmVjbXMuY28iLCJpYXQiOjE3OTYyMDYyMzl9.W37dEHMA18cXsh4y-aWR5qX056WJU05jORS_PwKomQrrJ5xQrTA2U8_nyxVQSLUFvs_Hw4QkUrjTod6esf-Frg",
    // The ribbon on the dark ground: a deep blue and a navy for the mass,
    // azure and cyan for the light, and two warm colours, orange in broad
    // facets and yellow in the smallest shards. It is the light ground's
    // palette (HERO_LIGHT) taken down to night: the same cyan, azure, yellow
    // and orange, with deep blue where the light one has white and sky
    // (Francesco, 2026-11-29, having picked the light one: "something in
    // those same lines for dark mode, while staying dark").
    //
    // None of these is the primary, on purpose. They are chosen to sit with
    // `#0070F4`, which stays the colour of the button in front of the art:
    // the blues and cyan are its neighbours on the wheel and orange is its
    // complement ("the colors that you pick must be coherent with that
    // blue"). The orange has the slot coral used to have; coral itself is on
    // no ribbon, it is the colour of the ask (`ground-close`).
    colors: [
        { color: "#0B3FA8", enabled: true },
        { color: "#38BDF8", enabled: true },
        { color: "#36CCD6", enabled: true },
        { color: "#FFC600", enabled: true },
        { color: "#FF9A4D", enabled: true },
        { color: "#0A2A6E", enabled: true },
    ],
    speed: 0.22,
    horizontalPressure: 3,
    verticalPressure: 3,
    waveFrequencyX: 3,
    waveFrequencyY: 5,
    waveAmplitude: 9,
    shadows: 2,
    highlights: 6,
    colorBrightness: 0.25,
    colorSaturation: 1,
    wireframe: false,
    colorBlending: 4,
    backgroundColor: "#08090A",
    backgroundAlpha: 0,
    grainScale: 0,
    grainSparsity: 0,
    grainIntensity: 0,
    grainSpeed: 2.4,
    resolution: 0.05,
    yOffset: 0,
    yOffsetWaveMultiplier: 7.2,
    yOffsetColorMultiplier: 6.8,
    yOffsetFlowMultiplier: 7.7,
    flowDistortionA: 0.4,
    flowDistortionB: 2.4,
    flowScale: 1.8,
    flowEase: 0.94,
    flowEnabled: true,
    enableProceduralTexture: true,
    transparentTextureVoid: false,
    textureVoidLikelihood: 0.46,
    textureVoidWidthMin: 120,
    textureVoidWidthMax: 320,
    textureBandDensity: 0.12,
    textureColorBlending: 0,
    textureSeed: 478,
    textureEase: 0.86,
    proceduralBackgroundColor: "#08090A",
    textureShapeTriangles: 42,
    textureShapeCircles: 0,
    textureShapeBars: 18,
    textureShapeSquiggles: 0,
    domainWarpEnabled: false,
    domainWarpIntensity: 0,
    domainWarpScale: 3,
    vignetteIntensity: 0,
    vignetteRadius: 0.8,
    fresnelEnabled: false,
    fresnelPower: 2,
    fresnelIntensity: 0.5,
    fresnelColor: "#FFFFFF",
    iridescenceEnabled: false,
    iridescenceIntensity: 0.5,
    iridescenceSpeed: 1,
    bloomIntensity: 0,
    bloomThreshold: 0.7,
    chromaticAberration: 0,
    shapeType: "ribbon" as const,
    shapeRotationX: 0,
    shapeRotationY: 0,
    shapeRotationZ: 0,
    shapeAutoRotateSpeedX: 0,
    shapeAutoRotateSpeedY: 0,
    sphereRadius: 30,
    torusRadius: 15,
    torusTube: 5,
    cylinderRadius: 10,
    cylinderHeight: 40,
    planeBend: -0.7,
    planeTwist: 1,
    silhouetteFade: 0,
    cylinderFade: 0.08,
    // NOT 0. On a `shapeType: "ribbon"` — which this is — a `ribbonFade` of
    // exactly 0 draws nothing at all: the canvas comes back as a flat fill of
    // `backgroundColor`, with no error, no warning and no watermark. It sat at
    // 0 for as long as this file has existed, so every hero on the site was
    // rendering an empty canvas, and nothing looked broken because the canvas is
    // held at `opacity: 0.55` over a near-black page — "no gradient" and "a very
    // dim gradient" are the same picture. Found 2026-09-07 when the blog cards,
    // which are the same component at full opacity, came up black.
    ribbonFade: 0.08,
    flatShading: true,
    cameraLock: false,
    cameraX: 0,
    cameraY: -9.5,
    cameraZ: 0,
    cameraRotationX: 0.8310000000000001,
    cameraRotationY: 0.483,
    cameraRotationZ: 0,
    cameraZoom: 2.3,
};

// The ribbon's palettes on the dark ground. One shape, one motion, four
// sets of colour; `dawn` is NEAT_BASE_CONFIG's own and every page hero's
// default. The others are for a page or a film that wants its own light
// (Francesco, 2026-11-29, of six candidates drawn on the films: "i'm fine
// having different ones", keeping all but a violet set and an all-cool one).
// Every palette follows the rule `dawn` does: never the primary, only colours
// that sit with it (docs/design/BRAND.md §3.4).
//
// Six colours each, in Neat's slot order, which the textured ribbon reads as
// a role rather than a weight: slot 4 draws the smallest shards and slot 5
// the broad facets (it ignores `influence`). So each palette puts its accent
// in 4 and its widest colour in 5.
//
// `dawn` must equal NEAT_BASE_CONFIG.colors; tooling/videos' neat:config
// refuses to bake when they differ. Each has a light version below.
export const RIBBON_PALETTES = {
    // Deep blue and navy, azure and cyan, a yellow shard and broad orange.
    dawn: ["#0B3FA8", "#38BDF8", "#36CCD6", "#FFC600", "#FF9A4D", "#0A2A6E"],
    // Navy and deep teal under cyan, with near-white shards and pale cyan
    // facets: the brightest, and the coolest.
    ice: ["#0A2A6E", "#164E63", "#36CCD6", "#A5F3FC", "#E0F2FE", "#0B3FA8"],
    // Deep sea and teal with one warm thread: amber shards, deep blue facets.
    tide: ["#082F49", "#0E7490", "#36CCD6", "#FCD34D", "#0B3FA8", "#0F3D4C"],
    // Graphite with a cyan thread: barely colour. For a frame that has to
    // stay out of the way.
    graphite: ["#1F2937", "#374151", "#0E7490", "#36CCD6", "#111827", "#0B3FA8"],
    // The home page's own: the blue ribbon the site carried until 2026-11-29,
    // indigo, the primary, cyan, violet, broad coral and navy. Francesco asked
    // for it back on the home page ("i want the original one"), so it is the
    // one palette that breaks the never-the-primary rule, and only there.
    origin: ["#2E0EC7", "#0070F4", "#36CCD6", "#6D4AFF", "#FB5066", "#1E2B7A"],
} as const;
export type RibbonPalette = keyof typeof RIBBON_PALETTES;
const DEFAULT_PALETTE: RibbonPalette = "dawn";

// Each palette's daytime, for the light ground (Francesco: "apply the same
// principles to the light mode neat shapes"). A page keeps its palette in
// both themes, and the light version keeps the dark one's slot roles: the
// accent in 4 (smallest shards), the widest colour in 5 (broad facets). Navy
// and the deepest tones give way to white and sky, since on porcelain a dark
// broad facet is a hole, not a colour. `dawn`'s is Daylight (HERO_LIGHT);
// `origin`'s is the light ribbon the site carried alongside the blue one.
export const RIBBON_PALETTES_LIGHT: Record<RibbonPalette, readonly string[]> = {
    dawn: ["#36CCD6", "#7DD3FC", "#FFFFFF", "#FFC600", "#FF8A3D", "#38BDF8"],
    ice: ["#A5F3FC", "#7DD3FC", "#FFFFFF", "#E0F2FE", "#38BDF8", "#36CCD6"],
    tide: ["#67E8F9", "#2DD4BF", "#FFFFFF", "#FCD34D", "#0EA5E9", "#99F6E4"],
    graphite: ["#CBD5E1", "#64748B", "#FFFFFF", "#22D3EE", "#1E3A8A", "#E2E8F0"],
    origin: ["#0070F4", "#06B6D4", "#7C3AED", "#FB5066", "#60A5FA", "#FBBF24"],
};

function groundColors(palette: RibbonPalette, light: boolean): readonly string[] {
    return light ? RIBBON_PALETTES_LIGHT[palette] : RIBBON_PALETTES[palette];
}

function paletteColors(palette: RibbonPalette | readonly string[]) {
    const list = typeof palette === "string" ? RIBBON_PALETTES[palette] : palette;
    return list.map((color) => ({ color, enabled: true }));
}

// Mixing two palettes slot by slot during a navigation. In OKLab, not sRGB:
// orange to cyan through sRGB passes a muddy grey halfway, through OKLab it
// passes a clean mid-tone, so the ribbon never looks dimmed mid-flight.
type Lab = [number, number, number];
function hexToOklab(hex: string): Lab {
    const n = parseInt(hex.slice(1), 16);
    const lin = (c: number) => {
        const v = c / 255;
        return v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
    };
    const r = lin((n >> 16) & 255), g = lin((n >> 8) & 255), b = lin(n & 255);
    const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
    const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
    const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
    return [
        0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s,
        1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s,
        0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s,
    ];
}
function oklabToHex([L, A, B]: Lab): string {
    const l = Math.pow(L + 0.3963377774 * A + 0.2158037573 * B, 3);
    const m = Math.pow(L - 0.1055613458 * A - 0.0638541728 * B, 3);
    const s = Math.pow(L - 0.0894841775 * A - 1.291485548 * B, 3);
    const enc = (v: number) => {
        const c = v <= 0.0031308 ? 12.92 * v : 1.055 * Math.pow(v, 1 / 2.4) - 0.055;
        return Math.round(Math.min(1, Math.max(0, c)) * 255).toString(16).padStart(2, "0");
    };
    return "#" + enc(4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s)
        + enc(-1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s)
        + enc(-0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s);
}
function mixPalettes(from: readonly string[], to: readonly string[], k: number): string[] {
    return to.map((hex, i) => {
        const a = hexToOklab(from[i] ?? hex), b = hexToOklab(hex);
        return oklabToHex([a[0] + (b[0] - a[0]) * k, a[1] + (b[1] - a[1]) * k, a[2] + (b[2] - a[2]) * k]);
    });
}

/**
 * Which palette each page's hero is drawn in (Francesco, 2026-11-29: "apply
 * the different color schemas to the different heroes of the pages"). By
 * subject, so a reader moving between related pages stays in one light, and
 * the four top-level nav pages (Product, Developers, Cloud, Pricing) each get
 * a different one ("I want the main navigation items to be all different"):
 *
 *   Dawn      the product
 *   Ice       security, the database and where it runs
 *   Origin    the home page: the original blue ribbon
 *   Tide      the tools people work in, and who they are for
 *   Graphite  the developer surface, the comparisons and the company
 *
 * Keys are paths without the locale; a key ending in `*` is a prefix. A page
 * not listed is Dawn. docs/design/BRAND.md §5.2 carries the same table.
 */
const PAGE_PALETTES: Record<string, RibbonPalette> = {
    "/": "origin",
    "/product": "dawn",
    "/developers": "graphite",
    "/cli": "graphite",
    "/ui": "dawn",
    "/blog*": "dawn",
    "/security": "ice",
    "/rls-check": "ice",
    "/backend": "ice",
    "/sdk": "ice",
    "/cloud": "ice",
    "/europe": "ice",
    "/ai": "tide",
    "/cms": "tide",
    "/studio": "tide",
    "/pricing": "tide",
    "/agencies": "tide",
    "/startups": "tide",
    "/kit-digital": "tide",
    "/contact": "tide",
    "/compare": "graphite",
    "/alternatives*": "graphite",
    "/corabase-vs-*": "graphite",
    "/about": "graphite",
    "/manifesto": "graphite",
};

function paletteForPath(pathname: string): RibbonPalette {
    const key = pageKey(pathname);
    const exact = PAGE_PALETTES[key];
    if (exact) return exact;
    for (const [pattern, palette] of Object.entries(PAGE_PALETTES)) {
        if (pattern.endsWith("*") && key.startsWith(pattern.slice(0, -1))) return palette;
    }
    return DEFAULT_PALETTE;
}

/**
 * The palette a hero is drawn in: `data-neat-palette` on the hero's own
 * wrapper when a page sets one (read the way `data-neat-tone` is, so a
 * persisted canvas finds the new page's after a swap), else the page's entry
 * in PAGE_PALETTES. /brand sets the attribute and changes it in place, saying
 * so with a `neat:palette` event on the document.
 */
function declaredPalette(canvas: HTMLCanvasElement): RibbonPalette {
    const asked = canvas.closest<HTMLElement>("[data-neat-palette]")?.dataset.neatPalette;
    if (asked && asked in RIBBON_PALETTES) return asked as RibbonPalette;
    return paletteForPath(window.location.pathname);
}

// Neat frames a "ribbon" with an orthographic camera whose *vertical* extent is
// fixed: the horizontal half-width is `25 * aspect / zoom` while the canvas is
// landscape, but the moment it turns portrait the width stops following the
// aspect and pins at `25 * 1.05 / zoom`. See updateCamera() in @firecms/neat.
const RIBBON_HALF_SIZE = 25;
// The canvas shape the camera offsets below were composed against (a 600px-tall
// divider on a ~1440px desktop).
const REFERENCE_ASPECT = 2.4;

// How far a hero's ribbon is raised on a phone-shaped canvas, in camera units,
// and the shape that gets all of it. See `lift` in the component.
const PORTRAIT_LIFT = 5;
const PHONE_ASPECT = 0.46;

function frustumHalfWidth(aspect: number, zoom: number) {
    return (aspect >= 1 ? RIBBON_HALF_SIZE * aspect : RIBBON_HALF_SIZE * 1.05) / zoom;
}

// The two registers the site's gradient is drawn in.
//
// `subtle` is the wash every page hero has carried since the site was built:
// the colour dimmed to a quarter and the canvas held at 0.55 over the ground,
// so it lights the type without competing with it. `loud` is the blog's
// register — there the art *is* the picture — and the home hero's: full
// brightness, the saturation pushed past 1 because brightness alone washes the
// palette toward pastel orange, and the canvas at full opacity. In that
// register legibility is the page's job, not the gradient's: a scrim under the
// reading copy and a shadow under the headline, the way the blog does it.
//
// `resolution` is the same in both. It is mesh subdivision, and the base 0.05
// is what keeps the facets hard-edged and angular rather than smoothing the
// ribbon into curves; a register changes the light, never the shape.
//
// `lit` is every page hero since 2026-11-29, and the default. The old
// `subtle` hero dimmed the COLOUR to a quarter, which is what made it muddy:
// a hue at a quarter brightness is a different, dirtier hue. `lit` keeps the
// colour nearly whole and lets the page decide how much of it shows — the
// canvas a little under full opacity, and `.hero-glow`'s mask (global.css)
// taking it down to the ground under the reading copy. `subtle` and `loud`
// are kept as they were: the films read both (tooling/videos, neat:config).
const HERO_TONES = {
    subtle: { colorBrightness: 0.25, colorSaturation: 1, opacity: 0.55 },
    loud: { colorBrightness: 0.88, colorSaturation: 1.18, opacity: 0.96 },
    lit: { colorBrightness: 0.85, colorSaturation: 1.1, opacity: 0.9 },
} as const;
export type HeroTone = keyof typeof HERO_TONES;
const DEFAULT_TONE: HeroTone = "lit";

// Every hero's field since 2026-11-09, and the blog's artwork: the same instrument as the ribbon, played
// differently. Where the ribbon is faceted — hard flat-shaded triangles, a
// procedural texture of bars across them — this is a smooth plane: no texture,
// smooth shading, a fine mesh, the colours blended wide. Full brightness, on
// the brand's chroma (ultramarine, cobalt, cyan, a deep blue, coral), over an
// opaque page ground. The section fades it into the ground below the headline
// with a mask, so the art lights the top of the page and the reading copy sits
// on near-black.
//
// Its own config, not an override of NEAT_BASE_CONFIG: every field the ribbon
// tunes (camera, bend, twist, texture) would be wrong here, and Neat's own
// defaults are what this was composed against. It persists across navigations
// and is seated per page along its own travel — see GlowPose.
const GLOW_CONFIG = {
    antialias: true,
    licenseKey: NEAT_BASE_CONFIG.licenseKey,
    colors: [
        { color: "#2E0EC7", enabled: true },
        { color: "#0070F4", enabled: true },
        { color: "#36CCD6", enabled: true },
        { color: "#FB5066", enabled: true },
        { color: "#1B1A8A", enabled: true },
        { color: "#0B0C0E", enabled: false },
    ],
    speed: 1.05,
    horizontalPressure: 4,
    verticalPressure: 5,
    waveFrequencyX: 2.4,
    waveFrequencyY: 3.5,
    waveAmplitude: 5,
    shadows: 1,
    highlights: 4,
    colorBrightness: 0.94,
    colorSaturation: 1.04,
    wireframe: false,
    colorBlending: 9,
    backgroundColor: "#08090A",
    backgroundAlpha: 1,
    grainScale: 2,
    grainSparsity: 0,
    grainIntensity: 0.045,
    grainSpeed: 0.8,
    resolution: 1,
    yOffset: 0,
    flowEnabled: true,
    flowDistortionA: 0.6,
    flowDistortionB: 1.8,
    flowScale: 1.6,
    flowEase: 0.4,
    enableProceduralTexture: false,
    domainWarpEnabled: false,
    shapeType: "plane" as const,
    flatShading: false,
    // Zoomed in, so the colour comes in large calm patches rather than many
    // small ones (2026-11-10, chosen on the films: "i need bigger color
    // patches"). Magnifies the same waves; zooming in never shows the plane's
    // edge. tooling/videos reads this through neat:config.
    cameraZoom: 1.8,
};

// The same ribbon on the light ground: the same shape, the same seat, the
// same motion, in a palette of its own. Francesco, 2026-11-29, on a first
// pass that kept the dark ground's cobalt: "more cyans, whites, maybe
// yellows", and of its fade into the page, "feels cheap".
//
// Deep blue on porcelain has to stop before the headline, because dark ink
// does not read on it, and a picture that has to stop is a band with a fog
// line under it. So on light the ribbon is drawn in LIGHT colours, which
// dark ink reads on everywhere: cyan, a sky blue, white, an azure, and two
// warm ones, yellow and orange. None of them is the primary. They are
// chosen to sit with `#0070F4`, which stays the colour of the button in
// front of them: the cyans and light blues are its neighbours on the wheel,
// and orange is its complement, so the warm facets make the blue button
// look bluer (Francesco, 2026-11-29: "whites, cyans, yellows, maybe a touch
// of orange, or other blues … coherent with that blue"; of six candidates
// he picked this one). It can then run behind the headline exactly as the
// dark one does, and dissolve along a curve (`.hero-glow` in global.css)
// instead of along a line. The white facets are the point as much as the
// cyan: on a porcelain ground they read as cut paper.
//
// Orange takes the slot coral has on no ground; that slot draws broad
// facets, so the orange is a real part of the picture. Yellow sits in the
// fourth, which draws the smallest shards.
//
// Two things the ground forces rather than taste:
//
//  - The clear colour and the texture's void colour are BLACK at alpha 0,
//    not the page's porcelain. The canvas is premultiplied, and Neat writes
//    its background colour unmultiplied, so a light colour at alpha 0 is not
//    "transparent porcelain": it is added to whatever is behind it. On the
//    dark ground the old `#08090A` added nothing anyone could see; on the
//    light one `#f6f7f9` painted the whole hero white, with a seam where the
//    mask let go of it — the "light-mode washout" three commits chased with
//    brightness. Black at alpha 0 adds nothing, on any ground.
//  - No shadow pass: a shadowed facet of a pale colour is grey, and grey on
//    porcelain is dirt.
const HERO_LIGHT = {
    config: {
        colors: [
            { color: "#36CCD6", enabled: true },
            { color: "#7DD3FC", enabled: true },
            { color: "#FFFFFF", enabled: true },
            { color: "#FFC600", enabled: true },
            { color: "#FF8A3D", enabled: true },
            { color: "#38BDF8", enabled: true },
        ],
        backgroundColor: "#000000",
        backgroundAlpha: 0,
        proceduralBackgroundColor: "#000000",
        transparentTextureVoid: true,
        shadows: 0,
        highlights: 5,
    },
    colorBrightness: 1.05,
    colorSaturation: 1.2,
    opacity: 1,
} as const;

/** The light ground's palette as plain colours, for /brand's swatches. */
export const DAYLIGHT_PALETTE: readonly string[] = HERO_LIGHT.config.colors.map((c) => c.color);

/** What a hero is drawn with: the page's register, or the light ground's. */
function register(tone: HeroTone, light: boolean) {
    const { colorBrightness, colorSaturation, opacity } = light ? HERO_LIGHT : HERO_TONES[tone];
    return { colorBrightness, colorSaturation, opacity };
}

function toneColour(tone: HeroTone, light = false) {
    const { colorBrightness, colorSaturation } = register(tone, light);
    return { colorBrightness, colorSaturation };
}

const VARIANT_OVERRIDES: Record<string, Partial<any>> = {
    hero: {},
    a: {
        yOffset: 0,
        planeBend: 0.2,
        planeTwist: 0.8,
        cameraX: 25.5,
        cameraY: 10.5,
        cameraRotationX: 0.61,
        cameraRotationY: 0.483,
        cameraZoom: 2.05,
        speed: 0.2,
    },
    b: {
        yOffset: 0,
        planeBend: 0.2,
        planeTwist: 0.8,
        cameraX: -29.5,
        cameraY: 1.5,
        cameraRotationX: 0.61,
        cameraRotationY: 0.483,
        cameraZoom: 2.05,
        speed: 0.2,
    },
};

// ---------------------------------------------------------------------------
// Hero poses
// ---------------------------------------------------------------------------
// Every hero on the site is the same gradient seen from a different seat. The
// seat is a function of the page's path, not of chance: a page is framed the
// same way every time it is loaded, and moving between two pages is a move
// between two known points rather than a jump to a new random one — which is
// what lets the camera *travel* on navigation instead of cutting.
//
// This replaces a `Math.random()` jitter of +/-1.2 on cameraX and +/-0.8 on
// cameraY. Against a frustum half-width of ~26 units that was under 5% of the
// frame: not a variant, a wobble. The ranges below are the ones that still read
// as the same composition — cameraX past ~+/-10 walks the camera off the end of
// a ribbon that only spans +/-25, and every unit cameraY drops below ~-11.5
// lifts the ribbon further out of frame and leaves flat black under the
// headline. Measured on the four quadrants of the orbit, not guessed.
//
// The seats lie on a closed orbit rather than in a table keyed by path. A table
// has to be extended by hand every time a page is added, and goes stale
// silently when one is renamed; the orbit gives every path a seat by
// construction, and bounding each term bounds every seat on it.
const TAU = Math.PI * 2;

interface HeroPose {
    cameraX: number;
    cameraY: number;
    cameraRotationX: number;
    cameraRotationY: number;
    cameraZoom: number;
    // The ribbon's own shape, not just the seat it is viewed from. Writing either
    // of these rebuilds the mesh on the CPU rather than only marking the uniform
    // block dirty — measured at 0.038ms against a 16.7ms frame, so they tween per
    // frame alongside the camera like everything else.
    planeBend: number;
    planeTwist: number;
    // The base of the value the page scroll drives. `yOffset` feeds the wave,
    // colour and flow multipliers at once, so starting each page at a different
    // one puts every hero at a different point of the ribbon's own travel before
    // the reader has scrolled at all. Scroll adds to this rather than replacing it.
    yOffset: number;
    // Where the shader clock starts. Neat defaults this to the wall clock
    // (`minutes * 60 + seconds`), so the same page loaded a minute later opened
    // on a different moment of the animation — the largest part of the
    // "every page looks different" effect, and the part that was not reproducible.
    // Deriving it from the path makes a page look like itself on every load and
    // still gives neighbouring pages a different moment to open on.
    phase: number;
}

// The home page is not on the orbit. It keeps the composition the site was
// designed around, and only takes a fixed clock start in place of the
// wall-clock one, so it too looks like itself on every load. The one thing
// that moves with the register is `cameraY`: lowering it lifts the ribbon in
// the frame (about 46px per unit on a 1000px-tall viewport — the frustum's
// vertical half-extent is 25 / zoom units over half the canvas). In the loud
// register the art is meant to mass in the band above the headline, with the
// scrim's ground under the copy; in the subtle one it keeps the seat the site
// was designed around and runs behind the type.
function homePose(tone: HeroTone): Omit<HeroPose, "phase"> {
    return {
        cameraX: 0,
        cameraY: tone === "loud" ? -12 : tone === "lit" ? -10.6 : -9.5,
        cameraRotationX: 0.8310000000000001,
        cameraRotationY: 0.483,
        cameraZoom: 2.3,
        planeBend: -0.7,
        planeTwist: 1,
        yOffset: 0,
    };
}

// Each term rides the orbit at its own frequency and phase offset rather than all
// of them moving in lockstep with `t`: two pages that land near each other on the
// camera still separate on the twist, the bend or the scroll base.
function heroPose(t: number, isHome: boolean, tone: HeroTone): HeroPose {
    const phase = 3600 * t;
    if (isHome) return { ...homePose(tone), phase };
    return {
        // Deliberately the smallest term of the lot. Translating the camera
        // sideways slides the whole composition across the frame, which reads as
        // the page shifting rather than as a different view of it; the same
        // lateral variety comes from the yaw below, which turns the camera in
        // place instead of moving it.
        cameraX: 5 * Math.sin(TAU * t),
        cameraY: -9.5 + 2.8 * Math.cos(TAU * t),
        cameraRotationX: 0.831 + 0.18 * Math.sin(TAU * 2 * t),
        cameraRotationY: 0.483 + 0.15 * Math.cos(TAU * t),
        cameraZoom: 2.3 + 0.3 * Math.sin(TAU * t + 1),
        planeBend: -0.7 + 0.38 * Math.sin(TAU * t + 2.1),
        planeTwist: 1 + 0.3 * Math.cos(TAU * 2 * t + 0.7),
        yOffset: 100 * Math.sin(TAU * t + 3.4),
        phase,
    };
}

function poseForPath(pathname: string, tone: HeroTone): HeroPose {
    const key = pageKey(pathname);
    return heroPose(poseParamFor(key), key === "/", tone);
}

/**
 * A seat from an arbitrary key rather than from the URL.
 *
 * The blog index carries one canvas per post and they all sit at `/blog`, so
 * the pathname cannot separate them — every card would be framed identically,
 * which is the opposite of the point. Keying on the post's slug gives each card
 * its own seat, and gives it the *same* seat as that post's own page, where the
 * pathname derivation lands on the slug anyway.
 */
function poseForKey(key: string): HeroPose {
    return heroPose(poseParamFor(key), false, DEFAULT_TONE);
}

// The language is not part of a page's identity: /es/product and /product are
// the same page, and switching language must not move the camera.
const LOCALE_PREFIXES = new Set(["es", "de", "fr"]);

function pageKey(pathname: string) {
    const segments = pathname.split("/").filter(Boolean);
    if (segments.length > 0 && LOCALE_PREFIXES.has(segments[0])) segments.shift();
    return "/" + segments.join("/");
}

// FNV-1a. Any stable hash would do; this one spreads the short, near-identical
// paths this site has ("/product", "/pricing", "/security") around the orbit
// rather than clustering them at one seat.
function poseParamFor(pathname: string) {
    const key = pageKey(pathname);
    let h = 2166136261;
    for (let i = 0; i < key.length; i++) {
        h ^= key.charCodeAt(i);
        h = Math.imul(h, 16777619);
    }
    return (h >>> 0) / 4294967296;
}

// Long enough to read as the camera moving rather than the page cutting, short
// enough to be over before a reader has finished taking in the new headline.
const POSE_TWEEN_MS = 700;

// ---------------------------------------------------------------------------
// Glow seats
// ---------------------------------------------------------------------------
// The glow is a smooth plane with a fixed camera, so a seat on it is not a
// camera position: it is a point along the field's own travel. `yOffset` is
// the one value Neat lets a running instance change that moves the whole field
// at once — it feeds the wave, colour and flow multipliers together — so each
// page opens at its own offset, a navigation tweens from one to the next while
// the canvas persists (`transition:persist` in HeroBackdrop), and scroll adds to
// it, as it did for the ribbon. The home page keeps the offset the field was
// composed at.
// A page's seat displaces the waves and nothing else. The camera, zoom, bend
// and twist stay exactly as the home hero composed them, so every hero is the
// same field framed the same way — moving the camera between pages (tried
// 2026-11-10) brought the plane's edge into frame and made each hero look
// like a different picture. What changes is where the waves are: the offset
// along the field's travel, how hard they are pushed (pressures), how tight
// they run (frequencies, amplitude) and how the flow bends them, each term on
// its own frequency of the orbit and inside a range that keeps the shapes the
// home hero has.
interface GlowPose {
    yOffset: number;
    cameraX: number;
    cameraY: number;
    cameraZoom: number;
    cameraRotationX: number;
    cameraRotationY: number;
    planeBend: number;
    planeTwist: number;
    horizontalPressure: number;
    verticalPressure: number;
    waveFrequencyX: number;
    waveFrequencyY: number;
    waveAmplitude: number;
    flowScale: number;
    flowDistortionA: number;
    flowDistortionB: number;
    // Where the shader clock starts; read once, at compile. See HeroPose.phase.
    phase: number;
}

// The field is soft and wide; a slower move than the ribbon's camera reads as
// the light shifting rather than the picture changing.
const GLOW_TWEEN_MS = 1400;
// How far along the field's travel a page's seat can sit, either side of the
// home hero's. tooling/videos reads this (pnpm neat:config): the films turn
// between scenes on the same travel.
const GLOW_TRAVEL = 1600;
// Scroll displaces the waves too, a little faster than the ribbon's 0.3.
const GLOW_SCROLL_RATE = 0.45;

// The home page keeps the field it was composed in: GLOW_CONFIG, camera at rest.
function glowHomePose(): Omit<GlowPose, "phase"> {
    return {
        yOffset: 0,
        cameraX: 0,
        cameraY: 0,
        cameraZoom: GLOW_CONFIG.cameraZoom,
        cameraRotationX: 0,
        cameraRotationY: 0,
        planeBend: 0,
        planeTwist: 0,
        horizontalPressure: GLOW_CONFIG.horizontalPressure,
        verticalPressure: GLOW_CONFIG.verticalPressure,
        waveFrequencyX: GLOW_CONFIG.waveFrequencyX,
        waveFrequencyY: GLOW_CONFIG.waveFrequencyY,
        waveAmplitude: GLOW_CONFIG.waveAmplitude,
        flowScale: GLOW_CONFIG.flowScale,
        flowDistortionA: GLOW_CONFIG.flowDistortionA,
        flowDistortionB: GLOW_CONFIG.flowDistortionB,
    };
}

function glowPoseForPath(pathname: string): GlowPose {
    const key = pageKey(pathname);
    const t = poseParamFor(key);
    const phase = 3600 * t;
    const home = glowHomePose();
    if (key === "/") return { ...home, phase };
    const wave = (f: number, o: number) => Math.sin(TAU * f * t + o);
    return {
        ...home,
        yOffset: GLOW_TRAVEL * wave(1, 3.4),
        horizontalPressure: home.horizontalPressure + 0.35 * wave(1, 4.2),
        verticalPressure: home.verticalPressure + 0.4 * wave(2, 5.1),
        waveFrequencyX: home.waveFrequencyX + 0.15 * wave(3, 1.3),
        waveFrequencyY: home.waveFrequencyY + 0.2 * wave(1, 3.7),
        waveAmplitude: home.waveAmplitude + 0.5 * wave(2, 2.9),
        flowScale: home.flowScale + 0.15 * wave(1, 5.6),
        flowDistortionA: home.flowDistortionA + 0.1 * wave(3, 0.2),
        flowDistortionB: home.flowDistortionB + 0.2 * wave(2, 4.4),
        phase,
    };
}

function lerpGlowPose(from: GlowPose, to: GlowPose, k: number): GlowPose {
    const out = { ...to };
    for (const key of Object.keys(to) as (keyof GlowPose)[]) {
        if (key === "phase") continue;
        out[key] = from[key] + (to[key] - from[key]) * k;
    }
    return out;
}

function easeInOutCubic(k: number) {
    return k < 0.5 ? 4 * k * k * k : 1 - Math.pow(-2 * k + 2, 3) / 2;
}

function lerpPose(from: HeroPose, to: HeroPose, k: number): HeroPose {
    const mix = (a: number, b: number) => a + (b - a) * k;
    return {
        cameraX: mix(from.cameraX, to.cameraX),
        cameraY: mix(from.cameraY, to.cameraY),
        cameraRotationX: mix(from.cameraRotationX, to.cameraRotationX),
        cameraRotationY: mix(from.cameraRotationY, to.cameraRotationY),
        cameraZoom: mix(from.cameraZoom, to.cameraZoom),
        planeBend: mix(from.planeBend, to.planeBend),
        planeTwist: mix(from.planeTwist, to.planeTwist),
        yOffset: mix(from.yOffset, to.yOffset),
        phase: to.phase,
    };
}

// How long the page must be still before a gradient is allowed to compile.
const SCROLL_QUIET_MS = 250;

// One listener for the page, not one per instance: the home page mounts six of
// these. `lastScrollAt` starts at 0 so a fresh load reads as "settled" and the
// hero gradient still starts immediately.
let lastScrollAt = 0;
let watchingScroll = false;

function watchScroll() {
    if (watchingScroll || typeof window === "undefined") return;
    watchingScroll = true;
    window.addEventListener("scroll", () => { lastScrollAt = performance.now(); }, { passive: true });
}

function msSinceScroll() {
    return performance.now() - lastScrollAt;
}

// Compiles are serialised across instances. The three hero gradients all become
// eligible in the same tick, and three synchronous compiles that share one task
// are one ~700ms block rather than three separate ones — the browser gets no
// frame in between, so it reads as a single freeze. The lock is released from a
// later task so the next gradient always starts with a clean slate.
let compiling = false;

function takeCompileSlot(): boolean {
    if (compiling) return false;
    compiling = true;
    return true;
}

function releaseCompileSlot() {
    setTimeout(() => { compiling = false; }, 0);
}

// Without a GPU, WebGL is rasterised on the CPU and the main thread waits on it
// every frame. On SwiftShader the home hero became a long task per frame, back
// to back for as long as the page stayed open (60ms a frame for one canvas,
// 120-160ms for the control arm's two, under a 4x CPU throttle), and the first
// frames alone — the texture bake — held the main thread for 300-600ms on an
// M2 Pro. PageSpeed Insights' HeadlessChromium renders this way: it measured
// the home page at 26,280ms of total blocking time, a 13.5s speed index and a
// score of 60, all of it this animation. A still frame is no escape, since
// building one is that same bake. So a software renderer gets no gradient —
// the page a browser without WebGL already gets.
//
// `failIfMajorPerformanceCaveat` is the platform's own answer, but Chrome only
// honours it when the GPU is disabled outright: a headless Chrome that picked
// SwiftShader still hands back a context. The renderer string covers that.
//
// The probe runs in a worker, on an OffscreenCanvas, because asking is itself
// the expensive part: the page's first WebGL context is where the GPU process
// sets WebGL up, and on SwiftShader that one `getContext` call held the main
// thread for 2.5-3s. On a GPU the same first call took up to 630ms cold, which
// the probe now pays off the main thread before Neat asks for its own context.
// A browser that cannot run the probe (no workers, or no WebGL on an
// OffscreenCanvas inside one) answers "unknown", and the gradient is built as
// before. Decided once per page.
type RendererVerdict = "hardware" | "software" | "unknown";

const RENDERER_PROBE = `
const context = (type, options) => {
    try { return new OffscreenCanvas(1, 1).getContext(type, options); } catch (e) { return null; }
};
const strict = { failIfMajorPerformanceCaveat: true };
const fast = context("webgl2", strict) || context("webgl", strict);
const gl = fast || context("webgl2") || context("webgl");
let verdict = "unknown";
if (gl) {
    const info = gl.getExtension("WEBGL_debug_renderer_info");
    const renderer = String(gl.getParameter(info ? info.UNMASKED_RENDERER_WEBGL : gl.RENDERER));
    verdict = !fast || /swiftshader|llvmpipe|softpipe|software|basic render/i.test(renderer) ? "software" : "hardware";
    const lose = gl.getExtension("WEBGL_lose_context");
    if (lose) lose.loseContext();
}
postMessage(verdict);
`;

let rendererVerdict: RendererVerdict | "pending" | undefined;

function probeRenderer(): RendererVerdict | "pending" {
    if (rendererVerdict !== undefined) return rendererVerdict;
    rendererVerdict = "pending";
    try {
        const url = URL.createObjectURL(new Blob([RENDERER_PROBE], { type: "text/javascript" }));
        const worker = new Worker(url);
        const settle = (verdict: RendererVerdict) => {
            rendererVerdict = verdict;
            worker.terminate();
            URL.revokeObjectURL(url);
        };
        worker.onmessage = (event: MessageEvent<unknown>) => {
            const verdict = event.data;
            settle(verdict === "hardware" || verdict === "software" ? verdict : "unknown");
        };
        worker.onerror = () => settle("unknown");
    } catch {
        rendererVerdict = "unknown";
    }
    return rendererVerdict;
}

/**
 * Which register a hero is drawn in — see {@link HERO_TONES} — is declared on
 * the element that WRAPS the island, not as a prop:
 *
 *   <div data-neat-tone="loud">                      the page's own register
 *   <div data-neat-tone-experiment="hero-register">  an A/B assignment on <html>
 *                                                    outranks it, when one exists
 *
 * Because the hero canvas persists across client-side navigations, the page
 * it lands on is the one that has to say which register it wants, and the
 * wrapper is that page's element while the island is the previous page's.
 * Reading the wrapper on `astro:after-swap` needs no prop to be handed over
 * and nothing to re-render; the colour then tweens on the live instance,
 * alongside the camera. Absent both, the register is `lit`.
 */
function declaredTone(canvas: HTMLCanvasElement): HeroTone {
    const declared = canvas.closest<HTMLElement>("[data-neat-tone], [data-neat-tone-experiment]");
    const experiment = declared?.dataset.neatToneExperiment;
    if (experiment) {
        const assigned = document.documentElement.getAttribute("data-ab-" + experiment);
        if (assigned && assigned in HERO_TONES) return assigned as HeroTone;
    }
    const tone = declared?.dataset.neatTone;
    return tone && tone in HERO_TONES ? (tone as HeroTone) : DEFAULT_TONE;
}

export function NeatBackground({
    variant = "hero",
    tone: toneProp,
    poseKey
}: {
    variant?: "hero" | "a" | "b" | "card" | "glow";
    /** Explicit register override (`loud` or `subtle`); falls back to `[data-hero-tone]`. */
    tone?: HeroTone;
    /** Overrides the pathname as the seat's identity: a blog card passes its post's path. */
    poseKey?: string;
}) {
    const canvasRef = useRef<HTMLCanvasElement>(null);
    const [isLight, setIsLight] = useState<boolean>(() =>
        typeof document !== "undefined" && document.documentElement.getAttribute("data-theme") === "light"
    );

    useEffect(() => {
        if (typeof document === "undefined") return;
        const read = () => setIsLight(document.documentElement.getAttribute("data-theme") === "light");
        read();
        const obs = new MutationObserver(read);
        obs.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
        return () => obs.disconnect();
    }, []);

    useEffect(() => {
        if (!canvasRef.current) return;

        // Respect users who prefer reduced motion. This used to skip the gradient
        // outright, which is a bigger concession than the preference asks for and
        // costs more than it looks: iOS Safari reports `reduce` for the whole of
        // Low Power Mode, so a phone on a low battery lost every gradient on the
        // page and got flat black in their place. Keep the art, drop the motion —
        // speed 0 freezes the shader clock, so it renders as a still image.
        const prefersReducedMotion =
            typeof window !== "undefined" &&
            window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;

        const isHero = variant === "hero";
        const usesPose = isHero;
        const resolvedTone: HeroTone = toneProp ?? declaredTone(canvasRef.current);
        const lightHero = isHero && isLight;
        const config = {
            ...NEAT_BASE_CONFIG,
            ...(VARIANT_OVERRIDES[variant] ?? {}),
            ...(lightHero ? HERO_LIGHT.config : {}),
            ...(isHero ? toneColour(resolvedTone, lightHero) : {}),
        };
        if (prefersReducedMotion) config.speed = 0;
        // The heroes' smooth field: its own config and a fixed camera, seated
        // along its travel by page and scroll. See GLOW_CONFIG and GlowPose.
        //
        // Blog artwork (`card`) is the same field, held still on the seat its
        // post's own hero opens on: `poseKey` is that post's path, so the card on
        // /blog and the page it opens show the same light. A card neither
        // persists nor follows the scroll.
        const isCard = variant === "card";
        const isGlow = variant === "glow" || isCard;
        const seatPath = () => poseKey ?? window.location.pathname;
        let glowPose = glowPoseForPath(seatPath());
        const glowConfig = { ...GLOW_CONFIG, speed: prefersReducedMotion ? 0 : GLOW_CONFIG.speed };

        let neat: NeatGradientInstance | undefined;
        let scrollHandler: (() => void) | null = null;
        let cancelled = false;

        const dividerBaseOffset = config.yOffset ?? 0;
        const canvas = canvasRef.current;

        // Neat sizes its drawing buffer from the canvas's CSS box, in CSS
        // pixels, and its ResizeObserver pins it there: there is no
        // pixel-ratio option, and a buffer set larger by hand is put back at
        // the first resize. So on a 2x display every facet edge is drawn at
        // half resolution and upscaled — which the subtle register hid under
        // 0.55 opacity and the loud one shows plainly (Francesco, 2026-09-10:
        // "some shapes are visibly pixelated"). The way round it that survives
        // Neat's own resize is to give the canvas a CSS box `s` times larger
        // and scale it back down with a transform: the buffer follows the box,
        // the box follows the pixel ratio. The aspect is unchanged, so the
        // camera frames exactly as before and `measureFraming` reads the same
        // ratio. Capped at 2 — a 3x phone gets 4x the fragments rather than
        // 9x, and cannot show the difference anyway. Hero and card only: the
        // dividers stay in the subtle register, where 1x is invisible and
        // fill rate is better spent.
        const applyRenderScale = () => {
            if (!usesPose) return;
            const s = Math.min(2, Math.max(1, window.devicePixelRatio || 1));
            const box = `${100 * s}%`;
            canvas.style.width = box;
            if (isHero) {
                canvas.style.height = `${100 * s}vh`;
                canvas.style.minHeight = box;
            } else {
                canvas.style.height = box;
            }
            canvas.style.transform = s === 1 ? "" : `scale(${1 / s})`;
            canvas.style.transformOrigin = "0 0";
        };
        applyRenderScale();

        // The hero is the only variant that persists across a client-side
        // navigation (`transition:persist` at the call sites), so it is the only
        // one whose pose can change while the instance is alive.
        // The register is read at the same three moments as the pose: compile,
        // swap, and — for the A/B dev panel, which flips the assignment on
        // <html> in place — whenever that attribute changes.
        let tone: HeroTone = isHero ? resolvedTone : DEFAULT_TONE;
        let palette: RibbonPalette = DEFAULT_PALETTE;
        // The colours on the ribbon right now, which mid-tween are neither
        // palette: a second navigation picks up from here, as the pose does.
        let liveColors: readonly string[] = RIBBON_PALETTES[DEFAULT_PALETTE];
        let paletteRaf = 0;
        const writeColors = (colors: readonly string[]) => {
            if (!neat) return;
            liveColors = colors;
            neat.colors = paletteColors(colors);
            // The procedural texture is baked with the palette in it, and the
            // `colors` setter only refreshes the uniforms (Neat 1.1.0), so the
            // ribbon kept its old facets. A texture field marks the texture for
            // a rebake on the next frame; writing the seed away and back does
            // that and leaves the pattern exactly as it was. The bake is one
            // GPU pass, cheap enough to repeat on every frame of a tween.
            const seed = neat.textureSeed;
            neat.textureSeed = seed + 1;
            neat.textureSeed = seed;
        };
        // A palette change travels with the camera (Francesco: "make sure the
        // color animate between page change, just like the shape"): each slot
        // mixes from what is showing to the new palette on the pose's length,
        // curve and clock, so colour and shape arrive together. The facets keep
        // their places; only their colour moves. On the light ground the same
        // happens between the palettes' light versions.
        const applyPalette = () => {
            if (!neat || !isHero) return;
            const next = declaredPalette(canvas);
            if (next === palette) return;
            palette = next;
            cancelAnimationFrame(paletteRaf);
            const to = groundColors(next, lightHero);
            // Not skipped under reduced motion: a colour cross-fade moves
            // nothing, and without it a reader with the preference on (Windows'
            // "Animation effects" off sends it) saw every page change as a cut
            // (Francesco, 2026-11-29: "yes, keep the fade"). The camera travels
            // with it (see onAfterSwap); only the ambient flow holds still.
            const from = liveColors;
            let startedAt = 0;
            const step = () => {
                if (!neat) return;
                // Clocked from the first frame granted, for the reason in goToPose.
                if (startedAt === 0) startedAt = performance.now();
                const k = Math.min(1, (performance.now() - startedAt) / POSE_TWEEN_MS);
                writeColors(k < 1 ? mixPalettes(from, to, easeInOutCubic(k)) : to);
                if (k < 1) paletteRaf = requestAnimationFrame(step);
            };
            paletteRaf = requestAnimationFrame(step);
        };
        let pose = poseKey ? poseForKey(poseKey) : poseForPath(window.location.pathname, tone);

        // The camera offsets above are composed for a wide canvas. On a phone the
        // frustum is less than half as wide, so the same offset lands the camera
        // near — or past — the end of a ribbon that only spans +/-25, and the
        // gradient renders as a black band with a sliver of art in one corner.
        // Re-express the offset as a fraction of the frustum we actually get.
        // Never scale it up: at or above the reference aspect this is a no-op, so
        // wide screens keep their composition.
        //
        // The zoom cancels out of that ratio — both half-widths divide by it — so
        // framing depends only on the canvas shape. It is measured on resize and
        // at compile time, never per frame: `clientWidth` forces a layout, and a
        // tween that read it every frame would pay for one on each.
        //
        // A portrait canvas has a second problem, and `lift` is its answer. The
        // camera's vertical extent is fixed, so the ribbon keeps its place down
        // the frame while the frame grows taller around it: on a phone it sat
        // in the middle of the hero, behind the reading copy, with flat ground
        // above it where the art belongs. Lowering cameraY raises the ribbon
        // (see homePose), so a portrait canvas is seated lower by up to
        // PORTRAIT_LIFT units — none at square, all of it at a phone's 9:19.5 —
        // which puts the art back behind the bar and the badge.
        let framing = 1;
        let lift = 0;
        const measureFraming = () => {
            const aspect = canvas.clientWidth / canvas.clientHeight;
            if (!Number.isFinite(aspect) || aspect <= 0) return;
            lift = PORTRAIT_LIFT * Math.min(1, Math.max(0, (1 - aspect) / (1 - PHONE_ASPECT)));
            framing = Math.min(
                1,
                frustumHalfWidth(aspect, 1) / frustumHalfWidth(REFERENCE_ASPECT, 1),
            );
        };

        // Neat regenerates its uniforms from these on the next frame — cameraX/Y
        // and the rotations only mark the uniform block dirty, and cameraZoom
        // recomputes an orthographic matrix. `planeBend`/`planeTwist` are the
        // expensive pair, rebuilding the ribbon mesh on the CPU on every write;
        // measured at 0.038ms each against a 16.7ms frame, which is cheap enough
        // to tween rather than snap.
        const writePose = (p: HeroPose) => {
            if (!neat) return;
            neat.cameraX = p.cameraX * framing;
            neat.cameraY = p.cameraY - lift;
            neat.cameraRotationX = p.cameraRotationX;
            neat.cameraRotationY = p.cameraRotationY;
            neat.cameraZoom = p.cameraZoom;
            neat.planeBend = p.planeBend;
            neat.planeTwist = p.planeTwist;
            // The pose supplies the base and the scroll adds to it, so the two
            // cannot fight: a tween landing mid-scroll keeps the reader's depth.
            neat.yOffset = p.yOffset + window.scrollY * 0.3;
        };

        let poseRaf = 0;
        const goToPose = (next: HeroPose, animate: boolean) => {
            cancelAnimationFrame(poseRaf);
            measureFraming();
            if (!animate || !neat) {
                pose = next;
                writePose(next);
                return;
            }
            // `from` is where the camera actually is, not where the last tween was
            // aiming: a reader who clicks through three pages in a second must
            // pick up each new leg from mid-flight, not snap back to the seat the
            // interrupted tween had been heading for.
            const from = pose;
            let startedAt = 0;
            const step = () => {
                // Timed from the first frame we are actually granted, not from the
                // moment the pose changed. requestAnimationFrame is suspended while
                // the document is hidden and while the browser runs the view
                // transition over the swap — the gap is routinely longer than the
                // tween itself, so a tween clocked from the swap would find its
                // whole duration already spent and land in one frame. That is a cut,
                // and a cut is exactly what this is here to avoid.
                if (startedAt === 0) startedAt = performance.now();
                const k = Math.min(1, (performance.now() - startedAt) / POSE_TWEEN_MS);
                pose = lerpPose(from, next, easeInOutCubic(k));
                writePose(pose);
                if (k < 1) poseRaf = requestAnimationFrame(step);
            };
            poseRaf = requestAnimationFrame(step);
        };

        // The glow's seat, written and travelled the way the ribbon's pose is:
        // the page supplies the base, scroll adds to it, and a navigation tweens
        // from wherever the field is now (clocked from the first frame granted,
        // for the reason given in goToPose).
        const writeGlow = (p: GlowPose) => {
            if (!neat) return;
            const y = isCard ? 0 : window.scrollY;
            neat.yOffset = p.yOffset + y * GLOW_SCROLL_RATE;
            neat.cameraX = p.cameraX;
            neat.cameraY = p.cameraY;
            neat.cameraZoom = p.cameraZoom;
            neat.cameraRotationX = p.cameraRotationX;
            neat.cameraRotationY = p.cameraRotationY;
            neat.planeBend = p.planeBend;
            neat.planeTwist = p.planeTwist;
            neat.horizontalPressure = p.horizontalPressure;
            neat.verticalPressure = p.verticalPressure;
            neat.waveFrequencyX = p.waveFrequencyX;
            neat.waveFrequencyY = p.waveFrequencyY;
            neat.waveAmplitude = p.waveAmplitude;
            neat.flowScale = p.flowScale;
            neat.flowDistortionA = p.flowDistortionA;
            neat.flowDistortionB = p.flowDistortionB;
        };
        const goToGlowPose = (next: GlowPose, animate: boolean) => {
            cancelAnimationFrame(poseRaf);
            if (!animate || !neat) {
                glowPose = next;
                writeGlow(next);
                return;
            }
            const from = glowPose;
            let startedAt = 0;
            const step = () => {
                if (startedAt === 0) startedAt = performance.now();
                const k = Math.min(1, (performance.now() - startedAt) / GLOW_TWEEN_MS);
                glowPose = lerpGlowPose(from, next, easeInOutCubic(k));
                writeGlow(glowPose);
                if (k < 1) poseRaf = requestAnimationFrame(step);
            };
            poseRaf = requestAnimationFrame(step);
        };

        // The register, applied the way the pose is. Opacity is written on the
        // canvas and rides the CSS transition declared on it; brightness and
        // saturation are live uniforms on the instance (accessors that mark the
        // uniform block dirty) and tween per frame on the pose's clock. The
        // canvas is the single writer of its own opacity — the JSX below sets
        // the subtle value once and never changes it, so a re-render cannot
        // fight this.
        let toneRaf = 0;
        const applyTone = (next: HeroTone, animate: boolean) => {
            cancelAnimationFrame(toneRaf);
            tone = next;
            canvas.style.opacity = String(register(next, lightHero).opacity);
            if (!neat) return;
            const target = toneColour(next, lightHero);
            if (!animate) {
                neat.colorBrightness = target.colorBrightness;
                neat.colorSaturation = target.colorSaturation;
                return;
            }
            const from = { colorBrightness: neat.colorBrightness, colorSaturation: neat.colorSaturation };
            let startedAt = 0;
            const step = () => {
                if (!neat) return;
                if (startedAt === 0) startedAt = performance.now();
                const k = easeInOutCubic(Math.min(1, (performance.now() - startedAt) / POSE_TWEEN_MS));
                neat.colorBrightness = from.colorBrightness + (target.colorBrightness - from.colorBrightness) * k;
                neat.colorSaturation = from.colorSaturation + (target.colorSaturation - from.colorSaturation) * k;
                if (k < 1) toneRaf = requestAnimationFrame(step);
            };
            toneRaf = requestAnimationFrame(step);
        };

        // Compiling the shaders costs 600-1000ms of main thread on a throttled
        // phone. Astro's `client:idle` schedules this for the first idle moment,
        // which is precisely the gap where the hero headline is trying to paint —
        // it pushed LCP from ~2.3s to ~3.8s whenever the two collided. Nothing
        // here is content, so let the page finish loading first, then take an
        // idle slot.
        const startGradient = () => {
            if (cancelled || !NeatGradient) return;

            if (usesPose) {
                // Read the pose at compile time, not at mount: a reader can navigate
                // away before the gradient is eligible, and the seat that matters is
                // the one for the page they are on now. The register likewise.
                measureFraming();
                if (isHero) {
                    palette = declaredPalette(canvas);
                    liveColors = groundColors(palette, lightHero);
                    config.colors = paletteColors(liveColors);
                    tone = toneProp ?? declaredTone(canvas);
                    pose = poseKey ? poseForKey(poseKey) : poseForPath(window.location.pathname, tone);
                    Object.assign(config, toneColour(tone, lightHero));
                    canvas.style.opacity = String(register(tone, lightHero).opacity);
                }
                Object.assign(config, {
                    cameraX: pose.cameraX * framing,
                    cameraY: pose.cameraY - lift,
                    cameraRotationX: pose.cameraRotationX,
                    cameraRotationY: pose.cameraRotationY,
                    cameraZoom: pose.cameraZoom,
                    planeBend: pose.planeBend,
                    planeTwist: pose.planeTwist,
                    yOffset: pose.yOffset,
                    seed: pose.phase,
                });
            } else if (!isGlow) {
                measureFraming();
                config.cameraX = (config.cameraX ?? 0) * framing;
            }

            if (isGlow) {
                // Like the hero, the seat is the one for the page the reader is
                // on when the gradient compiles, not the one it mounted on.
                glowPose = glowPoseForPath(seatPath());
                Object.assign(glowConfig, {
                    yOffset: glowPose.yOffset + (isCard ? 0 : window.scrollY * GLOW_SCROLL_RATE),
                    seed: glowPose.phase,
                });
            }

            neat = new NeatGradient({
                ref: canvas,
                ...(isGlow ? glowConfig : config),
            });
            // The whole seat, not just the offset the constructor took.
            if (isGlow) writeGlow(glowPose);
            // A painted glow is what the header reads to draw light ink over the
            // hero (global.css, "The bar over the hero"). On the canvas, not on
            // <html>: the canvas persists across navigations and keeps the mark,
            // while a swap strips <html>'s attributes. A browser that never gets
            // a gradient never gets the mark, and the bar keeps the page's ink.
            if (variant === "glow" || (isHero && tone === "loud" && !lightHero)) {
                canvas.setAttribute("data-painted", "");
            } else {
                canvas.removeAttribute("data-painted");
            }
            scrollHandler?.();
        };

        // Building the gradient is one synchronous 300-450ms block, and an idle
        // callback does not make that safe: a callback that overruns its deadline
        // is not preempted, so taking an idle slot between two wheel events still
        // costs the same twenty dropped frames. The divider variants mount on
        // `client:visible`, which means they hydrate *while the page is moving* by
        // construction — precisely when that block is most visible, and why the
        // page stuttered every time a divider came into view.
        //
        // So wait for the scroll to stop rather than for the main thread to look
        // free. The gradients are decorative and `aria-hidden`; arriving a quarter
        // second after the page settles costs nothing. If the reader never stops,
        // the gradient never compiles, which is the right answer too — someone
        // travelling to the footer is not looking at a background.
        // `client:visible` hydrates a divider once and never revisits the decision,
        // so a reader who scrolls straight past every divider to the footer arrives
        // with six gradients all waiting for the same quiet moment — and pays for
        // five they cannot see. Re-check at compile time instead: only build the
        // ones still near the viewport, and let the rest keep waiting until the
        // reader comes back to them.
        const NEAR_VIEWPORT_PX = 600;
        const nearViewport = () => {
            const r = canvas.getBoundingClientRect();
            // A canvas inside a `display: none` variant container measures 0x0
            // at the origin, which the test below would call "in view". It is
            // not; it is the losing arm of an experiment, and compiling it would
            // spend a second of main thread on a picture nobody can see. Keep
            // polling instead — the dev panel can flip it visible at any time.
            if (r.width === 0 || r.height === 0) return false;
            return r.bottom > -NEAR_VIEWPORT_PX && r.top < window.innerHeight + NEAR_VIEWPORT_PX;
        };

        let settleTimer: ReturnType<typeof setTimeout> | undefined;
        const startWhenSettled = () => {
            if (cancelled) return;
            // The verdict arrives from a worker; until it does, keep polling.
            // A software renderer never builds a gradient at all.
            const renderer = probeRenderer();
            if (renderer === "pending") {
                settleTimer = setTimeout(startWhenSettled, 50);
                return;
            }
            if (renderer === "software") return;
            const quietFor = msSinceScroll();
            if (quietFor < SCROLL_QUIET_MS) {
                settleTimer = setTimeout(startWhenSettled, SCROLL_QUIET_MS - quietFor);
                return;
            }
            if (!nearViewport()) {
                // Off-screen: nothing to show yet. This poll stops for good once the
                // gradient compiles, so it costs one layout read per idle instance.
                settleTimer = setTimeout(startWhenSettled, 250);
                return;
            }
            if (!takeCompileSlot()) {
                // Another gradient holds the slot; come back for the next one.
                settleTimer = setTimeout(startWhenSettled, 32);
                return;
            }
            try {
                startGradient();
            } finally {
                releaseCompileSlot();
            }
        };

        const scheduleGradient = () => {
            if (cancelled) return;
            watchScroll();
            // Start the probe now, so it runs while this waits for an idle slot.
            probeRenderer();
            if ("requestIdleCallback" in window) {
                requestIdleCallback(startWhenSettled, { timeout: 2000 });
            } else {
                setTimeout(startWhenSettled, 200);
            }
        };

        if (document.readyState === "complete") {
            scheduleGradient();
        } else {
            addEventListener("load", scheduleGradient, { once: true });
        }

        // A resize changes the frustum, and with it how much of the pose's offset
        // the canvas can actually afford. Re-seat rather than rebuild: the offset
        // is the only thing `framing` feeds, and it is live-settable. This also
        // covers a device rotation, which used to destroy and recompile the whole
        // gradient on the belief that Neat reads `cameraX` once at construction.
        // It does not — every camera field on the instance is a setter.
        let resizeTimer: ReturnType<typeof setTimeout> | undefined;
        const onResize = () => {
            clearTimeout(resizeTimer);
            resizeTimer = setTimeout(() => {
                // A window dragged to a monitor with a different pixel ratio
                // fires resize; Neat's observer then re-sizes the buffer to
                // the new box.
                applyRenderScale();
                if (!neat) return;
                if (usesPose) {
                    measureFraming();
                    writePose(pose);
                } else if (!isGlow) {
                    // The divider variants bake their framed offset into the config at
                    // compile time; re-derive it from the unframed value so a resize
                    // does not compound the scaling it already applied.
                    const base = VARIANT_OVERRIDES[variant]?.cameraX ?? 0;
                    measureFraming();
                    neat.cameraX = base * framing;
                }
            }, 150);
        };
        window.addEventListener("resize", onResize);

        // The hero canvas outlives the page it was built on: `transition:persist`
        // hands the same element — and so the same WebGL context and the same
        // running shader clock — to the next page. Nothing here is torn down and
        // nothing is recompiled; the camera simply travels to the next page's seat
        // while the content swaps underneath it.
        // A navigation travels even under reduced motion. Those viewers keep a
        // still field (speed 0, no parallax), but a 700ms eased move from one
        // page's seat to the next is a transition, not ambient motion, and a
        // hard cut of the whole backdrop read as broken on Windows, where
        // turning off "Animation effects" sets the media query.
        const onAfterSwap = () => {
            if (cancelled || isCard) return;
            if (isGlow) {
                goToGlowPose(glowPoseForPath(window.location.pathname), true);
                return;
            }
            if (!isHero) return;
            const next = declaredTone(canvas);
            goToPose(poseForPath(window.location.pathname, next), true);
            applyTone(next, true);
            applyPalette();
            // The new page starts at the top, so the parallax offset the old page
            // left behind is stale by exactly its scroll depth.
            scrollHandler?.();
        };
        if (isHero || isGlow) document.addEventListener("astro:after-swap", onAfterSwap);
        if (isHero) document.addEventListener("neat:palette", applyPalette);

        // The A/B dev panel writes the assignment straight onto <html> without
        // a navigation. A visitor never triggers this — their assignment is
        // made before first paint and only re-applied after a swap, where the
        // handler above already reads it.
        let assignmentObserver: MutationObserver | undefined;
        if (isHero && "MutationObserver" in window) {
            assignmentObserver = new MutationObserver(() => {
                if (cancelled) return;
                const next = declaredTone(canvas);
                if (next === tone) return;
                goToPose(poseForPath(window.location.pathname, next), true);
                applyTone(next, true);
            });
            assignmentObserver.observe(document.documentElement, { attributes: true });
        }

        const teardown = () => {
            cancelled = true;
            clearTimeout(settleTimer);
            clearTimeout(resizeTimer);
            cancelAnimationFrame(poseRaf);
            cancelAnimationFrame(toneRaf);
            cancelAnimationFrame(paletteRaf);
            assignmentObserver?.disconnect();
            removeEventListener("load", scheduleGradient);
            window.removeEventListener("resize", onResize);
            document.removeEventListener("astro:after-swap", onAfterSwap);
            document.removeEventListener("neat:palette", applyPalette);
            if (scrollHandler) window.removeEventListener("scroll", scrollHandler);
            if (neat) neat.destroy();
            canvas.removeAttribute("data-painted");
        };

        // Scroll parallax is motion too, so reduced-motion viewers keep the still
        // frame the config above froze rather than having it driven by the page.
        if (prefersReducedMotion) return teardown;

        // Coalesced into one rAF tick. This used to run per scroll event, and the
        // non-hero branch reads `getBoundingClientRect()` — a forced layout. With
        // four canvases on the home page that was three synchronous layout reads
        // plus four WebGL uniform writes on every event, which scroll fires far
        // more often than once a frame. That is the jank.
        let ticking = false;
        const applyOffset = () => {
            ticking = false;
            if (!neat) return;
            if (variant === "card") return;
            if (isGlow) {
                writeGlow(glowPose);
            } else if (isHero) {
                writePose(pose);
            } else {
                const rect = canvas.getBoundingClientRect();
                const viewportCenter = window.innerHeight / 2;
                const offset = (rect.top - viewportCenter) * 0.3;
                neat.yOffset = dividerBaseOffset + offset;
            }
        };

        scrollHandler = () => {
            if (ticking) return;
            ticking = true;
            requestAnimationFrame(applyOffset);
        };

        window.addEventListener("scroll", scrollHandler, { passive: true });
        applyOffset();

        return teardown;
    }, [variant, toneProp, isLight]);

    if (variant === "hero") {
        return (
            <div style={{ position: "absolute", inset: 0, width: "100%", height: "100%", overflow: "hidden" }}>
                <canvas
                    ref={canvasRef}
                    id="neat-hero-canvas"
                    style={{
                        position: "absolute",
                        top: 0,
                        left: 0,
                        width: "100%",
                        // Sized by the viewport, not by the hero section it happens to be
                        // sitting in. The sections are nowhere near a common height —
                        // 603px on /about, 715 on /product, 745 on /security, 992 on
                        // /europe — and this canvas now outlives the page it was built
                        // on, so a section-sized box changed by 65% mid-navigation.
                        // Neat debounces its own resize by 100ms (the ResizeObserver in
                        // NeatGradient), so for those 100ms the browser stretched the
                        // old drawing buffer over the new box and then snapped it back:
                        // the flash. A viewport-derived height only changes when the
                        // viewport does, which a navigation never does.
                        //
                        // It also makes the framing honest. `framing` below is a
                        // function of the canvas aspect, so under section sizing /about
                        // was getting its full camera offset and /europe only 60% of
                        // one — the per-page poses were being silently scaled by
                        // whatever height the section happened to have.
                        //
                        // `minHeight` covers the few heroes taller than the viewport;
                        // the section's own `overflow: hidden` clips the rest.
                        height: "100vh",
                        minHeight: "100%",
                        // The default register's value, and the only one React ever
                        // writes; the effect owns this property from here on (see
                        // `applyTone`). The transition is the pose tween's length
                        // and curve, so a navigation between registers reads as one
                        // move.
                        opacity: HERO_TONES[DEFAULT_TONE].opacity,
                        transition: `opacity ${POSE_TWEEN_MS}ms cubic-bezier(0.65, 0, 0.35, 1)`,
                        isolation: "isolate",
                    }}
                    aria-hidden="true"
                />
            </div>
        );
    }

    if (variant === "glow") {
        // Sized by the viewport rather than by the hero, for the hero canvas's
        // reason: it persists across navigations, the heroes are not a common
        // height, and a box that changed size mid-swap stretched the old buffer
        // for Neat's 100ms resize debounce — a flash. The wrapper clips what a
        // short hero does not show.
        //
        // Overscanned sideways: on a narrow portrait canvas Neat stops widening
        // its frustum, and the flowing plane can bring its own edge into frame —
        // a hard band of the clear colour down one side of the hero on phones
        // (Francesco, 2026-11-10). 8% past each side still let the edge in at
        // some widths, in light mode as a pale band left and right of the
        // field (2026-11-19); 20% keeps it out of view at any moment of the flow.
        return (
            <div style={{ position: "absolute", inset: 0, overflow: "hidden" }}>
                <canvas
                    ref={canvasRef}
                    style={{ position: "absolute", top: 0, left: "-20%", display: "block", width: "140%", height: "100vh", minHeight: "100%" }}
                    aria-hidden="true"
                />
            </div>
        );
    }

    if (variant === "card") {
        return (
            <canvas
                ref={canvasRef}
                style={{
                    display: "block",
                    width: "100%",
                    height: "100%",
                    // Not the dividers' 0.55: this canvas is the artwork, not a
                    // wash behind something.
                    opacity: 1
                }}
                aria-hidden="true"
            />
        );
    }

    // Divider variants ("a", "b")
    return (
        <canvas
            ref={canvasRef}
            style={{
                display: "block",
                width: "100%",
                height: "100%",
                opacity: 0.55,
            }}
            aria-hidden="true"
        />
    );
}
