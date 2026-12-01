/**
 * `db push` refuses, before Atlas, a column whose DEFAULT calls a `rebase.*`
 * function: Atlas cannot build one (see `corabaseFunctionDefaults`). End to end
 * in `e2e/db-push-safety.test.ts`.
 */
import { corabaseFunctionDefaults, corabaseFunctionDefaultsProblem } from "../src/schema/generate-files";

const ddl = `CREATE TABLE IF NOT EXISTS "public"."memos" (
    "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    "author" text DEFAULT cora.uid(),
    "tenant" text DEFAULT (cora.jwt() ->> 'tenant'),
    "legacy" text DEFAULT rebase.uid(),
    "body" text
);

CREATE TABLE IF NOT EXISTS "public"."plain" (
    "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    "note" text DEFAULT 'cora.uid() is just text here'
);`;

describe("corabaseFunctionDefaults", () => {
    it("finds every column whose default calls a rebase function, and nothing else", () => {
        expect(corabaseFunctionDefaults(ddl)).toEqual([
            { table: "public.memos", column: "author", expression: "cora.uid()" },
            { table: "public.memos", column: "tenant", expression: "(cora.jwt() ->> 'tenant')" },
            // The pre-0.40 name, which the compatibility schema wraps: the same problem.
            { table: "public.memos", column: "legacy", expression: "rebase.uid()" }
            // Not `plain.note`: its default only mentions the function in a string.
        ]);
    });

    it("names the column and the remedy, and says nothing when there is none", () => {
        const problem = corabaseFunctionDefaultsProblem(ddl) ?? "";
        expect(problem).toMatch(/public\.memos\.author {2}DEFAULT cora\.uid\(\)/);
        expect(problem).toMatch(/onCreateUser/);
        expect(corabaseFunctionDefaultsProblem(`CREATE TABLE "public"."t" (\n    "id" uuid DEFAULT gen_random_uuid()\n);`)).toBeUndefined();
    });
});
