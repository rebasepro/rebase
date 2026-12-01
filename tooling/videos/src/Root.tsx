import "./index.css";
import React from "react";
import { Composition, Series, Still } from "remotion";
import { loadFonts } from "./fonts";
import { CorabaseIntro, CorabaseIntroVO, STANDALONE } from "./Intro";
import { deskDuration, CorabaseDesk, CorabaseDeskVO, type DeskProps } from "./desk/DeskFilm";
import { SERIES_FILMS } from "./series";
import { EXPLAINER_FILMS, explainerCompositions, shortComposition } from "./explainers";
import { EicFilm, eicDuration } from "./eic/EicFilm";
import { DeskPlane } from "./desk/DeskPlane";
import { INTRO_DURATION, SCENES } from "./film";
import { OVERLAP } from "./transitions";
import { HeroIntro } from "./components/HeroIntro";
import { HowItWorks } from "./components/HowItWorks";
import { FeatureShowcase } from "./components/FeatureShowcase";
import { ProductUIReveal } from "./components/ProductUIReveal";
import { RealProductVideo } from "./components/RealProductVideo";
import { Bento, BENTO_DURATION } from "./bento/Bento";
import { Reel } from "./reel/Reel";
import { Fanout, FANOUT_DURATION } from "./reel/Fanout";
import { TwoUsers, TWO_USERS_DURATION } from "./reel/TwoUsers";
import { Included, INCLUDED_DURATION } from "./reel/Included";
import { Refused, REFUSED_DURATION } from "./reel/Refused";
import { Drift, DRIFT_DURATION } from "./reel/Drift";
import { Push, PUSH_DURATION } from "./reel/Push";
import { Stream, STREAM_DURATION } from "./reel/Stream";
import { Map as SchemaMap, MAP_DURATION } from "./reel/Map";
import { Matrix, MATRIX_DURATION } from "./reel/Matrix";
import { Routes, ROUTES_DURATION } from "./reel/Routes";
import { Plausible, PLAUSIBLE_DURATION } from "./reel/Plausible";
import { CorabaseLaunch } from "./launch/Launch";
import { LaunchThumbnail } from "./launch/Thumbnail";
import { DEFAULT_TRACK, DURATION as LAUNCH_DURATION, FPS as LAUNCH_FPS } from "./launch/score";

loadFonts();

/**
 * The older ProductVideo, unchanged.
 *
 * It predates the 2026-08 design system — old brand hues, 800-weight display
 * type, 1440x810 — so it is not what CorabaseIntro extends. It is kept because
 * removing a composition someone may still be rendering is not something this
 * task was asked to do. `src/index.css` keeps its palette alive for the same
 * reason. Anything NEW belongs in `src/scenes`.
 */
const ProductVideo: React.FC = () => (
    <Series>
        <Series.Sequence durationInFrames={150}><HeroIntro /></Series.Sequence>
        <Series.Sequence durationInFrames={300}><RealProductVideo /></Series.Sequence>
        <Series.Sequence durationInFrames={150}><ProductUIReveal /></Series.Sequence>
        <Series.Sequence durationInFrames={120}><HowItWorks /></Series.Sequence>
        <Series.Sequence durationInFrames={120}><FeatureShowcase /></Series.Sequence>
    </Series>
);

const DESK_DEFAULTS: DeskProps = { timing: null, take: null };
const deskMetadata = ({ props }: { props: DeskProps }) => ({ durationInFrames: deskDuration(props) });

const FPS = 30;
const WIDTH = 1920;
const HEIGHT = 1080;

export const RemotionRoot: React.FC = () => (
    <>
        {/* THE LAUNCH TEASER — 46 seconds at 60 fps, cut to its own music.
            Run `pnpm launch:music` once before opening it in the studio; pick
            a soundtrack with --props='{"track":"cinematic"}'. */}
        <Composition
            id="CorabaseLaunch"
            component={CorabaseLaunch}
            defaultProps={{ track: DEFAULT_TRACK }}
            durationInFrames={LAUNCH_DURATION}
            fps={LAUNCH_FPS}
            width={WIDTH}
            height={HEIGHT}
        />

        {/* The teaser's YouTube thumbnails, three ways in. */}
        {(["trust", "panel", "rules"] as const).map((variant) => (
            <Still key={variant} id={`LaunchThumb-${variant}`} component={LaunchThumbnail} defaultProps={{ variant }} width={WIDTH} height={HEIGHT} />
        ))}

        {/* THE EIC FILM — the EIC Accelerator pitch, Francesco and Marian on
            camera. Its length is the take's: --props=takes/<id>/props.json. */}
        <Composition
            id="EIC"
            component={EicFilm}
            defaultProps={{ timing: null, take: null }}
            calculateMetadata={({ props }) => ({ durationInFrames: eicDuration(props) })}
            durationInFrames={eicDuration({})}
            fps={FPS}
            width={WIDTH}
            height={HEIGHT}
        />
        {/* THE SERIES — ten short films, one benefit each, wide and tall from
            the same take. See src/series/kit.tsx. */}
        {SERIES_FILMS.map(({ spec, component, duration }) => (
            <React.Fragment key={spec.id}>
                <Composition
                    id={`Series-${spec.id}`}
                    component={component}
                    defaultProps={{ timing: null, take: null }}
                    calculateMetadata={({ props }) => ({ durationInFrames: duration(props) })}
                    durationInFrames={duration({})}
                    fps={FPS}
                    width={WIDTH}
                    height={HEIGHT}
                />
                <Composition
                    id={`Series-${spec.id}-Tall`}
                    component={component}
                    defaultProps={{ timing: null, take: null }}
                    calculateMetadata={({ props }) => ({ durationInFrames: duration(props) })}
                    durationInFrames={duration({})}
                    fps={FPS}
                    width={HEIGHT}
                    height={WIDTH}
                />
            </React.Fragment>
        ))}
        {/* THE EXPLAINERS — Postgres lessons, not about Corabase, each with its
            own device; the series' machinery. See src/explainers/index.ts. */}
        {EXPLAINER_FILMS.map(({ spec, component, duration, short }) => {
            const [wide, tall] = explainerCompositions(spec.id);
            return (
                <React.Fragment key={spec.id}>
                    <Composition
                        id={wide}
                        component={component}
                        defaultProps={{ timing: null, take: null }}
                        calculateMetadata={({ props }) => ({ durationInFrames: duration(props) })}
                        durationInFrames={duration({})}
                        fps={FPS}
                        width={WIDTH}
                        height={HEIGHT}
                    />
                    <Composition
                        id={tall}
                        component={component}
                        defaultProps={{ timing: null, take: null }}
                        calculateMetadata={({ props }) => ({ durationInFrames: duration(props) })}
                        durationInFrames={duration({})}
                        fps={FPS}
                        width={HEIGHT}
                        height={WIDTH}
                    />
                    {short && (
                        <Composition
                            id={shortComposition(spec.id)}
                            component={short.component}
                            defaultProps={{ timing: null, take: null, clips: null }}
                            calculateMetadata={({ props }) => ({ durationInFrames: short.duration(props) })}
                            durationInFrames={short.duration({})}
                            fps={FPS}
                            width={HEIGHT}
                            height={WIDTH}
                        />
                    )}
                </React.Fragment>
            );
        })}
        {/* THE DESK — one workspace, a camera, no cuts. See src/desk/beats.ts.
            Its length is its narration's: the authored read by default, a
            take's with --props=takes/<id>/props.json (scripts/take.mjs). */}
        <Composition
            id="CorabaseDesk"
            component={CorabaseDesk}
            defaultProps={DESK_DEFAULTS}
            calculateMetadata={deskMetadata}
            durationInFrames={deskDuration(DESK_DEFAULTS)}
            fps={FPS}
            width={WIDTH}
            height={HEIGHT}
        />
        <Composition
            id="CorabaseDesk-VO"
            component={CorabaseDeskVO}
            defaultProps={DESK_DEFAULTS}
            calculateMetadata={deskMetadata}
            durationInFrames={deskDuration(DESK_DEFAULTS)}
            fps={FPS}
            width={WIDTH}
            height={HEIGHT}
        />
        {/* The ribbon alone, for measuring how much of the frame it covers at
            a beat and where — see DeskPlane.tsx. Not a deliverable. */}
        <Composition
            id="CorabaseDesk-Plane"
            component={DeskPlane}
            durationInFrames={deskDuration(DESK_DEFAULTS)}
            fps={FPS}
            width={WIDTH}
            height={HEIGHT}
        />

        <Composition
            id="CorabaseIntro"
            component={CorabaseIntro}
            durationInFrames={INTRO_DURATION}
            fps={FPS}
            width={WIDTH}
            height={HEIGHT}
        />

        {/* The bento. Its own piece, not a beat in the film — one view held
            big and six arriving from the sides, all of them live. */}
        <Composition
            id="Bento"
            component={Bento}
            durationInFrames={BENTO_DURATION}
            fps={FPS}
            width={WIDTH}
            height={HEIGHT}
        />

        {/* TEMPORARY. The film with the voiceover printed on it, so the read can
            be timed before it is recorded. CorabaseIntro itself is untouched. */}
        <Composition
            id="CorabaseIntro-VO"
            component={CorabaseIntroVO}
            durationInFrames={INTRO_DURATION}
            fps={FPS}
            width={WIDTH}
            height={HEIGHT}
        />

        {/* CANDIDATE scenes. Not in the film — each is here to be looked at
            and judged on whether it earns a place, the way the bento was. */}
        <Composition
            id="Reel-Fanout"
            component={() => (
                <Reel roll={0.34}>
                    <Fanout />
                </Reel>
            )}
            durationInFrames={FANOUT_DURATION}
            fps={FPS}
            width={WIDTH}
            height={HEIGHT}
        />

        <Composition
            id="Reel-TwoUsers"
            component={() => (
                <Reel roll={0.7}>
                    <TwoUsers />
                </Reel>
            )}
            durationInFrames={TWO_USERS_DURATION}
            fps={FPS}
            width={WIDTH}
            height={HEIGHT}
        />

        <Composition
            id="Reel-Included"
            component={() => (
                <Reel roll={0.58}>
                    <Included />
                </Reel>
            )}
            durationInFrames={INCLUDED_DURATION}
            fps={FPS}
            width={WIDTH}
            height={HEIGHT}
        />

        <Composition
            id="Reel-Refused"
            component={() => (
                <Reel roll={0.22} ground="#2E0EC7" reveal={0.24}>
                    <Refused />
                </Reel>
            )}
            durationInFrames={REFUSED_DURATION}
            fps={FPS}
            width={WIDTH}
            height={HEIGHT}
        />

        <Composition
            id="Reel-Drift"
            component={() => (
                <Reel roll={0.46}>
                    <Drift />
                </Reel>
            )}
            durationInFrames={DRIFT_DURATION}
            fps={FPS}
            width={WIDTH}
            height={HEIGHT}
        />

        <Composition
            id="Reel-Push"
            component={() => (
                <Reel roll={0.1}>
                    <Push />
                </Reel>
            )}
            durationInFrames={PUSH_DURATION}
            fps={FPS}
            width={WIDTH}
            height={HEIGHT}
        />

        <Composition
            id="Reel-Stream"
            component={() => (
                <Reel roll={0.62} reveal={0.22}>
                    <Stream />
                </Reel>
            )}
            durationInFrames={STREAM_DURATION}
            fps={FPS}
            width={WIDTH}
            height={HEIGHT}
        />

        <Composition
            id="Reel-Map"
            component={() => (
                <Reel roll={0.38} reveal={0.26}>
                    <SchemaMap />
                </Reel>
            )}
            durationInFrames={MAP_DURATION}
            fps={FPS}
            width={WIDTH}
            height={HEIGHT}
        />

        <Composition
            id="Reel-Matrix"
            component={() => (
                <Reel roll={0.5} reveal={0.24}>
                    <Matrix />
                </Reel>
            )}
            durationInFrames={MATRIX_DURATION}
            fps={FPS}
            width={WIDTH}
            height={HEIGHT}
        />

        <Composition
            id="Reel-Routes"
            component={() => (
                <Reel roll={0.74} reveal={0.24}>
                    <Routes />
                </Reel>
            )}
            durationInFrames={ROUTES_DURATION}
            fps={FPS}
            width={WIDTH}
            height={HEIGHT}
        />

        <Composition
            id="Reel-Plausible"
            component={() => (
                <Reel roll={0.58} reveal={0.28}>
                    <Plausible />
                </Reel>
            )}
            durationInFrames={PLAUSIBLE_DURATION}
            fps={FPS}
            width={WIDTH}
            height={HEIGHT}
        />

        {/* Every scene is also its own composition. Re-rendering 53 seconds to
            look at one cut is the fastest way to stop looking at cuts. */}
        {SCENES.map((scene, i) => (
            <Composition
                key={scene.id}
                id={`Scene-${scene.id}`}
                component={STANDALONE[i]}
                durationInFrames={scene.durationInFrames + (i === 0 ? 0 : OVERLAP)}
                fps={FPS}
                width={WIDTH}
                height={HEIGHT}
            />
        ))}

        <Composition
            id="ProductVideo"
            component={ProductVideo}
            durationInFrames={990}
            fps={30}
            width={1440}
            height={810}
        />
    </>
);
