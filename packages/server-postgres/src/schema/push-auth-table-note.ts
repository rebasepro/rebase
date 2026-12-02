/**
 * What `cora db push` leaves undone on the auth users table, said rather than
 * skipped silently.
 *
 * The users table (`defineAuthTable`, `corabase.users` by default) is the app's
 * and the framework's at once: auth provisions its columns, and the app may
 * add its own. Atlas is kept off it (`frameworkSchemaExcludes`), because a
 * plan against the declaration would drop or retype what auth relies on. So
 * a column the app adds there is added by the server's boot, which adds
 * declared columns and never retypes one, and a column the app retypes there
 * is changed by nothing. The push names both.
 */
import { CORABASE_TABLE_SCHEMA } from "@corabase/types";
import { AUTH_USERS_COLUMNS } from "./auth-users-columns";
import { typesAgree } from "./column-type-drift";
import { renderPgType } from "./plan/render-ddl";
import type { TablePlan } from "./plan/types";

/** A column as the catalogue has it: its name and `format_type`. */
export interface LiveColumn {
    column: string;
    type: string;
}

const FRAMEWORK_COLUMNS: ReadonlySet<string> = new Set(["id", ...AUTH_USERS_COLUMNS.map((spec) => spec.column)]);

/**
 * The lines to print for the auth table `table` against the columns the
 * database has for it, or none: when it lives outside `corabase` (Atlas manages
 * it there), when the database has no such table yet (auth creates it), and
 * when every column the app added is there with a type of the same family.
 * Columns auth owns are left out: their definition is auth's, whatever the
 * declaration says.
 */
export function authTableNotes(table: Pick<TablePlan, "schema" | "table" | "columns">, live: readonly LiveColumn[]): string[] {
    if (table.schema !== CORABASE_TABLE_SCHEMA || live.length === 0) return [];
    const actual = new Map(live.map((column) => [column.column, column.type]));
    const qualified = `${table.schema}.${table.table}`;
    const lines: string[] = [];
    for (const column of table.columns) {
        if (FRAMEWORK_COLUMNS.has(column.column) || column.sqlDefinition !== undefined || column.generated) continue;
        const type = actual.get(column.column);
        const declared = renderPgType(column.type);
        if (type === undefined) {
            lines.push(`    ${qualified}.${column.column}: declared, not in the database yet. The server adds it on its next boot.`);
        } else if (!typesAgree(declared, type)) {
            lines.push(
                `    ${qualified}.${column.column}: declared ${declared}, ${type} in the database. Neither db push nor a boot ` +
                "retypes a column of the users table: change it in a migration (`cora db generate`, then `cora db migrate`)."
            );
        }
    }
    if (lines.length === 0) return [];
    return [`  ${qualified} is the framework's table, and db push does not change it (auth provisions its columns):`, ...lines];
}
