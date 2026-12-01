import React from "react";
import { NeatCanvas } from "./NeatCanvas";
import { HERO_TONES, RIBBON_PALETTES, type RibbonPalette } from "../data/neat-config";

/**
 * THE RIBBON IN A FILM — docs/design/BRAND.md §5.3, in one place.
 *
 * The landing page's faceted ribbon (Neat, the `lit` register, a named
 * palette from RIBBON_PALETTES), with the two rules a film adds to the
 * page's:
 *
 *   how loud   full only while nothing but a person or a headline is on
 *              screen (a film's open and close), and barely there — 7% — under
 *              any scene with content on it. No middle setting.
 *   where      held to the top-right corner by a radial mask, so it never
 *              runs through the headline at the top left of the stage.
 *
 * The series kit's "neat" backdrop and the desk film both draw it through
 * here, so the two cannot drift apart.
 */

/** Held to the top-right corner: 52% of the width by 58% of the height. */
export const FILM_MASK = "radial-gradient(52% 58% at 100% 0%, #000 0%, #000 22%, rgb(0 0 0 / 0.45) 52%, transparent 82%)";
/** While the presenter is the picture: not the hero's full strength, since
 *  the presenter is the subject. */
export const NEAT_OPEN = 0.8;
/** Under any scene with content on it. */
export const NEAT_CONTENT = 0.07;

export const FilmRibbon: React.FC<{
    /** Share of full strength, 0-1: NEAT_OPEN, NEAT_CONTENT, or a blend. */
    exposure: number;
    /** Seconds on the ribbon's clock. */
    time: number;
    palette?: RibbonPalette;
    /** Six colours instead of a named palette (an audition). */
    colors?: readonly string[];
    mask?: string;
}> = ({ exposure, time, palette = "dawn", colors, mask = FILM_MASK }) => {
    const { colorBrightness, colorSaturation, opacity } = HERO_TONES.lit;
    if (exposure <= 0) return null;
    return (
        <NeatCanvas
            framing="hero"
            tone={{ colorBrightness, colorSaturation }}
            opacity={opacity * exposure}
            colors={colors ?? RIBBON_PALETTES[palette]}
            time={time}
            style={{ WebkitMaskImage: mask, maskImage: mask }}
        />
    );
};
