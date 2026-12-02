import React from "react";
import { Sequence, useCurrentFrame } from "remotion";
import { Frame } from "../../components/Frame";
import { ramp } from "../../components/motion";
import { CHROMA, FONT, INK } from "../../theme";

/**
 * THE AGENT — an MCP session against the same backend, under a scoped key.
 *
 * The tool names are the server's own (`packages/mcp`: query_table,
 * delete_row), the key's scopes are spelled as keys hold them
 * (`data:<read|write|delete>:<table>`), and the refusal is the one the API
 * actually returns for a key used outside its scope (`api-generator.ts`: 403
 * SCOPE_MISSING, with the first sentence of its message). An invented error message in the one beat
 * about what an agent cannot do would be the film's own way around it.
 */

interface Line {
    kind: "call" | "key" | "ok" | "err" | "note";
    text: string;
    at: number;
    /** Timed from the refusal — the delete call — rather than from the
     *  window: the 403 lands on "and nothing more", however long the
     *  presenter takes to get there. */
    refusal?: true;
}

const LINES: Line[] = [
    { kind: "key", text: "api key   acme-support · data:read:customers, data:write:customers", at: 6 },
    { kind: "call", text: "query_table  customers · limit 50", at: 22 },
    { kind: "ok", text: "← 48 rows", at: 44 },
    { kind: "call", text: "delete_row   customers · 3f9a2c7e-…", at: 0, refusal: true },
    { kind: "err", text: "← 403 SCOPE_MISSING", at: 22, refusal: true },
    { kind: "note", text: 'This credential does not hold "data:delete" for table "customers".', at: 30, refusal: true },
];

const COLOUR: Record<Line["kind"], string> = {
    call: INK.high,
    key: INK.muted,
    ok: "#34D399",
    err: CHROMA.coral,
    note: INK.copy,
};

export const AgentConsole: React.FC<{
    x: number;
    y: number;
    w: number;
    at: number;
    /** Absolute frame of the delete call, or null until it is due (live). */
    refuseAt: number | null;
}> = ({ x, y, w, at, refuseAt }) => (
    <div style={{ position: "absolute", left: x, top: y, width: w }}>
        <Sequence from={at} layout="none">
            <ConsoleBody refuseAt={refuseAt === null ? null : refuseAt - at} />
        </Sequence>
    </div>
);

const ConsoleBody: React.FC<{ refuseAt: number | null }> = ({ refuseAt }) => {
    const frame = useCurrentFrame();
    return (
        <Frame title="mcp · corabase-mcp-server" surface="well" delay={0} bodyStyle={{ padding: "26px 34px 30px" }}>
            <div style={{ fontFamily: FONT.mono, fontSize: 20, lineHeight: 1.75 }}>
                {LINES.map((l) => {
                    const at = l.refusal ? (refuseAt === null ? null : refuseAt + l.at) : l.at;
                    return at === null ? null : (
                    <div
                        key={l.text}
                        style={{
                            color: COLOUR[l.kind],
                            paddingLeft: l.kind === "ok" || l.kind === "err" ? 30 : l.kind === "note" ? 58 : 0,
                            fontSize: l.kind === "note" ? 17 : 20,
                            marginTop: l.kind === "call" ? 10 : 0,
                            opacity: ramp(frame, at, 10),
                            whiteSpace: "pre",
                        }}
                    >
                        {l.kind === "call" && <span style={{ color: INK.muted, marginRight: 14 }}>agent ›</span>}
                        {l.text}
                    </div>
                    );
                })}
            </div>
        </Frame>
    );
};
