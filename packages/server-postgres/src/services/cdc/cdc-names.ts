/**
 * The names of the triggers change capture attaches, apart from the code that
 * attaches them: schema reads and branch diffs leave these out, and they must
 * not import the capture module (it reaches back into the schema code).
 */

/** Name of the per-table row-level trigger (unqualified — triggers are namespaced by table). */
export const CDC_TRIGGER_NAME = "cora_cdc_trigger";

/** The statement-level triggers a plain table gets, one per event. */
export const CDC_STATEMENT_TRIGGER_NAMES = {
    insert: "cora_cdc_insert",
    update: "cora_cdc_update",
    delete: "cora_cdc_delete",
    truncate: "cora_cdc_truncate"
} as const;

/**
 * The trigger names 0.41 and earlier attached, the row trigger first. Owned by
 * change capture like its own: a table carrying one is re-attached under the
 * current names.
 */
export const LEGACY_CDC_TRIGGER_NAMES: readonly string[] = [
    "rebase_cdc_trigger", "rebase_cdc_insert", "rebase_cdc_update", "rebase_cdc_delete", "rebase_cdc_truncate"
];

/** Every trigger name change capture owns, whichever level a table is at, the pre-rename ones included. */
export const ALL_CDC_TRIGGER_NAMES: readonly string[] = [
    CDC_TRIGGER_NAME,
    ...Object.values(CDC_STATEMENT_TRIGGER_NAMES),
    ...LEGACY_CDC_TRIGGER_NAMES
];

/**
 * {@link ALL_CDC_TRIGGER_NAMES} as a SQL list of literals: what a diff of two
 * databases or a read of a schema's objects leaves out, so a table one boot
 * instrumented under the current names and another under the old ones is not
 * reported as drift.
 */
export const CDC_TRIGGER_NAMES_SQL = ALL_CDC_TRIGGER_NAMES.map((name) => `'${name}'`).join(", ");
