/**
 * `corabase doctor`: tables searched by a full scan of a large table.
 *
 * Without a `search` block, a search — the admin's search box, `?searchString=`,
 * `.search()` — is `ILIKE '%term%'` over every text column. A leading `%`
 * defeats a B-tree, so each one reads the whole table: on 100k posts a search
 * took 326 ms, half for the page and half for its count. Nothing reports it;
 * the box just gets slower as the table grows. This names the tables
 * where that has started to matter, and points at the block that fixes it.
 *
 * A hint, not a failure: it never changes doctor's exit code, and the database
 * is not changed — Corabase does not add a search index on its own.
 *
 * Lives beside `doctor-cli.ts` rather than inside it because that file runs
 * `main()` on import.
 */
import chalk from "chalk";
import { isIlikeSearchable } from "@corabase/common";
import type { TableDescriptor } from "@corabase/types";
import { loadTables } from "./load-tables";
import { buildTableSearchColumnSpec } from "./search-column";

/** Above this many rows an unindexed search is worth a word. */
export const UNINDEXED_SEARCH_ROWS = 10_000;

/** A table whose search would be `ILIKE` over these columns. */
export interface IlikeSearchedTable {
    slug: string;
    schema: string;
    table: string;
    /** The keys of the text columns the search reads. */
    fields: string[];
}

/**
 * The tables a search reaches without an index: no `search` block (or one
 * that does not build), and at least one column the default search reads —
 * text, without `.oneOf()` ({@link isIlikeSearchable}, the rule the search
 * conditions use).
 */
export function ilikeSearchedTables(tables: readonly TableDescriptor[]): IlikeSearchedTable[] {
    const found: IlikeSearchedTable[] = [];
    for (const table of tables) {
        if (table.kind === "view") continue;
        let indexed: boolean;
        try {
            indexed = buildTableSearchColumnSpec(table) !== undefined;
        } catch {
            // A block that does not build is reported by the boot; the search
            // falls back to ILIKE meanwhile, so it counts as none here.
            indexed = false;
        }
        if (indexed) continue;
        const fields = table.columns.filter(column => isIlikeSearchable(column)).map(column => column.key);
        if (fields.length === 0) continue;
        found.push({ slug: table.slug, schema: table.schema, table: table.table, fields });
    }
    return found;
}

/** Those of `candidates` whose table holds more than `threshold` rows, by estimate. */
export function unindexedSearchFindings(
    candidates: IlikeSearchedTable[],
    rowEstimates: ReadonlyMap<string, number>,
    threshold: number = UNINDEXED_SEARCH_ROWS
): (IlikeSearchedTable & { rows: number })[] {
    return candidates
        .map(candidate => ({ ...candidate, rows: rowEstimates.get(`${candidate.schema}.${candidate.table}`) ?? 0 }))
        .filter(candidate => candidate.rows > threshold);
}

/**
 * Row counts by `schema.table`, estimated — `pg_class.reltuples`, or the
 * statistics collector's live-tuple count when the table was never analysed.
 * Nothing is scanned: counting the tables this is about would be the cost it
 * warns of.
 */
export async function estimateRowCounts(
    query: (text: string, values: unknown[]) => Promise<{ rows: { schema: string; table: string; rows: string | number }[] }>,
    schemas: string[]
): Promise<Map<string, number>> {
    const { rows } = await query(
        `SELECT n.nspname AS schema, c.relname AS table,
                GREATEST(c.reltuples, COALESCE(s.n_live_tup, 0), 0)::bigint AS rows
         FROM pg_class c
         JOIN pg_namespace n ON n.oid = c.relnamespace
         LEFT JOIN pg_stat_user_tables s ON s.relid = c.oid
         WHERE c.relkind IN ('r', 'p') AND n.nspname = ANY($1)`,
        [schemas]
    );
    return new Map(rows.map(row => [`${row.schema}.${row.table}`, Number(row.rows)]));
}

/** The report, one warning per table. */
export function formatUnindexedSearches(findings: (IlikeSearchedTable & { rows: number })[]): string[] {
    if (findings.length === 0) return [];
    const lines = ["", chalk.yellow(`  ⚠ ${findings.length} table(s) searched by reading the whole table:`)];
    for (const finding of findings) {
        lines.push(chalk.yellow(
            `     • ${finding.slug} — about ${finding.rows.toLocaleString("en-US")} rows, no \`search\` block: a search is ` +
            `ILIKE '%term%' over ${finding.fields.join(", ")}`
        ));
    }
    lines.push(chalk.gray(
        "    Each search reads every row, and its count reads them again. A `search` block indexes it\n" +
        "    (full-text, or `mode: \"hybrid\"` for substrings too): https://corabase.dev/docs/backend/search"
    ));
    return lines;
}

/**
 * Print the warning for the project at `schemaDir`, against
 * `databaseUrl`. Never throws and never fails the run: it is a hint, and a
 * check that could not run says so in one grey line.
 */
export async function runSearchScaleCheck(schemaDir: string, databaseUrl?: string): Promise<void> {
    if (!databaseUrl) return;
    const { Client } = await import("pg");
    const client = new Client({ connectionString: databaseUrl });
    try {
        const candidates = ilikeSearchedTables((await loadTables(schemaDir)).map(table => table.descriptor));
        if (candidates.length === 0) return;
        await client.connect();
        const estimates = await estimateRowCounts(
            (text, values) => client.query(text, values),
            [...new Set(candidates.map(candidate => candidate.schema))]
        );
        for (const line of formatUnindexedSearches(unindexedSearchFindings(candidates, estimates))) console.log(line);
    } catch (err) {
        console.log(chalk.gray(`  ⏭ Search on large tables: not checked (${err instanceof Error ? err.message : String(err)})`));
    } finally {
        await client.end().catch(() => undefined);
    }
}
