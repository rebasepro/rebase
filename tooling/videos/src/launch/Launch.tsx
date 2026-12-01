import React from "react";
import { AbsoluteFill, Audio, interpolate, Sequence, staticFile, useCurrentFrame } from "remotion";
import { DraftingGrid, GlowField, seatForRoll } from "../gradient/GlowField";
import { ramp, SHIFT } from "../components/motion";
import { ToneOverride } from "../Plane";
import { GROUND, TONE, type Ground } from "../theme";
import { Premise } from "./Premise";
import { Agents, Define, Secure } from "./Claims";
import { Build, Claim, EndCard, Manage, Shape } from "./Sections";
import { FPS, type Section, sectionLength, sectionStart, SECTIONS, type Track } from "./score";

/**
 * CorabaseLaunch — a 42-second teaser, cut to its own soundtrack.
 *
 *   premise  2 bars  the site's headline, slammed in a word group per beat —
 *                    the film's first frame (the intro wall was cut 10-21)
 *   define   3 bars  one collection file, and every surface drawn out of it
 *   secure   3 bars  the same query, two users, different rows (claim field)
 *   build    2 bars  the backend: the typed SDK, realtime
 *   agents   2 bars  an MCP session under a scoped key, and its 403
 *   manage   2 bars  the admin panel: views, the same policies
 *   shape    2 bars  Studio: relations, SQL
 *   claim    2 bars  open source, MIT, any Postgres, no lock-in (deep field)
 *   end      3 bars  the mark, the line, the command
 *
 * The verbs follow docs/PRODUCT.md's ranked claims. Every section starts on a
 * downbeat of public/launch/music.wav, which `pnpm launch:music` writes from
 * the same score (src/launch/score.ts).
 */

/** Which ground each section sits on, and its turn. The turns were cut for
 *  the ribbon (they stay inside the 0.10–0.82 plateau where its coverage was
 *  steady, and turn 14–40 degrees per cut); since the drafted instrument
 *  (2026-11-09) each is read as a seat on the glow field (seatForRoll), so
 *  the field flows to new light on every cut instead. */
const LOOK: Record<Section, { ground: Ground; roll: number }> = {
    premise: { ground: "base", roll: 0.22 },
    define: { ground: "base", roll: 0.62 },
    // Security in the database is THE CLAIM, and the claim field is the
    // system's for exactly that (theme.ts). The closing list gets the second
    // field, so chroma is spent twice, as in the long film.
    secure: { ground: "claim", roll: 0.36 },
    build: { ground: "base", roll: 0.7 },
    agents: { ground: "base", roll: 0.44 },
    manage: { ground: "base", roll: 0.16 },
    shape: { ground: "base", roll: 0.52 },
    claim: { ground: "deep", roll: 0.28 },
    end: { ground: "base", roll: 0.62 },
};

const ORDER = Object.keys(SECTIONS) as Section[];

/** The one field under the whole film: the site's hero backdrop — the glow
 *  masked into the ground, the drafting grid on its rails. On each cut the
 *  field flows to the section's seat and its clock surges forward, so the art
 *  moves on the beat too. */
const Backdrop: React.FC = () => {
    const frame = useCurrentFrame();

    let roll = LOOK[ORDER[0]].roll;
    let surge = 0;
    for (let i = 1; i < ORDER.length; i++) {
        const cut = sectionStart(ORDER[i]);
        const turn = ramp(frame, cut, 36, SHIFT);
        roll += (LOOK[ORDER[i]].roll - LOOK[ORDER[i - 1]].roll) * turn;
        surge += turn;
    }

    // A field is a hard cut on its downbeat, both ways: a fade puts the hit
    // on a half-coloured frame.
    const current = [...ORDER].reverse().find((s) => frame >= sectionStart(s)) ?? ORDER[0];
    const field = LOOK[current].ground;

    // The end card is the one place the art comes up: the brand, at the drop.
    // The ribbon ran at 0.38 -> 0.55 screen-blended; the glow is an opaque
    // full-colour field, and the site runs it at full strength, so it opens
    // most of the way there and blooms to all of it.
    const bloom = ramp(frame, sectionStart("end"), 40);

    return (
        <>
            <GlowField
                ground={GROUND[field]}
                reveal={interpolate(bloom, [0, 1], [0.78, 1])}
                seat={seatForRoll(roll)}
                time={frame / FPS * 0.7 + surge * 0.8}
            />
            {/* GUTTER is 140: the rail 32px outside it (the site's shell
                padding), on a 142px module. */}
            <DraftingGrid inset={108} chroma={field !== "base"} />
        </>
    );
};

const PARTS: Record<Section, React.FC> = {
    premise: Premise,
    define: Define,
    secure: Secure,
    agents: Agents,
    build: Build,
    manage: Manage,
    shape: Shape,
    claim: Claim,
    end: EndCard,
};

export const CorabaseLaunch: React.FC<{ track: Track }> = ({ track }) => (
    <AbsoluteFill>
        <Backdrop />
        {ORDER.map((s) => {
            const Part = PARTS[s];
            return (
                <Sequence key={s} from={sectionStart(s)} durationInFrames={sectionLength(s)} name={s}>
                    <ToneOverride.Provider value={TONE[LOOK[s].ground]}>
                        <Part />
                    </ToneOverride.Provider>
                </Sequence>
            );
        })}
        <Audio src={staticFile(`launch/music-${track}.wav`)} />
    </AbsoluteFill>
);
