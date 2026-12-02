
import { IconForView, useStudioCollectionRegistry, useStudioSidePanelController, useTableDescriptors } from "@corabase/app";
type StudioBridgeCollection = NonNullable<ReturnType<ReturnType<typeof useStudioCollectionRegistry>["getCollection"]>>;
import React, { useState, useEffect, useCallback, useRef, useMemo } from "react";
import {
    Alert,
    Button,
    type CellRendererParams,
    Checkbox,
    Chip,
    ChevronDownIcon,
    CircularProgress,
    cls,
    DatabaseIcon,
    defaultBorderMixin,
    Dialog,
    DialogActions,
    DialogContent,
    DialogTitle,
    HeartIcon,
    IconButton,
    iconSize,
    InputLabel,
    isKeyHandled,
    Label,
    Menu,
    MenuIcon,
    MenuItem,
    MoreVerticalIcon,
    Paper,
    PencilIcon,
    PlayIcon,
    PlusIcon,
    ResizablePanels,
    SquareIcon,
    Select,
    SelectItem,
    Tab,
    Tabs,
    TerminalIcon,
    TextField,
    ToggleButtonGroup,
    Tooltip,
    Typography,
    VirtualTable,
    VirtualTableColumn,
    XIcon
} from "@corabase/ui";

import { useApiBase, useApiConfig, useCorabaseContext, useSnackbarController, ConfirmationDialog, ErrorView, useTranslation } from "@corabase/app";
import { isArrayValue, isRecordValue, readStoredJson, readStoredString, writeStoredJson, writeStoredString } from "@corabase/utils";
import { MonacoEditor, type MonacoEditorHandle } from "./MonacoEditor";
import { FixedEditorOverlay } from "./FixedEditorOverlay";
import { SQLEditorSidebar, type Snippet } from "./SQLEditorSidebar";
import { buildExplainAnalyzeScript, buildExplainSql, formatSql, keepLatestColumnWidths, needsDestructiveConfirmation, quoteIdentifier, groupSchemaRows, quoteTableName, rememberColumnWidth, resolveCellEdit, resolveQueryCollections, resultsToCsv, typedJsonRows, withAutoLimit, type CellEditResolution, type ColumnWidthsByQuery, type ResolvedQueryCollection, type ResultProvenance } from "../../utils/sql_utils";
import { ExplainVisualizer } from "./ExplainVisualizer";
import { SqlParamsPanel } from "./SqlParamsPanel";
import { ResultChart } from "./ResultChart";
import { useSqlSnippets, type SqlSnippetRemote } from "./useSqlSnippets";
import { explainResultOfRows } from "../../utils/explain_plan";
import { missingSqlParameters, sqlParameterNames, substituteSqlParameters, type SqlParameterValue } from "../../utils/sql_params";

import type { SQLEditorColumnInfo, TableInfo } from "./sql_editor_types";
import type { SqlScriptNotice, SqlScriptResult } from "@corabase/types";

export type { SQLEditorColumnInfo, TableInfo };

const QueryLoadingView = () => {
    const [elapsed, setElapsed] = useState(0);

    useEffect(() => {
        const start = Date.now();
        let timeoutId: ReturnType<typeof setTimeout> | null = null;
        let cancelled = false;

        const tick = () => {
            if (cancelled) return;
            if (document.visibilityState === "visible") {
                setElapsed(Date.now() - start);
            }
            timeoutId = setTimeout(tick, 100);
        };

        tick();

        const handleVisibility = () => {
            if (document.visibilityState === "visible") {
                setElapsed(Date.now() - start);
            }
        };
        document.addEventListener("visibilitychange", handleVisibility);

        return () => {
            cancelled = true;
            if (timeoutId) clearTimeout(timeoutId);
            document.removeEventListener("visibilitychange", handleVisibility);
        };
    }, []);

    return (
        <div className="flex-grow flex items-center justify-center">
            <div className="text-center">
                <CircularProgress size="medium"/>
                <Typography variant="body2" className="mt-4 text-text-secondary dark:text-text-secondary-dark font-mono tracking-tight animate-pulse">
                    EXECUTING QUERY...
                </Typography>
                <div className="mt-2 text-xs font-mono text-text-disabled dark:text-text-disabled-dark">
                    {(elapsed / 1000).toFixed(1)}s elapsed
                </div>
            </div>
        </div>
    );
};

const STORAGE_KEY_TABS = "corabase_sql_tabs";
const STORAGE_KEY_ACTIVE_TAB = "corabase_sql_active_tab";

// The box a result cell is edited in, shared with the Table Editor's rows grid.
export { FixedEditorOverlay };

const getStoragePrefix = (baseUrl?: string) => {
    if (!baseUrl) return "default";
    return baseUrl.replace(/^https?:\/\//, "").replace(/[^a-zA-Z0-9]/g, "_");
};

/** Where a statement runs: the database, and the role it runs as. */
type SQLConnection = { database?: string; role?: string };

/** The part of a tab that is persisted; the rest is per-session. */
type StoredTab = {
    id: string;
    name: string;
    sql: string;
    database?: string;
    role?: string;
};

/**
 * Whether a stored entry is a tab this release can restore. Storage holds
 * whatever the last version to run wrote, so the fields are checked rather
 * than assumed.
 */
function isStoredTab(value: unknown): value is StoredTab {
    if (typeof value !== "object" || value === null) return false;
    const tab = value as Record<string, unknown>;
    return typeof tab.id === "string"
        && typeof tab.name === "string"
        && typeof tab.sql === "string";
}

/**
 * One statement's result, of a run that returned more than one: each is a
 * tab of its own over the result grid.
 */
type ResultSetView = {
    rows: Record<string, unknown>[];
    provenance: ResultProvenance;
    command?: string;
    rowCount?: number;
    /** See the tab's `truncatedFrom`. */
    truncatedFrom: number | null;
};

/** The statements of a run, when it reported more than one; `null` for a run of one. */
function resultSetsOf(run: SqlScriptResult | undefined): ResultSetView[] | null {
    if (!run?.statements || run.statements.length < 2) return null;
    return run.statements.map(statement => ({
        rows: statement.rows,
        provenance: { columns: statement.columns, tables: statement.tables },
        command: statement.command,
        rowCount: statement.rowCount,
        truncatedFrom: statement.truncated ? statement.rowCount ?? null : null
    }));
}

/** What a tab holds of its runs: nothing yet. */
const noRun = () => ({
    results: null,
    loading: false,
    error: null,
    execTime: null,
    lastExecutedSql: null,
    lastExecutedConnection: null,
    ranAs: null,
    lastProvenance: null,
    notices: [],
    truncatedFrom: null,
    resultSets: null,
    activeResultIndex: 0,
    planAnalyzed: false,
    paramValues: {}
});

export interface SQLEditorProps {
    /**
     * SQL another view sent to the console — `/sql?sqlDraft=…` — opened in a
     * new tab; {@link onDraftConsumed} is then called, once per draft, to
     * take it out of the URL.
     */
    incomingDraft?: string | null;
    onDraftConsumed?: () => void;
    /** The project's snippet store. Without it, snippets stay in this browser. */
    snippetRemote?: SqlSnippetRemote;
}

export const SQLEditor = ({ incomingDraft, onDraftConsumed, snippetRemote }: SQLEditorProps = {}) => {
    const { databaseAdmin, client } = useCorabaseContext();
    const sidePanelController = useStudioSidePanelController();
    const snackbarController = useSnackbarController();
    // Which tables a row can be opened as: the server's tables, by SQL name,
    // opened with the CMS collection their slug resolves to. Without a CMS on
    // the page the bridge resolves nothing, and no row is offered.
    const collectionRegistry = useStudioCollectionRegistry();
    const { tables: declaredTables } = useTableDescriptors();
    const collectionFor = useCallback(
        (slug: string): StudioBridgeCollection | undefined => collectionRegistry.getCollection(slug),
        [collectionRegistry]
    );

    const { t } = useTranslation();

    const projectPrefix = useMemo(() => getStoragePrefix(client?.baseUrl), [client?.baseUrl]);

    // Schema state
    const [schemas, setSchemas] = useState<Record<string, TableInfo[]>>({});
    const [isSchemaLoading, setIsSchemaLoading] = useState(true);
    const schemaFetchedRef = useRef(false);
    const [schemaError, setSchemaError] = useState<string | null>(null);

    // Connection state
    const [selectedDatabase, setSelectedDatabase] = useState<string | undefined>(() => {
        const projectPrefixSync = client?.baseUrl ? client.baseUrl.replace(/^https?:\/\//, "").replace(/[^a-zA-Z0-9]/g, "_") : "default";
        return readStoredString(`corabase_sql_selected_db_${projectPrefixSync}`) || undefined;
    });
    const [selectedRole, setSelectedRole] = useState<string | undefined>(() => {
        const projectPrefixSync = client?.baseUrl ? client.baseUrl.replace(/^https?:\/\//, "").replace(/[^a-zA-Z0-9]/g, "_") : "default";
        return readStoredString(`corabase_sql_selected_role_${projectPrefixSync}`) || undefined;
    });

    const [availableDatabases, setAvailableDatabases] = useState<string[]>([]);
    /**
     * The database the app reads and writes — the one the CMS opens a record
     * on. Rows read anywhere else are not that record.
     */
    const [appDatabase, setAppDatabase] = useState<string | undefined>(undefined);
    const [availableRoles, setAvailableRoles] = useState<string[]>([]);
    /**
     * Who every statement runs as, once a run has shown that the server does
     * not switch roles (`DISABLE_DB_ROLE_SWITCHING`): the role picker then
     * changes nothing, and says so.
     */
    const [connectionOwner, setConnectionOwner] = useState<string | null>(null);
    const [isLoadingConfig, setIsLoadingConfig] = useState(true);
    const [connectionConfigError, setConnectionConfigError] = useState<string | null>(null);

    // Tabbed interface state
    const [tabs, setTabs] = useState<Array<{
        id: string,
        name: string,
        sql: string,
        database?: string,
        role?: string,
        results: Record<string, unknown>[] | null,
        loading: boolean,
        error: string | null,
        execTime: number | null,
        lastExecutedSql: string | null,
        /**
         * The database and role `lastExecutedSql` ran on: the rows on screen
         * were read there, and an edit of one is written there or not at all.
         */
        lastExecutedConnection: SQLConnection | null,
        /**
         * The role the server says the rows on screen were read as — the
         * role picked, unless the server runs every statement as the
         * connection owner. `null` when it did not say.
         */
        ranAs: string | null,
        /**
         * What the database said about the rows on screen: each column's
         * name, and the table column it was read from. An edit is written
         * back by this, and refused without it.
         */
        lastProvenance: ResultProvenance | null,
        /**
         * What the database said while the last run ran — `there is no
         * transaction in progress` for a ROLLBACK that ended nothing, which
         * otherwise reads as a plain success.
         */
        notices: SqlScriptNotice[],
        /**
         * How many rows the last statement returned, when the server sent
         * only its first ones — see `SqlScriptResult.truncated`. `null` when
         * the rows on screen are all of them.
         */
        truncatedFrom: number | null,
        /**
         * Every statement's result, when the last run returned more than one;
         * the fields above are then the one at {@link activeResultIndex}.
         */
        resultSets: ResultSetView[] | null,
        activeResultIndex: number,
        /** The plan on screen was timed by running the statement (EXPLAIN ANALYZE). */
        planAnalyzed: boolean,
        /** What the `:name` placeholders of the tab's SQL are filled in with. */
        paramValues: Readonly<Record<string, SqlParameterValue>>
    }>>(() => {
        const projectPrefixSync = getStoragePrefix(client?.baseUrl);
        // This runs during the first render, so anything it throws takes the
        // whole editor down — and the value that threw is still in storage on
        // reload. `readStoredJson` turns unreadable and wrong-shaped state into
        // the default set of tabs instead, and `isStoredTab` drops the
        // individual entries an older release wrote differently: a tab with no
        // `id` never matches the active tab and cannot be closed.
        const saved = readStoredJson<unknown[]>(
            `corabase_sql_tabs_${projectPrefixSync}`,
            { fallback: [], accept: isArrayValue }
        );
        const restored = saved.filter(isStoredTab).map(t => ({
            ...t,
            ...noRun()
        }));
        if (restored.length > 0) return restored;
        return [{
            id: "1",
            name: "Query 1",
            sql: "SELECT * FROM ",
            database: readStoredString(`corabase_sql_selected_db_${projectPrefixSync}`) || undefined,
            role: readStoredString(`corabase_sql_selected_role_${projectPrefixSync}`) || undefined,
            ...noRun()
        }];
    });
    const [activeTabId, setActiveTabId] = useState<string>(() => {
        const stored = readStoredString(`corabase_sql_active_tab_${getStoragePrefix(client?.baseUrl)}`);
        // A stored id that names none of the tabs — the tabs' own write did
        // not land — would leave the editor on the first tab while every edit
        // went to a tab that is not there.
        return stored && tabs.some(t => t.id === stored) ? stored : tabs[0].id;
    });

    const activeTab = tabs.find(t => t.id === activeTabId) || tabs[0];

    // Helper to update active tab state
    const updateActiveTab = useCallback((update: Partial<typeof activeTab>) => {
        setTabs(prev => prev.map(t => t.id === activeTabId ? { ...t,
...update } : t));
    }, [activeTabId]);

    const sql = activeTab.sql;
    const results = activeTab.results;
    const loading = activeTab.loading;
    const error = activeTab.error;
    const execTime = activeTab.execTime;
    /**
     * The SQL whose rows are on screen, which their column widths are kept
     * under. Not the text being typed: keyed by that, every keystroke handed
     * the grid other widths, and every visible cell was drawn again.
     */
    const resultSql = activeTab.lastExecutedSql ?? "";

    const setSql = (newSql: string) => updateActiveTab({ sql: newSql });
    const setResults = (newResults: Record<string, unknown>[] | null) => updateActiveTab({ results: newResults });
    const setLoading = (newLoading: boolean) => updateActiveTab({ loading: newLoading });
    const setError = (newError: string | null) => updateActiveTab({ error: newError });

    useEffect(() => {
        let mounted = true;
        const fetchConnectionConfig = async () => {
            if (!databaseAdmin?.fetchAvailableDatabases || !databaseAdmin?.fetchAvailableRoles || !databaseAdmin?.executeSql) {
                setConnectionConfigError(t("studio_sql_sql_not_supported"));
                setIsLoadingConfig(false);
                return;
            }

            try {
                const [dbs, roles, currentDbFromApi, currentUserResult] = await Promise.all([
                    databaseAdmin.fetchAvailableDatabases(),
                    databaseAdmin.fetchAvailableRoles(),
                    typeof databaseAdmin?.fetchCurrentDatabase === "function" ? databaseAdmin.fetchCurrentDatabase() : Promise.resolve(undefined),
                    databaseAdmin.executeSql("SELECT current_user AS role").catch(() => [])
                ]);

                if (mounted) {
                    setAvailableDatabases(dbs);
                    setAvailableRoles(roles);
                    setAppDatabase(currentDbFromApi);

                    const loadedDb = readStoredString(`corabase_sql_selected_db_${projectPrefix}`) || undefined;
                    const loadedRole = readStoredString(`corabase_sql_selected_role_${projectPrefix}`) || undefined;

                    const initialActiveTabId = readStoredString(`corabase_sql_active_tab_${projectPrefix}`) || "1";
                    // The old guard caught a parse failure but not a parse
                    // *success* of the wrong shape, and the `.find` below sat
                    // outside it — so an object where an array was expected
                    // still threw.
                    const initialTabs = readStoredJson<Array<{ id?: string; database?: string; role?: string }>>(
                        `corabase_sql_tabs_${projectPrefix}`,
                        { fallback: [], accept: isArrayValue }
                    );
                    const currentActiveTab = initialTabs.find(t => t.id === initialActiveTabId);

                    let actualDb = currentActiveTab?.database || loadedDb;
                    if (actualDb && !dbs.includes(actualDb)) actualDb = undefined;
                    if (!actualDb && dbs.length > 0) {
                        actualDb = currentDbFromApi && dbs.includes(currentDbFromApi) ? currentDbFromApi : dbs[0];
                    }

                    if (actualDb) {
                        setSelectedDatabase(actualDb);
                        writeStoredString(`corabase_sql_selected_db_${projectPrefix}`, actualDb);
                        setTabs(prev => prev.map(t => t.id === initialActiveTabId && (!t.database || !dbs.includes(t.database)) ? { ...t,
database: actualDb } : t));
                    }

                    const currentUser = (currentUserResult?.[0] as Record<string, unknown> | undefined)?.role as string | undefined;
                    let actualRole = currentActiveTab?.role || loadedRole;

                    if (actualRole && !roles.includes(actualRole)) actualRole = undefined;
                    if (!actualRole && roles.length > 0) {
                        if (currentUser && roles.includes(currentUser)) {
                            actualRole = currentUser;
                        } else {
                            actualRole = roles.includes("postgres") ? "postgres" : roles[0];
                        }
                    }

                    if (actualRole) {
                        setSelectedRole(actualRole);
                        writeStoredString(`corabase_sql_selected_role_${projectPrefix}`, actualRole);
                        setTabs(prev => prev.map(t => t.id === initialActiveTabId && (!t.role || !roles.includes(t.role)) ? { ...t,
role: actualRole } : t));
                    }
                }
            } catch (err: unknown) {
                console.error("Failed to fetch databases or roles:", err);
                if (mounted) {
                    const message = err instanceof Error ? err.message : String(err);
                    setConnectionConfigError(t("studio_sql_fetch_error", { message }));
                }
            } finally {
                if (mounted) {
                    setIsLoadingConfig(false);
                }
            }
        };

        fetchConnectionConfig();

        return () => { mounted = false; };
    }, [databaseAdmin, projectPrefix]);

    const handleDatabaseChange = (db: string, tabId?: string) => {
        setSelectedDatabase(db);
        writeStoredString(`corabase_sql_selected_db_${projectPrefix}`, db);
        setTabs(prev => prev.map(t => t.id === (tabId || activeTabId) ? { ...t,
database: db } : t));
        // Reset so the schema will be re-fetched for the new database
        schemaFetchedRef.current = false;
    };

    const handleRoleChange = (role: string, tabId?: string) => {
        setSelectedRole(role);
        writeStoredString(`corabase_sql_selected_role_${projectPrefix}`, role);
        setTabs(prev => prev.map(t => t.id === (tabId || activeTabId) ? { ...t,
role } : t));
    };

    const handleTabChange = useCallback((newTabId: string) => {
        setActiveTabId(newTabId);
        const newTab = tabs.find(t => t.id === newTabId);
        if (newTab) {
            if (newTab.database && newTab.database !== selectedDatabase) {
                setSelectedDatabase(newTab.database);
                writeStoredString(`corabase_sql_selected_db_${projectPrefix}`, newTab.database);
                schemaFetchedRef.current = false;
            } else if (!newTab.database && selectedDatabase) {
                setTabs(prev => prev.map(t => t.id === newTabId ? { ...t,
database: selectedDatabase } : t));
            }

            if (newTab.role && newTab.role !== selectedRole) {
                setSelectedRole(newTab.role);
                writeStoredString(`corabase_sql_selected_role_${projectPrefix}`, newTab.role);
            } else if (!newTab.role && selectedRole) {
                setTabs(prev => prev.map(t => t.id === newTabId ? { ...t,
role: selectedRole } : t));
            }
        }
    }, [tabs, selectedDatabase, selectedRole, projectPrefix]);

    /**
     * The latest schema read asked for. Only its answer is shown: a read of
     * the database picked before can answer after the one picked now, and
     * would list — and offer to complete — that database's tables under this
     * one.
     */
    const schemaRequestRef = useRef(0);

    const fetchSchema = useCallback(async () => {
        const request = ++schemaRequestRef.current;
        const isCurrent = () => request === schemaRequestRef.current;
        if (!databaseAdmin?.executeSql) {
            setSchemaError(t("studio_sql_sql_not_supported"));
            setIsSchemaLoading(false);
            return;
        }

        setIsSchemaLoading(true);
        setSchemaError(null);
        try {
            const sql = `
                SELECT 
                    c.table_schema as schema, 
                    c.table_name as "table", 
                    c.column_name as "column",
                    c.data_type as "data_type",
                    CASE WHEN kcu.column_name IS NOT NULL THEN true ELSE false END as "is_pk"
                FROM 
                    information_schema.columns c
                LEFT JOIN information_schema.table_constraints tc
                    ON tc.table_schema = c.table_schema 
                    AND tc.table_name = c.table_name 
                    AND tc.constraint_type = 'PRIMARY KEY'
                LEFT JOIN information_schema.key_column_usage kcu
                    ON kcu.constraint_name = tc.constraint_name
                    AND kcu.table_schema = tc.table_schema
                    AND kcu.table_name = tc.table_name
                    AND kcu.column_name = c.column_name
                WHERE 
                    c.table_schema NOT IN ('information_schema', 'pg_catalog')
                ORDER BY 
                    c.table_schema, c.table_name, c.ordinal_position;
            `;
            // Pass the selected database so schema introspection targets the right DB.
            const result = await databaseAdmin!.executeSql!(sql, { database: selectedDatabase });
            if (!isCurrent()) return;

            const processGrouped = (data: Record<string, unknown>[]) => {
                setSchemas(groupSchemaRows(data));
            };

            if (!result || !Array.isArray(result)) {
                if (result && typeof result === "object" && "rows" in result && Array.isArray((result as { rows: Record<string, unknown>[] }).rows)) {
                    processGrouped((result as { rows: Record<string, unknown>[] }).rows);
                } else {
                    setSchemaError(t("studio_sql_unexpected_format", { type: typeof result }));
                    setSchemas({});
                }
            } else if (result.length === 0) {
                setSchemas({});
                setSchemaError(t("studio_sql_no_tables"));
            } else {
                processGrouped(result);
            }

            schemaFetchedRef.current = true;
        } catch (e: unknown) {
            if (!isCurrent()) return;
            console.error("Schema fetch error:", e);
            const message = e instanceof Error ? e.message : String(e);
            setSchemaError(t("studio_sql_schema_fetch_error", { message }));
        } finally {
            if (isCurrent()) setIsSchemaLoading(false);
        }
    }, [databaseAdmin, selectedDatabase]);

    useEffect(() => {
        // Fetch schema after config finishes loading, and re-fetch when the selected database changes.
        if (!isLoadingConfig && !schemaFetchedRef.current) {
            fetchSchema();
        }
    }, [fetchSchema, isLoadingConfig, selectedDatabase]);

    const [autoLimit, setAutoLimit] = useState(true);
    const [isConfirmDialogOpen, setIsConfirmDialogOpen] = useState(false);
    const [pendingAction, setPendingAction] = useState<(() => void) | null>(null);

    // Inline editing state
    /**
     * The cell being edited, and the text its editor opened with — what
     * closing the editor unchanged is compared against.
     */
    const [editingCell, setEditingCell] = useState<{ rowIndex: number, columnKey: string, initialValue: string } | null>(null);

    const isCurrentConnection = useCallback((connection: SQLConnection | null): connection is SQLConnection =>
        connection !== null && connection.database === selectedDatabase && connection.role === selectedRole,
    [selectedDatabase, selectedRole]);

    /**
     * Which stored cell a result cell is — by what the database said about the
     * last run's columns, and nothing else.
     */
    const resolveEdit = useCallback((columnKey: string): CellEditResolution => {
        if (!activeTab.lastExecutedSql || !activeTab.lastProvenance) {
            return { refusal: { key: "studio_sql_edit_computed_column", params: { column: columnKey } } };
        }
        return resolveCellEdit(activeTab.lastExecutedSql, activeTab.lastProvenance, columnKey);
    }, [activeTab.lastExecutedSql, activeTab.lastProvenance]);

    const handleDoubleClick = useCallback((rowIndex: number, columnKey: string, initialValue: string, rowData: Record<string, unknown>) => {
        if (!activeTab.lastExecutedSql) {
            snackbarController.open({
                type: "error",
                message: t("studio_sql_cannot_edit_missing_query")
            });
            return;
        }

        // The rows were read on one database as one role; the schema the key
        // is resolved against, and the UPDATE, are the selected ones.
        if (!isCurrentConnection(activeTab.lastExecutedConnection)) {
            snackbarController.open({
                type: "error",
                message: t("studio_sql_cannot_edit_other_connection")
            });
            return;
        }

        const resolution = resolveEdit(columnKey);
        if (!resolution.target) {
            snackbarController.open({
                type: "error",
                message: t(resolution.refusal.key, resolution.refusal.params)
            });
            return;
        }

        // A key read as NULL — the missing side of an outer join — finds no row.
        const missingPKs = resolution.target.key.filter(
            pk => rowData[pk.resultColumn] === undefined || rowData[pk.resultColumn] === null
        );
        if (missingPKs.length > 0) {
            snackbarController.open({
                type: "error",
                message: t("studio_sql_missing_pk", { columns: missingPKs.map(pk => `"${pk.resultColumn}"`).join(", ") })
            });
            return;
        }

        setEditingCell({ rowIndex,
columnKey,
initialValue });
    }, [activeTab.lastExecutedSql, activeTab.lastExecutedConnection, isCurrentConnection, resolveEdit, snackbarController, t]);

    const handleCellSave = useCallback(async (text: string, rowData: Record<string, unknown>, columnKey: string, rowIndex: number) => {
        if (!editingCell || !activeTab.lastExecutedSql) return;

        setEditingCell(null); // Optimistically close

        // Compared as text, against the text the editor opened with: a cell
        // holding '' and a NULL one both open empty, and closing either
        // untouched is not an edit.
        if (text === editingCell.initialValue) return;
        // A box emptied by hand stores NULL, which the grid then draws as
        // NULL — what is on screen is what was stored.
        const newValue = text === "" ? null : text;

        const connection = activeTab.lastExecutedConnection;
        if (!isCurrentConnection(connection)) {
            snackbarController.open({ type: "error",
message: t("studio_sql_cannot_edit_other_connection") });
            return;
        }

        const resolution = resolveEdit(columnKey);
        if (!resolution.target) {
            snackbarController.open({ type: "error",
message: t(resolution.refusal.key, resolution.refusal.params) });
            return;
        }
        const target = resolution.target;
        const tabId = activeTab.id;
        const editedProvenance = activeTab.lastProvenance;

        const formatValue = (val: unknown) => {
            if (val === null || val === undefined) return "NULL";
            if (typeof val === "number") return val;
            if (typeof val === "boolean") return val ? "TRUE" : "FALSE";
            return `'${String(val).replace(/'/g, "''")}'`;
        };

        // The table and column the database said the cell was read from, in
        // the schema it said — never a name read off the query, which
        // resolves through the search path or belongs to another table.
        const whereConditions = target.key.map(
            pk => `${quoteIdentifier(pk.column)} = ${formatValue(rowData[pk.resultColumn])}`
        ).join(" AND ");

        const updateSql = `UPDATE ${quoteTableName(target.table, target.schema)} SET ${quoteIdentifier(target.column)} = ${formatValue(newValue)} WHERE ${whereConditions};`;

        try {
            // Through the script door, for the row count its answer carries.
            // An UPDATE that matches no row succeeds as far as the database
            // is concerned — a policy that lets the role read the row but not
            // update it, a row changed or deleted since it was read — and is
            // not an edit. Only a backend that describes its results reaches
            // here at all: without that, no cell resolves to a table column.
            const run = await databaseAdmin?.runSqlScript?.(updateSql, { database: connection.database,
role: connection.role });
            if (!run?.rowCount) {
                snackbarController.open({
                    type: "error",
                    message: t("studio_sql_update_no_row")
                });
                return;
            }

            // Drawn into the rows the edit was made in, and only while they
            // are on screen: a run that ended while the UPDATE was in flight
            // put other rows there, and the old ones drawn back over them
            // would be edited next against the new run's columns.
            setTabs(prev => prev.map(tab => {
                if (tab.id !== tabId || tab.lastProvenance !== editedProvenance || !tab.results?.[rowIndex]) return tab;
                const results = [...tab.results];
                results[rowIndex] = { ...results[rowIndex], [columnKey]: newValue };
                return { ...tab, results };
            }));

            snackbarController.open({
                type: "success",
                message: t("studio_sql_row_updated")
            });
        } catch (e: unknown) {
            snackbarController.open({
                type: "error",
                message: t("studio_sql_update_failed", { message: e instanceof Error ? e.message : String(e) })
            });
        }
    }, [editingCell, resolveEdit, activeTab.id, activeTab.lastExecutedSql, activeTab.lastExecutedConnection, activeTab.lastProvenance, isCurrentConnection, databaseAdmin, snackbarController, t]);

    const [columnWidths, setColumnWidths] = useState<ColumnWidthsByQuery>(() => {
        const projectPrefixSync = client?.baseUrl ? client.baseUrl.replace(/^https?:\/\//, "").replace(/[^a-zA-Z0-9]/g, "_") : "default";
        // Trimmed on the way in too: a store written before the bound may
        // hold every query ever resized.
        return keepLatestColumnWidths(readStoredJson<Record<string, unknown>>(
            `corabase_sql_column_widths_${projectPrefixSync}`,
            { fallback: {}, accept: isRecordValue }
        ));
    });
    const { snippets, storage: snippetStorage, createSnippet, setFavorite, deleteSnippet } = useSqlSnippets(projectPrefix, snippetRemote);
    const [history, setHistory] = useState<string[]>([]);
    const [isSaveDialogOpen, setIsSaveDialogOpen] = useState(false);
    const [newSnippetName, setNewSnippetName] = useState("");
    const [shareSnippetWithTeam, setShareSnippetWithTeam] = useState(false);

    // History stays in this browser.
    useEffect(() => {
        setHistory(readStoredJson<string[]>(
            `corabase_sql_history_${projectPrefix}`,
            { fallback: [], accept: isArrayValue }
        ));
    }, [projectPrefix]);

    // Save tabs and active tab to local storage. Tab text is persisted on every
    // edit, so this is the write that reaches the origin's quota first — and a
    // `QuotaExceededError` thrown out of an effect is not something the view
    // can do anything with.
    useEffect(() => {
        const sanitizedTabs = tabs.map(t => ({
            id: t.id,
            name: t.name,
            sql: t.sql,
            database: t.database,
            role: t.role
        }));
        writeStoredJson(`corabase_sql_tabs_${projectPrefix}`, sanitizedTabs);
    }, [tabs, projectPrefix]);

    useEffect(() => {
        writeStoredString(`corabase_sql_active_tab_${projectPrefix}`, activeTabId);
    }, [activeTabId, projectPrefix]);

    const saveHistory = (newHistory: string[]) => {
        setHistory(newHistory);
        writeStoredJson(`corabase_sql_history_${projectPrefix}`, newHistory.slice(-50));
    };

    /** A snippet store's refusal, said rather than lost. */
    const reportSnippetFailure = (e: unknown) => snackbarController.open({
        type: "error",
        message: t("studio_sql_snippet_failed", { message: e instanceof Error ? e.message : String(e) })
    });

    const handleDeleteSnippet = (id: string) => {
        deleteSnippet(id).catch(reportSnippetFailure);
    };

    const handleToggleFavorite = (snippet: Snippet) => {
        setFavorite(snippet.id, !snippet.isFavorite).catch(reportSnippetFailure);
    };

    const handleAddTab = useCallback((initialSql = "SELECT * FROM ") => {
        const newId = Math.random().toString(36).substring(2, 9);

        // Find the next available query number
        let maxNumber = 0;
        tabs.forEach(tab => {
            const match = tab.name.match(/^Query (\d+)$/);
            if (match) {
                const num = parseInt(match[1], 10);
                if (num > maxNumber) maxNumber = num;
            }
        });
        const name = `Query ${maxNumber + 1}`;
        setTabs(prev => [...prev, {
            id: newId,
            name,
            sql: initialSql,
            database: selectedDatabase,
            role: selectedRole,
            ...noRun()
        }]);
        setActiveTabId(newId);
    }, [tabs, selectedDatabase, selectedRole]);

    // SQL another view sent: a tab of its own, then out of the URL. Once per
    // draft — the effect runs twice in development, and a draft read twice
    // opened two tabs.
    const consumedDraftRef = useRef<string | null>(null);
    useEffect(() => {
        if (!incomingDraft) {
            consumedDraftRef.current = null;
            return;
        }
        if (consumedDraftRef.current === incomingDraft) return;
        consumedDraftRef.current = incomingDraft;
        handleAddTab(incomingDraft);
        onDraftConsumed?.();
    }, [incomingDraft, onDraftConsumed, handleAddTab]);

    const handleCloseTab = (id: string, e: React.MouseEvent) => {
        e.stopPropagation();
        if (tabs.length === 1) return;

        const tabIndex = tabs.findIndex(t => t.id === id);
        const newTabs = tabs.filter(t => t.id !== id);
        setTabs(newTabs);

        if (activeTabId === id) {
            // Find a new active tab: the one at the same index, or the last one if we closed the last
            const nextIndex = Math.min(tabIndex, newTabs.length - 1);
            if (newTabs[nextIndex]) {
                setActiveTabId(newTabs[nextIndex].id);
            }
        }
    };

    const handleColumnResize = useCallback(({ key, width }: { key: string, width: number }) => {
        setColumnWidths(prev => {
            const newWidths = rememberColumnWidth(prev, resultSql, key, width);
            writeStoredJson(`corabase_sql_column_widths_${projectPrefix}`, newWidths);
            return newWidths;
        });
    }, [resultSql, projectPrefix]);

    /** The editor, for the text and the selection the toolbar's buttons act on. */
    const editorHandle = useRef<MonacoEditorHandle>(null);

    /**
     * The text in the editor now. Read from the editor, never from the tab's
     * `sql`: an edit reaches the tab only when the console re-renders, so a
     * Run, an Explain or a Format right after a paste acted on the text from
     * before it. The tab's text stands in only until the editor has mounted.
     */
    const currentEditorText = useCallback(
        () => editorHandle.current?.getValue() ?? activeTab.sql,
        [activeTab.sql]
    );

    const handlePrettify = () => {
        setSql(formatSql(currentEditorText()));
    };

    /**
     * The tabs with a run or an explain in flight. A ref, not the tab's
     * `loading`: two Cmd+Enter in a row both read the render before the first
     * set it, and only the button was disabled — so an INSERT ran twice, and
     * the slower answer drew over the newer one.
     */
    const tabsRunningRef = useRef(new Set<string>());

    /**
     * Each tab's run in flight, by tab, for "Cancel run": aborting it rejects
     * the run at once, and a server that can cancels the statement too.
     */
    const runAbortRef = useRef(new Map<string, AbortController>());
    const [cancellableTabs, setCancellableTabs] = useState<ReadonlySet<string>>(new Set());
    const setCancellable = (tabId: string, cancellable: boolean) => setCancellableTabs(previous => {
        const next = new Set(previous);
        if (cancellable) next.add(tabId);
        else next.delete(tabId);
        return next;
    });
    const handleCancelRun = () => runAbortRef.current.get(activeTab.id)?.abort();

    /** `work` on the active tab, unless that tab is already running something. */
    const runOnce = async (tabId: string, work: () => Promise<void>): Promise<void> => {
        if (tabsRunningRef.current.has(tabId)) return;
        tabsRunningRef.current.add(tabId);
        try {
            await work();
        } finally {
            tabsRunningRef.current.delete(tabId);
        }
    };

    /** The placeholders the last run or explain was refused for, marked in the params panel. */
    const [missingParams, setMissingParams] = useState<string[]>([]);

    /**
     * `text` with its `:name` placeholders filled in from the tab's values,
     * or `null` — the run refused, and the empty ones marked — when one has
     * no value.
     */
    const paramValues = activeTab.paramValues;
    const withParameters = useCallback((text: string): string | null => {
        const missing = missingSqlParameters(text, paramValues);
        setMissingParams(missing);
        if (missing.length > 0) {
            updateActiveTab({
                results: null,
                error: t("studio_sql_params_missing", { names: missing.map(name => `:${name}`).join(", ") })
            });
            return null;
        }
        return substituteSqlParameters(text, paramValues);
    }, [paramValues, updateActiveTab, t]);

    const handleExplain = async (analyze = false) => {
        // The selected statement when there is one, as Cmd+Enter runs it.
        // Planned only, unless ANALYZE was asked for — then run, and rolled
        // back: see `buildExplainAnalyzeScript`.
        const text = withParameters(editorHandle.current?.getSelectedText() ?? currentEditorText());
        if (text === null) return;
        const explainSql = analyze ? buildExplainAnalyzeScript(text) : buildExplainSql(text);
        if (!explainSql) {
            updateActiveTab({ results: null,
error: t("studio_sql_explain_single_statement") });
            return;
        }
        await runOnce(activeTab.id, () => analyze ? explainAnalyze(explainSql) : explain(explainSql));
    };

    /** What a plan replaces on screen: nothing left there is a row an edit could write back. */
    const planStarted = {
        loading: true,
        error: null,
        results: null,
        lastExecutedSql: null,
        lastExecutedConnection: null,
        ranAs: null,
        lastProvenance: null,
        notices: [],
        truncatedFrom: null,
        resultSets: null,
        activeResultIndex: 0
    };

    const explain = async (explainSql: string) => {
        updateActiveTab({ ...planStarted, planAnalyzed: false });
        const start = performance.now();
        try {
            if (databaseAdmin?.executeSql) {
                const result = await databaseAdmin.executeSql(explainSql, { database: selectedDatabase,
role: selectedRole });
                updateActiveTab({ results: result,
execTime: Math.round(performance.now() - start) });
            }
        } catch (e: unknown) {
            const message = e instanceof Error ? e.message : String(e);
            updateActiveTab({ error: message || t("studio_sql_error_explaining") });
        } finally {
            updateActiveTab({ loading: false });
        }
    };

    /**
     * Time the statement for real, in a transaction the script rolls back —
     * through the script door, so it can be cancelled like any run.
     */
    const explainAnalyze = async (script: string) => {
        const tabId = activeTab.id;
        if (!databaseAdmin?.runSqlScript) {
            updateActiveTab({ results: null, error: t("studio_sql_explain_analyze_unsupported") });
            return;
        }
        updateActiveTab({ ...planStarted, planAnalyzed: true });
        const start = performance.now();
        const abort = new AbortController();
        runAbortRef.current.set(tabId, abort);
        setCancellable(tabId, true);
        try {
            const run = await databaseAdmin.runSqlScript(script, { database: selectedDatabase, role: selectedRole, signal: abort.signal });
            // The plan is the EXPLAIN's rows, between the BEGIN and the ROLLBACK.
            const explained = run.statements?.find(statement => statement.command === "EXPLAIN");
            if (!explained) {
                updateActiveTab({ error: t("studio_sql_explain_analyze_unsupported") });
                return;
            }
            updateActiveTab({
                results: explained.rows,
                execTime: Math.round(performance.now() - start),
                notices: run.notices
            });
        } catch (e: unknown) {
            const message = e instanceof Error ? e.message : String(e);
            updateActiveTab({ error: abort.signal.aborted ? t("studio_sql_run_cancelled") : message || t("studio_sql_error_explaining") });
        } finally {
            if (runAbortRef.current.get(tabId) === abort) {
                runAbortRef.current.delete(tabId);
                setCancellable(tabId, false);
            }
            updateActiveTab({ loading: false });
        }
    };

    /**
     * Run `statement` — exactly the text the person ran, the selection or the
     * whole of `buffer` — and keep `buffer` in the history.
     */
    const executeRun = useCallback((statement: string, buffer: string) => runOnce(activeTab.id, async () => {
        const sqlToRun = (autoLimit ? withAutoLimit(statement, 1000) : null) ?? statement;

        updateActiveTab({ loading: true,
error: null,
results: null,
notices: [],
truncatedFrom: null,
resultSets: null,
activeResultIndex: 0,
planAnalyzed: false });
        const start = performance.now();
        const tabId = activeTab.id;
        const abort = databaseAdmin?.runSqlScript ? new AbortController() : undefined;
        if (abort) {
            runAbortRef.current.set(tabId, abort);
            setCancellable(tabId, true);
        }

        try {
            if (databaseAdmin?.runSqlScript || databaseAdmin?.executeSql) {
                const connection = { database: selectedDatabase, role: selectedRole };
                // A backend that cannot describe its result still runs the
                // script; nothing in what it returns is said to come from a
                // table, so no cell of it is edited.
                const run = databaseAdmin.runSqlScript
                    ? await databaseAdmin.runSqlScript(sqlToRun, { ...connection, signal: abort?.signal })
                    : undefined;
                const rows: Record<string, unknown>[] = run ? run.rows : await databaseAdmin.executeSql!(sqlToRun, connection);
                const resultSets = resultSetsOf(run);
                updateActiveTab({
                    resultSets,
                    activeResultIndex: resultSets ? resultSets.length - 1 : 0,
                    results: rows,
                    execTime: Math.round(performance.now() - start),
                    lastExecutedSql: sqlToRun,
                    lastExecutedConnection: connection,
                    ranAs: run?.effectiveRole ?? null,
                    lastProvenance: run
                        ? { columns: run.columns, tables: run.tables }
                        : { columns: Object.keys(rows[0] ?? {}).map(name => ({ name })), tables: [] },
                    notices: run?.notices ?? [],
                    truncatedFrom: run?.truncated ? run.rowCount ?? null : null
                });
                // A server that ran the script as someone other than the role
                // picked runs every statement that way: the picker is moot.
                if (run?.effectiveRole && connection.role) {
                    setConnectionOwner(run.effectiveRole !== connection.role ? run.effectiveRole : null);
                }

                if (history[history.length - 1] !== buffer) {
                    saveHistory([...history, buffer]);
                }
            } else {
                updateActiveTab({ error: t("studio_sql_execution_not_supported") });
            }
        } catch (e: unknown) {
            const message = e instanceof Error ? e.message : String(e);
            updateActiveTab({ error: abort?.signal.aborted ? t("studio_sql_run_cancelled") : message || t("studio_sql_error_executing") });
        } finally {
            if (abort && runAbortRef.current.get(tabId) === abort) {
                runAbortRef.current.delete(tabId);
                setCancellable(tabId, false);
            }
            updateActiveTab({ loading: false });
        }
        // `runOnce` reads only a ref.
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }), [activeTab.id, autoLimit, databaseAdmin, history, updateActiveTab, selectedDatabase, selectedRole]);

    /**
     * Run what the editor holds at the moment of the click or the keypress:
     * the selection, or else all of it. The confirmation is asked about that
     * text, and accepting it runs that text — not whatever the buffer holds
     * by then.
     */
    const handleRun = useCallback(async (selectedText?: string) => {
        const buffer = currentEditorText();
        const typed = selectedText || buffer;
        if (!typed.trim()) return;
        // What runs is the text with its placeholders filled in; the history
        // keeps the text as typed.
        const statement = withParameters(typed);
        if (statement === null) return;

        if (needsDestructiveConfirmation(statement)) {
            setPendingAction(() => () => executeRun(statement, buffer));
            setIsConfirmDialogOpen(true);
            return;
        }

        executeRun(statement, buffer);
    }, [currentEditorText, executeRun, withParameters]);

    // Global keybindings
    useEffect(() => {
        const handleKeyDown = (e: KeyboardEvent) => {
            // A layer above the editor (a dialog, a menu) already acted on it.
            if (isKeyHandled(e)) return;
            if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
                // If we are in an input or textarea (except the code editor which handles its own), we might not want to run
                const activeElement = document.activeElement;
                const isInput = activeElement?.tagName === "INPUT" || activeElement?.tagName === "TEXTAREA";
                // If it's the monaco editor textarea, it's fine, let's trigger handleRun
                // Actually the monaco editor already has its own action, so we don't need a global one IF focused in monaco.
                // But wait, if we have both, it might run twice.
                // Let's check if we're focused in monaco.
                const isMonaco = activeElement?.className?.includes("monaco-mouse-cursor-text");

                if (!isMonaco && !isInput) {
                    e.preventDefault();
                    handleRun(editorHandle.current?.getSelectedText());
                }
            }
        };
        window.addEventListener("keydown", handleKeyDown);
        return () => window.removeEventListener("keydown", handleKeyDown);
    }, [handleRun]);

    const handleSaveSnippet = async () => {
        const name = newSnippetName.trim();
        const text = currentEditorText();
        if (!name || !text.trim()) return;
        try {
            await createSnippet({ name, sql: text, visibility: shareSnippetWithTeam ? "team" : "personal" });
        } catch (e: unknown) {
            reportSnippetFailure(e);
            return;
        }
        setNewSnippetName("");
        setShareSnippetWithTeam(false);
        setIsSaveDialogOpen(false);
        snackbarController.open({
            type: "success",
            message: t("studio_sql_snippet_saved", { name })
        });
    };

    const handleExportCSV = () => {
        if (!results || results.length === 0) return;

        const blob = new Blob([resultsToCsv(results)], { type: "text/csv" });
        const url = window.URL.createObjectURL(blob);
        const a = document.createElement("a");
        a.href = url;
        a.download = `query_results_${new Date().toISOString().slice(0, 19)}.csv`;
        a.click();
        window.URL.revokeObjectURL(url);
    };

    const apiConfig = useApiConfig();
    const apiBase = useApiBase();
    const [downloadingFullResult, setDownloadingFullResult] = useState(false);

    /**
     * The whole result of the last run, past the rows the console keeps:
     * streamed by the server through a read-only cursor (`POST
     * /admin/sql/csv`), on the database and as the role the rows on screen
     * were read with.
     */
    const handleDownloadFullCsv = async () => {
        const query = activeTab.lastExecutedSql;
        const connection = activeTab.lastExecutedConnection;
        if (!query || !apiBase) return;
        setDownloadingFullResult(true);
        try {
            const token = apiConfig?.getAuthToken ? await apiConfig.getAuthToken() : null;
            const response = await fetch(`${apiBase}/admin/sql/csv`, {
                method: "POST",
                headers: {
                    "Content-Type": "application/json",
                    ...(token ? { Authorization: `Bearer ${token}` } : {})
                },
                body: JSON.stringify({ sql: query, database: connection?.database, role: connection?.role })
            });
            if (!response.ok) {
                const failure: unknown = await response.json().catch(() => null);
                const reason = typeof failure === "object" && failure !== null && "error" in failure
                    && typeof failure.error === "object" && failure.error !== null
                    && "message" in failure.error && typeof failure.error.message === "string"
                    ? failure.error.message
                    : `HTTP ${response.status}`;
                throw new Error(reason);
            }
            // A download cut off part-way fails here rather than saving a file
            // that looks whole: the server errors the stream.
            const blob = await response.blob();
            const url = window.URL.createObjectURL(blob);
            const a = document.createElement("a");
            a.href = url;
            a.download = `query_results_${new Date().toISOString().slice(0, 19)}.csv`;
            a.click();
            window.URL.revokeObjectURL(url);
        } catch (e: unknown) {
            snackbarController.open({
                type: "error",
                message: t("studio_sql_download_full_failed", { message: e instanceof Error ? e.message : String(e) })
            });
        } finally {
            setDownloadingFullResult(false);
        }
    };

    const handleExportJSON = () => {
        if (!results || results.length === 0) return;
        downloadJson(results);
    };

    /**
     * The result's columns say their types when the script door ran it: each
     * value read by its type (numbers, booleans, json), where Export JSON
     * writes the database's text as the grid holds it.
     */
    const typedColumns = activeTab.lastProvenance?.columns.some(column => column.type !== undefined)
        ? activeTab.lastProvenance.columns
        : null;
    const handleExportTypedJSON = () => {
        if (!results || results.length === 0 || !typedColumns) return;
        downloadJson(typedJsonRows(results, typedColumns));
    };

    const downloadJson = (rows: Record<string, unknown>[]) => {
        const json = JSON.stringify(rows, null, 2);
        const blob = new Blob([json], { type: "application/json" });
        const url = window.URL.createObjectURL(blob);
        const a = document.createElement("a");
        a.href = url;
        a.download = `query_results_${new Date().toISOString().slice(0, 19)}.json`;
        a.click();
        window.URL.revokeObjectURL(url);
    };

    const handleExportMarkdown = () => {
        if (!results || results.length === 0) return;

        const headers = Object.keys(results[0]);
        const headerRow = `| ${headers.join(" | ")} |`;
        const dividerRow = `| ${headers.map(() => "---").join(" | ")} |`;
        const dataRows = results.map(row =>
            `| ${headers.map(header => {
                const val = row[header];
                if (val === null) return "null";
                if (val === undefined) return "";
                // Replace pipes and newlines to avoid breaking the markdown table
                return String(val).replace(/\|/g, "\\|").replace(/\n/g, " ");
            }).join(" | ")} |`
        );

        const markdown = [headerRow, dividerRow, ...dataRows].join("\n");
        navigator.clipboard.writeText(markdown).then(() => {
            snackbarController.open({
                type: "success",
                message: t("studio_sql_markdown_copied")
            });
        }).catch(() => {
            snackbarController.open({
                type: "error",
                message: t("studio_sql_markdown_copy_failed")
            });
        });
    };

    // What the result grid is handed, kept the same object while only the
    // editor's text changes: `VirtualTable` compares its props, and a new
    // column list or cell renderer on every keystroke redrew every visible
    // cell of the result for each character typed.
    const savedWidths = columnWidths[resultSql];
    const resultColumnKeys = useMemo(() => results && results.length > 0 ? Object.keys(results[0]) : [], [results]);

    // Compute matched collections for this query, including PK column detection
    // Only collections whose key the database says is in the result can be opened,
    // and only from rows read on the app's own database: the record the CMS
    // opens is that database's row with the key, whatever database the
    // rows on screen came from.
    const readFromAppDatabase = activeTab.lastExecutedConnection !== null &&
        (activeTab.lastExecutedConnection.database === undefined || activeTab.lastExecutedConnection.database === appDatabase);
    const lastProvenance = activeTab.lastProvenance;
    const actionableCollections = useMemo((): ResolvedQueryCollection<StudioBridgeCollection>[] => lastProvenance && readFromAppDatabase
        ? resolveQueryCollections(lastProvenance, declaredTables, collectionFor)
            .filter(mc => resultColumnKeys.includes(mc.pkColumn))
        : [], [lastProvenance, declaredTables, collectionFor, readFromAppDatabase, resultColumnKeys]);

    // For each row, determine which entities can be opened
    const getRowEntityActions = useCallback((rowData: Record<string, unknown>): { collection: ResolvedQueryCollection<StudioBridgeCollection>, entityId: string | number }[] => {
        if (!rowData) return [];
        return actionableCollections
            .filter(mc => rowData[mc.pkColumn] != null)
            .map(mc => ({
                collection: mc,
                entityId: rowData[mc.pkColumn] as string | number
            }));
    }, [actionableCollections]);

    // Build the columns array. If we have actionable collections, prepend a dedicated action column.
    const hasRowActions = actionableCollections.length > 0;
    const resultColumns = useMemo((): VirtualTableColumn[] => {
        const dataColumns: VirtualTableColumn[] = resultColumnKeys.map(key => ({
            key,
            title: key,
            width: savedWidths?.[key] ?? 150,
            sortable: false,
            resizable: true
        }));
        return hasRowActions
            ? [{ key: "__cms_action__",
title: "",
width: 36,
sortable: false,
resizable: false }, ...dataColumns]
            : dataColumns;
    }, [resultColumnKeys, savedWidths, hasRowActions]);

    const renderResultCell = useCallback(({ rowData, column, rowIndex }: CellRendererParams<Record<string, unknown>>) => {
        // Dedicated collection action column
        if (column.key === "__cms_action__") {
            const rowActions = getRowEntityActions(rowData ?? {});
            if (rowActions.length === 0) {
                return <div className="h-full w-full"/>;
            }
            if (rowActions.length === 1) {
                const ra = rowActions[0];
                return (
                    <div className="h-full flex items-center justify-center">
                        <Tooltip title={t("studio_sql_edit_entity", { name: ra.collection.collection.name,
id: String(ra.entityId) })}>
                            <IconButton
                                size="small"
                                aria-label={t("studio_sql_edit_entity", { name: ra.collection.collection.name,
id: String(ra.entityId) })}
                                className="text-surface-400 dark:text-surface-500 hover:text-surface-600 dark:hover:text-surface-300 transition-colors"
                                onClick={(e) => {
                                    e.stopPropagation();
                                    sidePanelController?.open({
                                        path: ra.collection.slug,
                                        id: ra.entityId,
                                        collection: ra.collection.collection,
                                        updateUrl: false
                                    });
                                }}
                            >
                                <PencilIcon size={iconSize.smallest}/>
                            </IconButton>
                        </Tooltip>
                    </div>
                );
            }
            // Multiple matched collections (JOIN) — show a dropdown
            return (
                <div className="h-full flex items-center justify-center">
                    <Menu
                        trigger={
                            <IconButton aria-label={t("more_actions")}
                                size="small"
                                className="text-surface-400 dark:text-surface-500 hover:text-surface-600 dark:hover:text-surface-300 transition-colors"
                                onClick={(e) => e.stopPropagation()}
                            >
                                <MoreVerticalIcon size={iconSize.smallest}/>
                            </IconButton>
                        }
                    >
                        {rowActions.map(ra => (
                            <MenuItem
                                key={ra.collection.tableName}
                                dense
                                onClick={() => {
                                    sidePanelController?.open({
                                        path: ra.collection.slug,
                                        id: ra.entityId,
                                        collection: ra.collection.collection,
                                        updateUrl: false
                                    });
                                }}
                            >
                                {t("studio_sql_edit_entity", { name: ra.collection.collection.name,
id: String(ra.entityId) })}
                            </MenuItem>
                        ))}
                    </Menu>
                </div>
            );
        }

        // Regular data cell
        const isEditing = editingCell?.rowIndex === rowIndex && editingCell?.columnKey === column.key;
        const value = rowData ? rowData[column.key] : null;
        const displayValue = typeof value === "object" && value !== null ? JSON.stringify(value) : String(value ?? "");

        if (isEditing) {
            return (
                <FixedEditorOverlay
                    displayValue={displayValue}
                    onSave={(val) => handleCellSave(val, rowData ?? {}, column.key, rowIndex)}
                    onCancel={() => setEditingCell(null)}
                />
            );
        }

        return (
            <div
                className="px-4 py-1.5 h-full flex items-center whitespace-nowrap text-[13px] text-text-primary dark:text-text-primary-dark font-mono cursor-text group/cell"
                onDoubleClick={() => handleDoubleClick(rowIndex, column.key, displayValue, rowData ?? {})}
            >
                <div className="truncate flex-grow" title={displayValue}>
                    {value === null || value === undefined ? <span className="text-text-disabled dark:text-text-disabled-dark italic text-xs">NULL</span> : displayValue}
                </div>
            </div>
        );
    }, [getRowEntityActions, editingCell, handleCellSave, handleDoubleClick, sidePanelController, t]);

    /** The grid or a chart of the rows on screen; back to the grid with every new result. */
    const [resultView, setResultView] = useState<"grid" | "chart">("grid");
    useEffect(() => setResultView("grid"), [results]);

    const resultSets = activeTab.resultSets;
    const activeResultSet = resultSets?.[activeTab.activeResultIndex] ?? null;

    /** "SELECT · 3 rows", "CREATE TABLE": what a statement's result tab says. */
    const resultSetLabel = (set: ResultSetView): string => {
        const command = set.command ?? t("studio_sql_statement");
        return set.rowCount !== undefined ? t("studio_sql_statement_rows", { command, count: set.rowCount }) : command;
    };

    /** Show statement `index` of the last run: its rows, columns and truncation take the grid. */
    const selectResultSet = (index: string) => {
        const set = resultSets?.[Number(index)];
        if (!set) return;
        setEditingCell(null);
        updateActiveTab({
            activeResultIndex: Number(index),
            results: set.rows,
            lastProvenance: set.provenance,
            truncatedFrom: set.truncatedFrom
        });
    };

    const renderResults = () => {
        if (loading) {
            return (
                <div className="flex-grow flex items-center justify-center">
                    <div className="text-center">
                        <CircularProgress size="medium"/>
                        <Typography variant="body2" className="mt-4 text-text-secondary dark:text-text-secondary-dark font-mono tracking-tight animate-pulse">{t("studio_sql_executing_query")}</Typography>
                    </div>
                </div>
            );
        }

        if (error) {
            return (
                <div className="flex-grow flex items-center justify-center p-6 overflow-auto">
                    <ErrorView title={t("studio_sql_query_error")} error={error}/>
                </div>
            );
        }

        if (!results) {
            return (
                <div className="flex-grow flex items-center justify-center text-text-disabled dark:text-text-disabled-dark">
                    <div className="text-center">
                        <DatabaseIcon size={48} strokeWidth={1} className="mx-auto mb-4 opacity-50 stroke-keep"/>
                        <Typography variant="body2">{t("studio_sql_run_query_placeholder")}</Typography>
                    </div>
                </div>
            );
        }

        // An EXPLAIN (FORMAT JSON) result — the Explain buttons', or one typed
        // and run — is drawn as its plan.
        const explained = explainResultOfRows(results);
        if (explained) {
            return (
                <div className="flex-grow overflow-auto p-4 bg-surface-sheet flex flex-col items-start gap-2">
                    <Typography variant="label" color="secondary">
                        {explained.analyzed ? t("studio_sql_visual_execution_plan_analyzed") : t("studio_sql_visual_execution_plan")}
                    </Typography>
                    {activeTab.planAnalyzed && (
                        <Alert color="info" size="small">{t("studio_sql_explain_analyze_note")}</Alert>
                    )}
                    <div className="pb-12">
                        <ExplainVisualizer result={explained}/>
                    </div>
                </div>
            );
        }

        if (results.length === 0) {
            return (
                <div className="flex-grow p-6 flex flex-col items-center justify-center">
                    <Typography variant="body2" className="text-text-secondary dark:text-text-secondary-dark font-mono border-b border-hairline pb-2 mb-2">{t("studio_sql_success")}</Typography>
                    <Typography variant="caption" className="text-text-disabled dark:text-text-disabled-dark">
                        {activeResultSet?.command
                            ? resultSetLabel(activeResultSet)
                            : t("studio_sql_no_results")}
                    </Typography>
                </div>
            );
        }

        return (
            <div className="flex-grow flex flex-col overflow-hidden min-h-0">
                {/* Collection Badges Bar */}
                {actionableCollections.length > 0 && (
                    <div className={cls("px-4 py-1.5 border-b flex items-center gap-2 shrink-0 bg-surface-sheet", defaultBorderMixin)}>
                        <Tooltip title={t("studio_sql_admin_collections_tooltip")}>
                            <Typography variant="caption" color="secondary" className="mr-1 shrink-0 cursor-help">{t("studio_sql_collections_label")}</Typography>
                        </Tooltip>
                        <div className="flex items-center gap-1.5 overflow-x-auto no-scrollbar">
                            {actionableCollections.map(mc => (
                                <Tooltip key={mc.tableName} title={`Table "${mc.tableName}" → ${mc.collection.name} (PK: ${mc.pkColumn})`}>
                                    <Chip size="smallest"
                                          className="whitespace-nowrap"
                                          icon={"icon" in mc.collection && typeof mc.collection.icon === "string"
                                              ? <IconForView collectionOrView={{ icon: mc.collection.icon, slug: mc.tableName, name: mc.collection.name }} size="smallest"/>
                                              : undefined}>
                                        {mc.collection.name}
                                    </Chip>
                                </Tooltip>
                            ))}
                        </div>
                    </div>
                )}
                <div className="flex-grow relative h-full min-h-0 min-w-0">
                    {resultView === "chart"
                        ? <ResultChart rows={results} columns={resultColumnKeys} provenance={activeTab.lastProvenance}/>
                        : <VirtualTable
                            data={results}
                            columns={resultColumns}
                            rowHeight={32}
                            headerHeight={32}
                            extraData={editingCell}
                            onColumnResizeEnd={handleColumnResize}
                            cellRenderer={renderResultCell}
                        />}
                </div>

                <div className={cls("p-2 px-4 border-t bg-surface-sheet flex justify-between items-center shrink-0", defaultBorderMixin)}>
                    <div className="flex space-x-4">
                        <div className="flex items-center gap-2">
                            <Typography variant="caption" color="secondary">{t("studio_sql_rows")}</Typography>
                            <Typography variant="mono" className="text-xs">{results.length}</Typography>
                        </div>
                        <div className="flex items-center gap-2">
                            <Typography variant="caption" color="secondary">{t("studio_sql_time")}</Typography>
                            <Typography variant="mono" className="text-xs">{execTime}ms</Typography>
                        </div>
                    </div>
                    <div className="flex gap-2 overflow-x-auto no-scrollbar items-center px-2">
                        <ToggleButtonGroup<"grid" | "chart">
                            aria-label={t("studio_sql_result_view")}
                            value={resultView}
                            onValueChange={setResultView}
                            options={[
                                { value: "grid", label: t("studio_sql_result_view_grid") },
                                { value: "chart", label: t("studio_sql_result_view_chart") }
                            ]}
                        />
                        <Button
                            size="small"
                            variant="text"
                            className="whitespace-nowrap"
                            onClick={handleExportMarkdown}
                        >
                            {t("studio_sql_copy_markdown")}
                        </Button>
                        <Button
                            size="small"
                            variant="text"
                            className="whitespace-nowrap"
                            onClick={handleExportJSON}
                        >
                            {t("studio_sql_export_json")}
                        </Button>
                        {typedColumns && <Button
                            size="small"
                            variant="text"
                            className="whitespace-nowrap"
                            onClick={handleExportTypedJSON}
                        >
                            {t("studio_sql_export_json_typed")}
                        </Button>}
                        <Button
                            size="small"
                            variant="text"
                            className="whitespace-nowrap"
                            onClick={handleExportCSV}
                        >
                            {t("studio_sql_export_csv")}
                        </Button>
                    </div>
                </div>
            </div>
        );
    };

    // `parseFloat` answers NaN for anything it cannot read, and a NaN pane size
    // lays the editor out to nothing — so the stored value has to be checked,
    // not just parsed.
    const readStoredSize = (key: string, fallback: number) => {
        const saved = readStoredString(`${key}_${getStoragePrefix(client?.baseUrl)}`);
        const parsed = saved === null ? NaN : parseFloat(saved);
        return Number.isFinite(parsed) ? parsed : fallback;
    };

    const [sidebarSize, setSidebarSize] = useState(() => readStoredSize("corabase_sql_editor_sidebar_size", 20));
    const [editorHeight, setEditorHeight] = useState(() => readStoredSize("corabase_sql_editor_height", 50));

    useEffect(() => {
        writeStoredString(`corabase_sql_editor_sidebar_size_${projectPrefix}`, sidebarSize.toString());
    }, [sidebarSize, projectPrefix]);

    useEffect(() => {
        writeStoredString(`corabase_sql_editor_height_${projectPrefix}`, editorHeight.toString());
    }, [editorHeight, projectPrefix]);

    // The editor's placeholders, from the tab's text — which follows every edit.
    const parameterNames = useMemo(() => sqlParameterNames(sql), [sql]);
    const handleParamChange = useCallback((name: string, value: SqlParameterValue) => {
        setMissingParams(previous => previous.filter(entry => entry !== name));
        setTabs(previous => previous.map(tab => tab.id === activeTabId
            ? { ...tab, paramValues: { ...tab.paramValues, [name]: value } }
            : tab));
    }, [activeTabId]);

    const activeSnippet = snippets.find(s => s.sql === activeTab.sql);
    const isFavorite = activeSnippet?.isFavorite || false;

    return (
        <div className="flex h-full w-full bg-surface-card overflow-hidden text-text-primary dark:text-text-primary-dark">
            <ResizablePanels
                dividerAriaLabel={t("resize_sidebar")}
                orientation="horizontal"
                panelSizePercent={sidebarSize}
                onPanelSizeChange={setSidebarSize}
                minPanelSizePx={220}
                firstPanel={
                    <SQLEditorSidebar
                        snippets={snippets}
                        history={history}
                        onSelectSnippet={setSql}
                        onTableClick={setSql}
                        onDeleteSnippet={handleDeleteSnippet}
                        onToggleFavorite={handleToggleFavorite}
                        schemas={schemas}
                        isSchemaLoading={isSchemaLoading}
                        schemaError={schemaError}
                        onRetrySchema={fetchSchema}
                    />
                }
                secondPanel={
                    <div className="flex-grow flex flex-col min-w-0 h-full w-full">
                        {/* Toolbar */}
                        <div className={cls("flex items-center justify-between pl-2 pr-2 border-b bg-surface-sheet shrink-0", defaultBorderMixin)}>
                            <div className="flex items-center flex-grow overflow-hidden mr-4">
                                <div className="flex items-center no-scrollbar overflow-x-auto min-w-0">
                                    <Tabs value={activeTabId} onValueChange={handleTabChange} variant="boxy" className="w-[unset] flex-shrink-0">
                                        {tabs.map(tab => (
                                            <Tab key={tab.id} value={tab.id} className="flex items-center justify-between group max-w-[200px]">
                                                <TerminalIcon size={iconSize.smallest} className="text-blue-500 mr-1.5 flex-shrink-0"/>
                                                <span className="truncate">{tab.name}</span>
                                                {tabs.length > 1 && (
                                                    // A span, not an `IconButton`: `Tab` is a Radix
                                                    // `TabsTrigger`, which is itself a `<button>`, and
                                                    // React refuses the nesting — "`<button>` cannot be
                                                    // a descendant of `<button>`. This will cause a
                                                    // hydration error" on every second tab opened.
                                                    //
                                                    // `tabIndex={-1}` keeps the tab strip at one stop
                                                    // per tab rather than two; the label is here so the
                                                    // control is at least named, which the icon-only
                                                    // button never was.
                                                    <span
                                                        role="button"
                                                        tabIndex={-1}
                                                        aria-label={t("studio_sql_close_tab")}
                                                        title={t("studio_sql_close_tab")}
                                                        onClick={(e) => handleCloseTab(tab.id, e)}
                                                        className="ml-1 p-0.5 rounded inline-flex items-center opacity-0 group-hover:opacity-100 group-focus-visible:opacity-100 [@media(hover:none)]:opacity-100 hover:text-red-500 transition-opacity cursor-pointer"
                                                    >
                                                        <XIcon size={iconSize.smallest}/>
                                                    </span>
                                                )}
                                            </Tab>
                                        ))}
                                    </Tabs>
                                    <IconButton
                                        size="small"
                                        onClick={() => handleAddTab()}
                                        aria-label={t("studio_sql_new_tab")}
                                        title={t("studio_sql_new_tab")}
                                        className="ml-2 flex-shrink-0"
                                    >
                                        <PlusIcon size={iconSize.smallest}/>
                                    </IconButton>
                                </div>
                            </div>
                            <div className="flex shrink-0 items-center justify-end pr-2 gap-1.5">
                                <Tooltip title={t("studio_sql_format_sql")}>
                                    <IconButton size="small" onClick={handlePrettify} aria-label={t("studio_sql_format_sql")}>
                                        <MenuIcon size={iconSize.smallest}/>
                                    </IconButton>
                                </Tooltip>

                                <div className="flex items-center">
                                    <Button
                                        variant="text"
                                        size="small"
                                        onClick={() => handleExplain()}
                                        disabled={loading}
                                    >
                                        {t("studio_sql_explain")}
                                    </Button>
                                    <Menu
                                        trigger={
                                            <IconButton size="small" disabled={loading} aria-label={t("studio_sql_explain_options")}>
                                                <ChevronDownIcon size={iconSize.smallest}/>
                                            </IconButton>
                                        }
                                    >
                                        <MenuItem dense onClick={() => handleExplain()}>
                                            <div className="flex flex-col">
                                                <Typography variant="body2">{t("studio_sql_explain_plan_only")}</Typography>
                                                <Typography variant="caption" color="secondary">{t("studio_sql_explain_plan_only_hint")}</Typography>
                                            </div>
                                        </MenuItem>
                                        <MenuItem dense onClick={() => handleExplain(true)}>
                                            <div className="flex flex-col max-w-[280px]">
                                                <Typography variant="body2">{t("studio_sql_explain_analyze")}</Typography>
                                                <Typography variant="caption" color="secondary" className="whitespace-normal">{t("studio_sql_explain_analyze_hint")}</Typography>
                                            </div>
                                        </MenuItem>
                                    </Menu>
                                </div>

                                <div className="h-4 w-px bg-hairline mx-1"></div>

                                <div className="flex items-center space-x-2 px-2" onClick={(e) => {
                                    setAutoLimit(!autoLimit);
                                    e.stopPropagation();
                                }}>
                                    <Typography variant="caption" className="text-xs text-text-secondary cursor-pointer select-none">{t("studio_sql_limit_1000")}</Typography>
                                    <div onClick={(e) => e.stopPropagation()}>
                                        <Checkbox
                                            checked={autoLimit}
                                            onCheckedChange={setAutoLimit}
                                            size="smallest"
                                            padding={false}
                                        />
                                    </div>
                                </div>

                                <div className="h-4 w-px bg-hairline mx-1"></div>

                                <Tooltip title={isFavorite ? t("studio_sql_remove_from_favorites") : t("studio_sql_add_to_favorites")}>
                                    <IconButton
                                        size="small"
                                        onClick={() => {
                                            if (!activeSnippet) {
                                                snackbarController.open({
                                                    type: "info",
                                                    message: t("studio_sql_save_first_to_favorite")
                                                });
                                                return;
                                            }
                                            handleToggleFavorite(activeSnippet);
                                        }}
                                    >
                                        <HeartIcon size={iconSize.smallest} fill={isFavorite ? "currentColor" : "none"} className={cls(isFavorite ? "text-red-500" : "text-text-disabled dark:text-text-disabled-dark hover:text-text-primary")}/>
                                    </IconButton>
                                </Tooltip>

                                <Button
                                    variant="text"
                                    size="small"
                                    onClick={() => setIsSaveDialogOpen(true)}
                                >
                                    {t("studio_sql_save")}
                                </Button>

                                <div className="h-4 w-px bg-hairline mx-1"></div>

                                <Menu
                                    trigger={
                                        <Button
                                            size="small"
                                            variant="outlined"
                                            className="text-text-secondary dark:text-text-secondary-dark font-medium mr-2"
                                        >
                                            <DatabaseIcon size={iconSize.small} className="mr-1.5 text-text-disabled dark:text-text-disabled-dark"/>
                                            <span className="max-w-[160px] truncate">
                                                {isLoadingConfig
                                                    ? "..."
                                                    : `${selectedDatabase || t("studio_sql_select_db")}${(connectionOwner ?? selectedRole) ? ` (${connectionOwner ?? selectedRole})` : ""}`}
                                            </span>
                                        </Button>
                                    }
                                >
                                    <div className="max-h-64 overflow-y-auto">
                                        <div className="px-3 py-1.5 border-b border-hairline mb-1">
                                            <Typography variant="caption" className="font-semibold uppercase tracking-wider text-[9px] text-text-disabled dark:text-text-disabled-dark">{t("studio_sql_database")}</Typography>
                                        </div>
                                        {isLoadingConfig ? (
                                            <div className="flex items-center justify-center p-4">
                                                <CircularProgress size="small"/>
                                            </div>
                                        ) : connectionConfigError ? (
                                            <div className="px-3 py-2 text-xs text-red-500 dark:text-red-400 max-w-[200px] break-words">
                                                {connectionConfigError}
                                            </div>
                                        ) : (
                                            <>
                                                {availableDatabases.map(db => (
                                                    <MenuItem key={db} dense onClick={() => handleDatabaseChange(db)} className={cls("text-xs", selectedDatabase === db && "text-primary dark:text-primary-dark")}>
                                                        {db}
                                                    </MenuItem>
                                                ))}

                                                <div className="px-3 py-1.5 border-y border-hairline mb-1 mt-1">
                                                    <Typography variant="caption" className="font-semibold uppercase tracking-wider text-[9px] text-text-disabled dark:text-text-disabled-dark">{t("studio_sql_role")}</Typography>
                                                </div>
                                                {connectionOwner && (
                                                    <div className="px-3 py-1.5 text-xs text-text-secondary dark:text-text-secondary-dark max-w-[240px] break-words">
                                                        {t("studio_sql_role_switching_disabled", { role: connectionOwner })}
                                                    </div>
                                                )}
                                                {availableRoles.map(role => (
                                                    <MenuItem key={role} dense disabled={connectionOwner !== null} onClick={() => handleRoleChange(role)} className={cls("text-xs", selectedRole === role && "text-primary dark:text-primary-dark")}>
                                                        {role}{role === "postgres" ? " " + t("studio_sql_admin") : ""}
                                                    </MenuItem>
                                                ))}
                                            </>
                                        )}
                                    </div>
                                </Menu>

                                <Button
                                    onClick={() => handleRun(editorHandle.current?.getSelectedText())}
                                    disabled={loading}
                                    size="small"
                                    color="primary"
                                >
                                    {loading ? <CircularProgress size="smallest" className="mr-2"/> : <PlayIcon size={iconSize.smallest} className="mr-2"/>}
                                    {t("studio_sql_run")}
                                </Button>
                                {loading && cancellableTabs.has(activeTab.id) && (
                                    <Button
                                        onClick={handleCancelRun}
                                        size="small"
                                        variant="text"
                                    >
                                        <SquareIcon size={iconSize.smallest} className="mr-2"/>
                                        {t("studio_sql_cancel_run")}
                                    </Button>
                                )}
                            </div>
                        </div>

                        <ResizablePanels
                            dividerAriaLabel={t("resize_editor")}
                            orientation="vertical"
                            panelSizePercent={editorHeight}
                            onPanelSizeChange={setEditorHeight}
                            minPanelSizePx={100}
                            firstPanel={
                                <div className="h-full w-full relative flex flex-col min-h-0">
                                    <SqlParamsPanel
                                        names={parameterNames}
                                        values={activeTab.paramValues}
                                        missing={missingParams}
                                        onChange={handleParamChange}
                                    />
                                    <MonacoEditor
                                        ref={editorHandle}
                                        value={sql}
                                        onChange={(v) => setSql(v || "")}
                                        onRun={handleRun}
                                        schemas={schemas}
                                    />
                                </div>
                            }
                            secondPanel={
                                <div className="h-full w-full flex flex-col bg-surface-well overflow-hidden min-h-0">
                                    <div className={cls("px-4 bg-surface-raised border-b shrink-0 flex items-center gap-3 min-h-[37px]", defaultBorderMixin)}>
                                        <Typography variant="caption" className="font-semibold text-text-disabled dark:text-text-disabled-dark uppercase tracking-widest text-[10px] shrink-0">{t("studio_sql_query_results")}</Typography>
                                        {!loading && resultSets && (
                                            <div className="flex items-center no-scrollbar overflow-x-auto min-w-0">
                                                <Tabs
                                                    value={String(activeTab.activeResultIndex)}
                                                    onValueChange={selectResultSet}
                                                    variant="boxy"
                                                    className="w-[unset] flex-shrink-0"
                                                    aria-label={t("studio_sql_statement_results")}
                                                >
                                                    {resultSets.map((set, index) => (
                                                        <Tab key={index} value={String(index)} className="whitespace-nowrap">
                                                            <span className="text-text-disabled dark:text-text-disabled-dark mr-1.5 font-mono">{index + 1}</span>
                                                            {resultSetLabel(set)}
                                                            {set.truncatedFrom !== null && <span className="ml-1 text-text-disabled dark:text-text-disabled-dark">*</span>}
                                                        </Tab>
                                                    ))}
                                                </Tabs>
                                            </div>
                                        )}
                                    </div>
                                    {!loading && results && activeTab.ranAs && activeTab.lastExecutedConnection?.role && activeTab.ranAs !== activeTab.lastExecutedConnection.role && (
                                        <div className="px-4 pt-2 shrink-0">
                                            <Alert color="warning" size="small">
                                                {t("studio_sql_ran_as_other_role", { ranAs: activeTab.ranAs, role: activeTab.lastExecutedConnection.role })}
                                            </Alert>
                                        </div>
                                    )}
                                    {!loading && results && activeTab.truncatedFrom !== null && (
                                        <div className="px-4 pt-2 shrink-0">
                                            <Alert
                                                color="info"
                                                size="small"
                                                action={activeTab.lastExecutedSql && apiBase && !resultSets
                                                    ? <Button
                                                        size="small"
                                                        variant="text"
                                                        disabled={downloadingFullResult}
                                                        onClick={handleDownloadFullCsv}
                                                    >
                                                        {downloadingFullResult ? t("studio_sql_downloading_full_csv") : t("studio_sql_download_full_csv")}
                                                    </Button>
                                                    : undefined}
                                            >
                                                {t("studio_sql_result_truncated", {
                                                    shown: results.length.toLocaleString(),
                                                    total: activeTab.truncatedFrom.toLocaleString()
                                                })}
                                            </Alert>
                                        </div>
                                    )}
                                    {!loading && activeTab.notices.length > 0 && (
                                        <div className="px-4 pt-2 flex flex-col gap-1 shrink-0">
                                            {activeTab.notices.map((notice, index) => (
                                                <Alert key={index} color="warning" size="small">
                                                    {`${notice.severity}: ${notice.message}`}
                                                </Alert>
                                            ))}
                                        </div>
                                    )}
                                    <div className="flex-grow flex flex-col min-h-0 overflow-hidden">
                                        {renderResults()}
                                    </div>
                                </div>
                            }
                        />

                    </div>
                }
            />

            <Dialog open={isSaveDialogOpen} onOpenChange={setIsSaveDialogOpen}>
                <DialogTitle>{t("studio_sql_save_snippet")}</DialogTitle>
                <DialogContent>
                    <div className="py-4 flex flex-col gap-4">
                        <TextField
                            label={t("studio_sql_snippet_name")}
                            autoFocus
                            placeholder={t("studio_sql_snippet_name_placeholder")}
                            value={newSnippetName}
                            onChange={(e) => setNewSnippetName(e.target.value)}
                            onKeyDown={(e) => {
                                if (e.key === "Enter") {
                                    e.preventDefault();
                                    handleSaveSnippet();
                                }
                            }}
                        />
                        {snippetStorage === "server" && (
                            <Label className="flex items-center gap-2 cursor-pointer">
                                <Checkbox checked={shareSnippetWithTeam} onCheckedChange={setShareSnippetWithTeam}/>
                                {t("studio_sql_snippet_share_team")}
                            </Label>
                        )}
                        <Typography variant="caption" className="text-text-disabled dark:text-text-disabled-dark block">
                            {snippetStorage === "server" ? t("studio_sql_snippet_saved_project") : t("studio_sql_snippet_saved_local")}
                        </Typography>
                    </div>
                </DialogContent>
                <DialogActions>
                    <Button variant="text" onClick={() => setIsSaveDialogOpen(false)}>{t("studio_sql_cancel")}</Button>
                    <Button onClick={handleSaveSnippet} color="primary" disabled={!newSnippetName.trim()}>{t("studio_sql_save")}</Button>
                </DialogActions>
            </Dialog>
            {/* Confirmation Dialog */}
            <ConfirmationDialog
                open={isConfirmDialogOpen}
                onCancel={() => setIsConfirmDialogOpen(false)}
                title={t("studio_sql_dangerous_operation")}
                body={t("studio_sql_dangerous_operation_body")}
                onAccept={() => {
                    if (pendingAction) pendingAction();
                    setIsConfirmDialogOpen(false);
                }}
            />
        </div>
    );
};
