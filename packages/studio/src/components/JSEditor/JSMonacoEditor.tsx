
import React, { useRef, useEffect, useImperativeHandle, useState } from "react";
import Editor, { Monaco, OnMount } from "@monaco-editor/react";
import type { editor } from "monaco-editor";
import { cls, defaultBorderMixin, FileIcon } from "@corabase/ui";
import { useModeController } from "@corabase/app";
import { ALL_WHERE_FILTER_OPS } from "@corabase/types";
import type { MonacoEditorHandle } from "../SQLEditor/MonacoEditor";
import type { TableInfo } from "./table_access";

const NO_TABLES: readonly TableInfo[] = [];

/**
 * Ambient typings for the served tables: a row type per table from its column
 * keys, and `client.data.<accessor>` for each table one property reaches
 * (the rest are reached with `client.data.table("<slug>")`).
 */
export function tableTypings(tables: readonly TableInfo[]): string {
    const lines: string[] = [];
    for (const table of tables) {
        const rowName = `${table.slug.replace(/[^a-zA-Z0-9_]/g, "_")}_Row`;
        const rowType = table.columns.length > 0
            ? `{ ${table.columns.map(key => `${JSON.stringify(key)}: any`).join("; ")} }`
            : "Record<string, any>";
        lines.push(`/** Table: ${table.name} (${table.slug}) */`);
        lines.push(`interface ${rowName} ${rowType}`);
        if (table.accessor) {
            lines.push(`declare namespace client.data { const ${table.accessor}: TableClient<${rowName}>; }`);
        }
    }
    return lines.join("\n");
}

/**
 * Shape of `monaco.languages.typescript` at runtime.
 * The bundled type stubs mark this API as deprecated, but it is fully functional.
 */
interface MonacoTypeScriptApi {
    typescriptDefaults: {
        setCompilerOptions(options: Record<string, unknown>): void;
        setDiagnosticsOptions(options: Record<string, unknown>): void;
        addExtraLib(content: string, filePath: string): { dispose(): void };
    };
    ScriptTarget: Record<string, number>;
    ModuleKind: Record<string, number>;
}

/**
 * Ambient type definitions for the Corabase client SDK injected into Monaco.
 *
 * Hand-mirrored from `@corabase/client`, so it drifts: this block spent long
 * enough declaring the ten Firestore-era filter operators and a
 * `where?: Record<string, string>` that the editor was autocompleting a query
 * shape the server rejects. The operator union is interpolated from
 * {@link ALL_WHERE_FILTER_OPS} for that reason — it is the one part that cannot
 * fall behind. The rest still has to be kept in step by hand.
 */
const CORABASE_CLIENT_TYPES = `
// ─── Corabase Client SDK Type Definitions ─────────────────────────────

/** A flat database row with the id merged at the top level. */

interface FindParams {
    limit?: number;
    offset?: number;
    page?: number;
    /** \`{ status: ["==", "active"] }\` — a tuple per field, or an array of tuples. */
    where?: Record<string, [WhereFilterOp, any] | [WhereFilterOp, any][]>;
    logical?: LogicalCondition;
    /** \`["created_at", "desc"]\` */
    orderBy?: [string, "asc" | "desc"];
    include?: string[];
    searchString?: string;
}

interface FindResult<M extends Record<string, any> = any> {
    data: M[];
    meta: {
        total: number;
        limit: number;
        offset: number;
        hasMore: boolean;
    };
}

type WhereFilterOp = ${ALL_WHERE_FILTER_OPS.map(op => `"${op}"`).join(" | ")};

interface FilterCondition {
    column: string;
    operator: WhereFilterOp;
    value: any;
}

interface LogicalCondition {
    type: "and" | "or";
    conditions: (FilterCondition | LogicalCondition)[];
}

interface QueryBuilder<M extends Record<string, any> = any> {
    where(column: keyof M & string, operator: WhereFilterOp, value: any): QueryBuilder<M>;
    orderBy(column: keyof M & string, direction?: "asc" | "desc"): QueryBuilder<M>;
    limit(count: number): QueryBuilder<M>;
    offset(count: number): QueryBuilder<M>;
    search(searchString: string): QueryBuilder<M>;
    find(): Promise<FindResult<M>>;
    count(): Promise<number>;
}

interface TableClient<M extends Record<string, any> = any> {
    find(params?: FindParams): Promise<FindResult<M>>;
    findById(id: string | number): Promise<M | undefined>;
    create(data: Partial<M>, id?: string | number): Promise<M>;
    update(id: string | number, data: Partial<M>): Promise<M>;
    delete(id: string | number): Promise<void>;
    where(column: keyof M & string, operator: WhereFilterOp, value: any): QueryBuilder<M>;
    orderBy(column: keyof M & string, direction?: "asc" | "desc"): QueryBuilder<M>;
    limit(count: number): QueryBuilder<M>;
    offset(count: number): QueryBuilder<M>;
    search(searchString: string): QueryBuilder<M>;
    listen?(params: FindParams | undefined, onUpdate: (response: FindResult<M>) => void, onError?: (error: Error) => void): () => void;
    listenById?(id: string | number, onUpdate: (row: M | undefined) => void, onError?: (error: Error) => void): () => void;
    count?(params?: FindParams): Promise<number>;
}

interface User {
    uid: string;
    email: string | null;
    displayName: string | null;
    photoURL: string | null;
    providerId: string;
    isAnonymous: boolean;
    emailVerified?: boolean;
    roles?: string[];
    metadata?: Record<string, unknown>;
}

interface CorabaseSession {
    accessToken: string;
    refreshToken: string;
    expiresAt: number;
    user: User;
}

type AuthChangeEvent = 'SIGNED_IN' | 'SIGNED_OUT' | 'TOKEN_REFRESHED' | 'USER_UPDATED';

interface CorabaseAuth {
    signInWithEmail(email: string, password: string): Promise<{ user: User; accessToken: string; refreshToken: string }>;
    signUp(email: string, password: string, displayName?: string): Promise<{ user: User; accessToken: string; refreshToken: string }>;
    signInWithGoogle(idToken: string): Promise<{ user: User; accessToken: string; refreshToken: string }>;
    signOut(): Promise<void>;
    refreshSession(): Promise<CorabaseSession>;
    getUser(): Promise<User>;
    updateUser(updates: { displayName?: string; photoURL?: string }): Promise<User>;
    resetPasswordForEmail(email: string): Promise<{ success: boolean; message: string }>;
    resetPassword(token: string, password: string): Promise<{ success: boolean; message: string }>;
    changePassword(oldPassword: string, newPassword: string): Promise<{ success: boolean; message: string }>;
    sendVerificationEmail(): Promise<{ success: boolean; message: string }>;
    verifyEmail(token: string): Promise<{ success: boolean; message: string }>;
    getSessions(): Promise<CorabaseSession[]>;
    revokeSession(sessionId: string): Promise<{ success: boolean }>;
    revokeAllSessions(): Promise<{ success: boolean }>;
    getSession(): CorabaseSession | null;
    onAuthStateChange(callback: (event: AuthChangeEvent, session: CorabaseSession | null) => void): () => void;
}

interface AdminUser {
    uid: string;
    email: string;
    displayName: string | null;
    photoURL: string | null;
    provider: string;
    roles: string[];
    createdAt: string;
    updatedAt: string;
}

interface ListUsersOptions {
    search?: string;
    /** Page size. The server's default is 25. */
    limit?: number;
    offset?: number;
    orderBy?: string;
    orderDir?: "asc" | "desc";
}

/** One page of users, and \`total\`: how many match in all. */
interface UsersPage {
    users: AdminUser[];
    total: number;
    limit: number;
    offset: number;
}

interface CorabaseCMS {
    /** One page of users (25 unless \`limit\` says otherwise) and the total. */
    listUsers(options?: ListUsersOptions): Promise<UsersPage>;
    listUsersPaginated(options?: ListUsersOptions): Promise<UsersPage>;
    getUser(userId: string): Promise<{ user: AdminUser }>;
    createUser(data: { email: string; displayName?: string; password?: string; roles?: string[]; skipPasswordPolicy?: boolean }): Promise<{ user: AdminUser }>;
    updateUser(userId: string, data: { email?: string; displayName?: string; password?: string; roles?: string[] }): Promise<{ user: AdminUser }>;
    deleteUser(userId: string): Promise<{ success: boolean }>;
    bootstrap(): Promise<{ success: boolean; message: string; user: { uid: string; roles: string[] } }>;
}

interface UploadFileProps {
    file: FileIcon;
    fileName?: string;
    path?: string;
    metadata?: Record<string, unknown>;
    bucket?: string;
}

interface UploadFileResult {
    path: string;
    bucket?: string;
    downloadUrl?: string;
}

interface DownloadConfig {
    url: string | null;
    fileNotFound?: boolean;
    metadata?: Record<string, unknown>;
}

interface StorageSource {
    putObject(props: UploadFileProps): Promise<UploadFileResult>;
    getSignedUrl(pathOrUrl: string, bucket?: string): Promise<DownloadConfig>;
    getObject(path: string, bucket?: string): Promise<FileIcon | null>;
    deleteObject(path: string, bucket?: string): Promise<void>;
    listObjects(path: string, options?: { bucket?: string; maxResults?: number; pageToken?: string }): Promise<unknown>;
}

type CorabaseData = {
    /** Look up a table by slug. */
    table(slug: string): TableClient;
} & {
    /** Dynamic table access — e.g. client.data.authors */
    [tableSlug: string]: TableClient;
};

/**
 * The Corabase client instance. Use \`client.data\`, \`client.auth\`, \`client.admin\`,
 * \`client.storage\`, and \`client.call()\` to interact with your Corabase backend.
 *
 * @example
 * // Query a table
 * const result = await client.data.products.find({ limit: 10 });
 *
 * // Create a record
 * await client.data.products.create({ name: "Camera", price: 299 });
 *
 * // Fluent query
 * const expensive = await client.data.products.where("price", ">", 100).orderBy("price", "desc").limit(5).find();
 *
 * // Auth
 * const session = client.auth.getSession();
 *
 * // Admin: one page of users, and how many there are
 * const { users, total } = await client.admin.listUsers({ limit: 50 });
 *
 * // Custom endpoint
 * const result = await client.call("/my-endpoint", { myData: 123 });
 */
interface CorabaseClient {
    /** Data access — dynamic table accessors */
    data: CorabaseData;
    /** Authentication methods */
    auth: CorabaseAuth;
    /** User/role admin methods */
    admin: CorabaseCMS;
    /** Storage operations */
    storage?: StorageSource;
    /** Call a custom server-side endpoint */
    call<T = unknown>(endpoint: string, payload?: unknown): Promise<T>;
    /** Direct table access (shorthand) */
    [tableSlug: string]: unknown;
}

/**
 * The client for this run: your own, one that runs every request as the user
 * picked in "Run as" (it holds no session, so \`client.auth.getSession()\` is null),
 * or an unauthenticated one under "No Auth".
 */
declare const client: CorabaseClient;

/** Execution context with user and table information. */
interface JSEditorContext {
    /** The user the script runs as: the one picked in "Run as", or you. \`null\` under "No Auth". */
    user: {
        uid: string;
        displayName: string | null;
        email: string | null;
        roles?: string[];
    } | null;
    /** The tables the server serves, with their column keys. */
    tables: Array<{
        slug: string;
        name: string;
        /** The property that reaches it on \`client.data\`, when one does; else \`client.data.table(slug)\`. */
        accessor?: string;
        columns: string[];
        primaryKey: string[];
    }>;
}

/** Execution context — contains info about the selected user and the tables. */
declare const context: JSEditorContext;
`;

export type JSMonacoEditorProps = {
    /** The script and its selection, read when Run acts on them. */
    ref?: React.Ref<MonacoEditorHandle>;
    value: string;
    onChange: (value: string | undefined) => void;
    onRun?: (selectedText?: string) => void;
    className?: string;
    readOnly?: boolean;
    autoFocus?: boolean;
    /** The tables the server serves: typed accessors on `client.data`. */
    tables?: readonly TableInfo[];
};

export const JSMonacoEditor = ({
    ref,
    value,
    onChange,
    onRun,
    className,
    readOnly = false,
    autoFocus = true,
    tables = NO_TABLES
}: JSMonacoEditorProps) => {
    const { mode } = useModeController();
    const editorRef = useRef<editor.IStandaloneCodeEditor | null>(null);
    const monacoRef = useRef<Monaco | null>(null);
    const onRunRef = useRef(onRun);
    onRunRef.current = onRun;
    const typesRegisteredRef = useRef(false);
    /** Monaco, once the editor has mounted: the table typings wait for it. */
    const [monacoApi, setMonacoApi] = useState<MonacoTypeScriptApi | null>(null);

    useImperativeHandle(ref, () => ({
        getSelectedText: () => {
            const instance = editorRef.current;
            const selection = instance?.getSelection();
            if (!instance || !selection || selection.isEmpty()) return undefined;
            return instance.getModel()?.getValueInRange(selection)?.trim() || undefined;
        },
        getValue: () => editorRef.current?.getValue()
    }), []);

    const handleEditorOnMount: OnMount = (editorInstance, monaco) => {
        editorRef.current = editorInstance;
        monacoRef.current = monaco;

        // Register Cmd/Ctrl+Enter to run
        editorInstance.addAction({
            id: "run-script",
            label: "Run Script",
            keybindings: [monaco.KeyMod.CtrlCmd | monaco.KeyCode.Enter],
            contextMenuGroupId: "operation",
            contextMenuOrder: 0,
            run: () => {
                if (onRunRef.current) {
                    const selection = editorInstance.getSelection();
                    let selectedText: string | undefined;
                    if (selection && !selection.isEmpty()) {
                        selectedText = editorInstance.getModel()?.getValueInRange(selection)?.trim();
                    }
                    onRunRef.current(selectedText || undefined);
                }
            }
        });

        // Configure TypeScript/JavaScript defaults for richer completion
        if (!typesRegisteredRef.current) {
            typesRegisteredRef.current = true;

            // Configure TS compiler for modern JS with top-level await
            // The bundled type stubs declare `monaco.languages.typescript` as
            // `{ deprecated: true }` while the runtime API is fully functional,
            // so no declared type describes it.
            const ts = (monaco.languages as unknown as { typescript: MonacoTypeScriptApi }).typescript;
            ts.typescriptDefaults.setCompilerOptions({
                target: ts.ScriptTarget.ESNext,
                module: ts.ModuleKind.ESNext,
                allowJs: true,
                checkJs: false,
                strict: false,
                noEmit: true,
                allowNonTsExtensions: true
            });

            // Suppress diagnostics that don't apply to our script context.
            // Scripts are executed inside `new AsyncFunction(...)` at runtime,
            // so top-level `await` (1375) and `return` (1108) are valid.
            ts.typescriptDefaults.setDiagnosticsOptions({
                diagnosticCodesToIgnore: [1375, 1108]
            });

            // Inject the Corabase Client SDK type definitions
            ts.typescriptDefaults.addExtraLib(
                CORABASE_CLIENT_TYPES,
                "ts:corabase-client.d.ts"
            );

            setMonacoApi(ts);
        }

        if (autoFocus) {
            editorInstance.focus();
        }
    };

    // The tables arrive over the network, usually after the editor mounted:
    // their typings follow them, replacing the last set.
    useEffect(() => {
        if (!monacoApi || tables.length === 0) return;
        const lib = monacoApi.typescriptDefaults.addExtraLib(tableTypings(tables), "ts:corabase-tables.d.ts");
        return () => lib.dispose();
    }, [monacoApi, tables]);

    return (
        <div className={cls("relative w-full h-full overflow-hidden", className)}>
            <Editor
                height="100%"
                defaultLanguage="typescript"
                path="corabase-script.ts"
                value={value}
                onChange={onChange}
                onMount={handleEditorOnMount}
                theme={mode === "dark" ? "vs-dark" : "vs"}
                options={{
                    minimap: { enabled: false },
                    fontSize: 14,
                    lineNumbers: "on",
                    scrollBeyondLastLine: false,
                    automaticLayout: true,
                    readOnly,
                    tabSize: 2,
                    wordWrap: "on",
                    suggestOnTriggerCharacters: true,
                    quickSuggestions: true,
                    parameterHints: { enabled: true }
                }}
            />
        </div>
    );
};
