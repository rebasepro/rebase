import React from "react";
import { Easing, interpolate, useCurrentFrame, useVideoConfig } from "remotion";
import { DraftingGrid } from "../gradient/GlowField";
import { FilmRibbon, NEAT_CONTENT, NEAT_OPEN } from "../gradient/FilmRibbon";
import { ramp, SHIFT } from "../components/motion";
import { useDeskTimeline } from "./timeline";

/**
 * The ground under the desk: plain ground and the drafting grid, with the
 * landing page's faceted ribbon in the top-right corner (gradient/
 * FilmRibbon.tsx, docs/design/BRAND.md §5.3).
 *
 * The desk is one long content scene with a person at either end, so the
 * ribbon follows the person: at NEAT_OPEN while the presenter is the picture
 * — the open, until they fly to the corner — then banked to NEAT_CONTENT for
 * the whole desk, every window being content. The close is a title screen
 * again, but it is laid over a scrim that darkens the desk, so its ribbon is
 * drawn above that scrim by {@link DeskCloseRibbon}, not here.
 *
 * It replaces the glow field the desk ran on until 2026-12-01, which turned
 * with each beat and flooded two of them (the rule, the agent) with a blue
 * or deep field behind their code: a full-strength colour behind content,
 * which the brand book rules out.
 *
 * The palette is Dawn: the product's (BRAND.md §5.2).
 */
const PALETTE = "dawn";
const EASE = Easing.inOut(Easing.cubic);
const CLAMP = { extrapolateLeft: "clamp", extrapolateRight: "clamp" } as const;

export const DeskPlane: React.FC = () => {
    const frame = useCurrentFrame();
    const { fps } = useVideoConfig();
    const { cues } = useDeskTimeline();
    const banked = cues.flyToCorner === null ? 0 : interpolate(frame, [cues.flyToCorner, cues.flyToCorner + 30], [0, 1], { ...CLAMP, easing: EASE });
    const exposure = NEAT_OPEN + (NEAT_CONTENT - NEAT_OPEN) * banked;
    return (
        <>
            <FilmRibbon exposure={exposure} time={frame / fps} palette={PALETTE} />
            <DraftingGrid chroma={false} />
        </>
    );
};

/** The close's ribbon: over the scrim that darkens the desk, under the mark
 *  and the address. It rises with the presenter's flight back to the centre
 *  and leaves with the last frames, as the scrim goes to black. */
export const DeskCloseRibbon: React.FC = () => {
    const frame = useCurrentFrame();
    const { fps } = useVideoConfig();
    const { cues } = useDeskTimeline();
    if (cues.flyToClose === null) return null;
    const rise = interpolate(frame, [cues.flyToClose, cues.flyToClose + 44], [0, 1], { ...CLAMP, easing: EASE });
    const out = cues.fadeOut === null ? 1 : 1 - ramp(frame, cues.fadeOut, 56, SHIFT);
    return <FilmRibbon exposure={NEAT_OPEN * rise * out} time={frame / fps} palette={PALETTE} />;
};
