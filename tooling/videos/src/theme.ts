/**
 * The design system, as video tokens.
 *
 * These are not new values. Every one is lifted from the shipped system so a
 * frame of this video and a screenshot of corabase.dev are the same product:
 *
 *   - grounds + chroma  →  website/src/styles/global.css  (@theme)
 *   - surfaces, primary →  packages/ui/src/theme.css
 *   - the five hues     →  GLOW_CONFIG in website/src/components/
 *                          NeatBackground.tsx, by way of the generated
 *                          src/data/neat-config.ts
 *   - eyebrows, rails   →  .hero-eyebrow, .chapter-rule, .hero-drafting in
 *                          global.css (the drafted instrument, 2026-11-09)
 *
 * The one rule that is easy to break here and hard to see afterwards: the
 * weight ceiling is 600. The display tier separates itself by SIZE and
 * TRACKING, never by reaching for 700. (The old bento renders in this package
 * predate that rule — they are the reason it is written down.)
 */

/** THE FOUR GROUNDS. A scene sits on exactly one, and the ground says what kind
 *  of thing you are being told. See global.css for the full argument. */
export const GROUND = {
    /** EVIDENCE — you are being shown something real. The glow field's own
     *  backgroundColor (GLOW_CONFIG), so the field fades into it seamlessly. */
    base: "#08090A",
    /** MECHANISM — a machine being opened.
     *
     *  NOT USED AS A FILM GROUND, and the reason is in global.css: RAISED and
     *  LIT ("a Neat canvas") are alternative registers, not layers. A section
     *  is one or the other. The film has ONE continuous Neat plane, so every
     *  scene is already LIT, and putting raised underneath it stacked two
     *  registers that the design language keeps apart.
     *
     *  It looked exactly as wrong as that description sounds. The plane is
     *  screen-blended, so a lifted ground shows through everywhere the ribbon
     *  is dark: measured, the frame's median went 9 -> 22 and the whole shot
     *  turned to flat haze. Three scenes had it and all three read as dirty.
     *
     *  Kept as a token because it is part of the system and the panel surfaces
     *  inside a scene are entitled to it. The FIELD is not. */
    raised: "#111316",
    /** THE CLAIM the product rests on: security lives in the database. */
    claim: "#0021C1",
    /** THE SECOND FIELD. Ultramarine, already a chroma token and already
     *  documented as field-only: at 1.89:1 it cannot be ink on the page
     *  ground, but white ON it is 10.49:1, which is exactly this use. The film
     *  needs more than one flat colour to have a rhythm, and inventing a hue
     *  to get it would be replacing the design language rather than extending
     *  it. */
    deep: "#2E0EC7",
} as const;

/** The ground a scene sits on. */
export type Ground = keyof typeof GROUND;

/**
 * Ink, per ground. Not one palette — one per surface.
 *
 * `INK.muted` (#747a81) is a grey chosen against near-black, where it is a
 * comfortable 4.6:1. On the two chroma fields it is a disaster: **2.4:1 on
 * #0021C1 and 2.3:1 on #2E0EC7**, which is what made the eyebrow on the claim
 * scene and the whole summary line on the agent scene nearly unreadable. Grey
 * only recedes against dark; against a saturated mid-tone it just muddies.
 *
 * So a chroma ground gets WHITE AT ALPHA instead, which recedes by losing
 * contrast with the ground rather than by being a different colour. The design
 * system already knows this — it is why ultramarine is documented as
 * field-only with white type — the film just was not applying it.
 *
 * Card borders and fills move for the same reason: a 9%-white hairline is
 * visible on #08090A and gone on #2E0EC7, so the agent scene's three cards had
 * effectively no edges at all.
 */
export interface Tone {
    high: string;
    copy: string;
    muted: string;
    /** An eyebrow's ink. White at alpha on every ground: the muted grey
     *  disappears into the glow field (global.css: "over the hero's glow the
     *  muted grey disappears into the bright field"), so the site sets its
     *  eyebrows at white/0.72 there, and at 0.66 on the claim field. */
    eyebrow: string;
    rule: string;
    cardBorder: string;
    cardFill: string;
}

const DARK_TONE: Tone = {
    high: "#F6F7F8",
    copy: "#AEB3BA",
    muted: "#747a81",
    eyebrow: "rgba(255,255,255,0.72)",
    rule: "rgba(255,255,255,0.10)",
    cardBorder: "rgba(255,255,255,0.09)",
    cardFill: "rgba(255,255,255,0.022)",
};

/** Measured on #0021C1: copy 7.6:1, muted 4.8:1. */
const CHROMA_TONE: Tone = {
    high: "#FFFFFF",
    copy: "rgba(255,255,255,0.82)",
    muted: "rgba(255,255,255,0.66)",
    eyebrow: "rgba(255,255,255,0.66)",
    rule: "rgba(255,255,255,0.26)",
    cardBorder: "rgba(255,255,255,0.24)",
    cardFill: "rgba(255,255,255,0.07)",
};

export const TONE: Record<Ground, Tone> = {
    base: DARK_TONE,
    raised: DARK_TONE,
    claim: CHROMA_TONE,
    deep: CHROMA_TONE,
};

export const INK = {
    /** Full-strength type on a dark ground. */
    high: "#F6F7F8",
    /** Body copy. 8.9:1 on base — the reading colour. */
    copy: "#AEB3BA",
    /** Eyebrows and captions. */
    muted: "#747a81",
    /** Hairlines. */
    rule: "rgba(255,255,255,0.10)",
    ruleSoft: "rgba(255,255,255,0.06)",
} as const;

/** The product accent. A chroma hue never means "clickable"; this does. */
export const PRIMARY = "#0070F4";
export const PRIMARY_LIGHT = "#359AFF";

/** Chroma — the five hues of the site's glow field (GLOW_CONFIG), in its
 *  order. Marketing only.
 *
 *  Ultramarine (1.89:1) and deep may only ever be fields, never ink. Cobalt is
 *  4.4:1 on the ground: large type and marks, not body copy. Cyan and coral
 *  are the two that read as ink anywhere — including over the field itself.
 *
 *  The ribbon's yellow, violet and blush are gone with the ribbon (2026-11-09).
 *  Their old uses were remapped to the nearest of these: yellow to coral,
 *  violet to cobalt — and yellow to cyan where coral already meant "refused"
 *  or "risk" in the same frame, so a protection and a danger never share a
 *  hue. */
export const CHROMA = {
    ultramarine: "#2E0EC7",
    cobalt: "#0070F4",
    cyan: "#36CCD6",
    coral: "#FB5066",
    deep: "#1B1A8A",
} as const;

/* The five hues are NOT re-exported for the gradient to consume. The gradient
 * is the real @firecms/neat and reads its colours from the generated
 * src/data/neat-config.ts, which is the site's own config — so there is one
 * copy of the palette in play, not two that can disagree. These tokens are
 * here for type and rules only. */

/**
 * The eyebrow: the site's `.hero-eyebrow` / `.chapter-rule` label. Mono,
 * uppercase, tracked wide, opening on a 6px dot. The dot is a hue as a MARK,
 * never a fill (Instatic's rule, global.css `.dot`); cyan unless the label
 * names something with its own hue. Ink is the ground's `Tone.eyebrow`.
 */
export const EYEBROW = {
    dot: 6,
    // Tailwind cyan-300, the dot the site draws (`text-cyan-300`); brighter
    // than the ribbon's cyan on purpose, since a 6px mark has to carry.
    dotColor: "#53EAFD",
    tracking: "0.22em",
    /** The gap between the dot and the label (0.625rem at the site's scale). */
    gap: 12,
} as const;

export const FONT = {
    display: "'Instrument Sans', system-ui, sans-serif",
    body: "'Inter', system-ui, sans-serif",
    mono: "'JetBrains Mono', ui-monospace, monospace",
} as const;

/** Tracking, keyed to rendered size — not to tag depth. */
export const TRACKING = {
    display: "-0.032em",
    display2: "-0.028em",
    title: "-0.018em",
    heading: "-0.01em",
    eyebrow: "0.22em",
} as const;

/** The surface ladder, dark theme, lifted from packages/ui/src/theme.css
 *  (September 2026). Named by ROLE, never by a number: frame → sheet → card,
 *  each a step lighter than what it sits on; `well` is the one surface that
 *  goes down the ladder — an inset code well, a query, a log tail. */
export const SURFACE = {
    frame: "#090a0c",
    sheet: "#111316",
    card: "#16181c",
    raised: "#212429",
    well: "#090a0c",
    /** A hairline marks an object, not a region: cards on the sheet, fields,
     *  a table header's rule. Rows, tiles inside a card and buttons get none. */
    hairline: "rgba(255,255,255,0.08)",
    hairlineStrong: "rgba(255,255,255,0.14)",
} as const;

/** Radius is proportional to what it rounds: chips and tiles md, controls
 *  and list highlights lg, cards, sheets and windows xl. */
export const RADIUS = { md: 6, lg: 9, xl: 13 } as const;

/** The one treatment every product surface gets: a sheet with a hairline,
 *  the card radius, and NO shadow — the ladder separates surfaces by a
 *  lightness step, the way the panel does since the surface pass. A demo
 *  that draws its own window chrome must not also get a frame head. */
export const FRAME = {
    radius: RADIUS.xl,
    border: `1px solid ${SURFACE.hairline}`,
    background: SURFACE.sheet,
    boxShadow: "none",
} as const;
