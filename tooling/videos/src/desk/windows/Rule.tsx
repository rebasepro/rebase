import React from "react";
import { Sequence, useCurrentFrame } from "remotion";
import { Frame } from "../../components/Frame";
import { Code, CodeCaption } from "../../components/Code";
import { ramp, ENTER } from "../../components/motion";
import { FONT, SURFACE } from "../../theme";
import { useTone } from "../../Plane";

/**
 * THE RULE — the file `init` just wrote, with four lines added to it, and
 * the policy those four lines compile to. Sits on the blue field.
 *
 * The file is on screen FIRST, as introspection left it. Then the rule is
 * typed into it. That order is the point of the beat — you did not write a
 * schema, you added a rule to a file that already described your table.
 *
 * THE FILE IS THE REAL ONE: the head of `backend/schema/orders.ts` as
 * `corabase schema introspect` generated it for this table (captured
 * 2026-11-20), with its two introspection comments left out and `rls`
 * written at the top of the definition — where the generated
 * `rls: "admin-only"` it replaces would be, had it been generated first;
 * key order is free. It continues below the fold (the relations). THE
 * POLICY IS THE REAL ONE: the statements `db push` wrote to
 * `backend/.rebase/sql/policies.sql` for that rule against the same
 * database (the name is the rule's hash), with the one long CREATE POLICY
 * broken across three lines so it fits the frame — whitespace only — and
 * the companion-policy lines around it left out.
 */

const FILE = `import { defineTable, col, rel } from "@corabase/server/schema";
import { customers } from "./customers";
import { orderItems } from "./order_items";

export const orders = defineTable("orders", {
    rls: [
        { operation: "select",
          using: "customer_id = rebase.uid()::uuid" }
    ],
    columns: {
        id: col.uuid().primaryKey().defaultRandom(),
        customerId: col.uuid().notNull(),
        status: col.text().notNull().default("pending"),
        total: col.numeric({ precision: 10, scale: 2 }).notNull().default(0),
        createdAt: col.timestamp({ withTimezone: true }).notNull().onCreateNow()
    },`;

/* Lines 5-8 are what gets added; everything else is the generated file. */
const ADDED = [5, 6, 7, 8];
const GENERATED = FILE.split("\n").map((_, i) => i).filter((i) => !ADDED.includes(i));
const FILE_AT = 0;
const ADD_AT = 40;
const DRAW_AT = 86;
const POLICY_AT = 100;

const POLICY = `ALTER TABLE "public"."orders" ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "orders_select_b546ea4" ON "public"."orders";
CREATE POLICY "orders_select_b546ea4" ON "public"."orders"
    AS PERMISSIVE FOR SELECT TO "public"
    USING (customer_id = rebase.uid()::uuid);`;

export const RuleWindows: React.FC<{ x: number; y: number; at: number }> = ({ x, y, at }) => (
    <div style={{ position: "absolute", left: x, top: y, width: 1520 }}>
        <Sequence from={at} layout="none">
            <RuleBody />
        </Sequence>
    </div>
);

const RuleBody: React.FC = () => {
    const frame = useCurrentFrame();
    const tone = useTone();
    const draw = ramp(frame, DRAW_AT, 18, ENTER);
    const delays = FILE.split("\n").map((_, i) =>
        GENERATED.includes(i) ? FILE_AT + 14 + GENERATED.indexOf(i) * 1.5 : ADD_AT + ADDED.indexOf(i) * 6,
    );
    return (
        <>
            <div style={{ display: "flex", alignItems: "flex-start" }}>
                <div style={{ width: 700, flexShrink: 0 }}>
                    <CodeCaption delay={FILE_AT}>backend/schema/orders.ts</CodeCaption>
                    <Frame surface="well" delay={FILE_AT + 4} style={{ marginTop: 12 }} bodyStyle={{ padding: "24px 28px 0" }}>
                        {/* A window onto the file: it continues below the fold,
                            and the fold fades. The generated lines recede only
                            once the rule starts arriving — before that they are
                            the whole file, and a file shown dimmed reads as
                            disabled. */}
                        <div style={{ position: "relative", maxHeight: 392, overflow: "hidden" }}>
                            <Code code={FILE} delays={delays} emphasise={frame >= ADD_AT ? ADDED : undefined} size={16} lazy />
                            <div
                                style={{
                                    position: "absolute",
                                    left: 0,
                                    right: 0,
                                    bottom: 0,
                                    height: 90,
                                    background: `linear-gradient(rgba(9,10,12,0), ${SURFACE.well})`,
                                }}
                            />
                        </div>
                    </Frame>
                </div>

                <svg width={92} height={24} style={{ flexShrink: 0, display: "block", marginTop: 172 }}>
                    <line x1={12} y1={12} x2={12 + 68 * draw} y2={12} stroke={tone.rule} strokeWidth={1.5} />
                    <circle cx={12} cy={12} r={3.5} fill={tone.copy} opacity={ramp(frame, DRAW_AT, 6)} />
                    <circle cx={80} cy={12} r={3.5} fill={tone.high} opacity={draw > 0.98 ? 1 : 0} />
                </svg>

                <div style={{ flex: 1 }}>
                    <CodeCaption delay={POLICY_AT - 4}>backend/.rebase/sql/policies.sql</CodeCaption>
                    <Frame surface="well" delay={POLICY_AT} style={{ marginTop: 12 }} bodyStyle={{ padding: "24px 28px" }}>
                        <Code code={POLICY} sql delay={POLICY_AT + 14} step={3.5} size={16} />
                    </Frame>
                </div>
            </div>
            <div
                style={{
                    marginTop: 22,
                    fontFamily: FONT.mono,
                    fontSize: 16,
                    color: tone.muted,
                    letterSpacing: "0.02em",
                    opacity: ramp(frame, 150, 20),
                }}
            >
                Four lines in the file. A policy in the database. Checked by Postgres on every query.
            </div>
        </>
    );
};
