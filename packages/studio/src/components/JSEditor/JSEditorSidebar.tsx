
import React, { useState } from "react";
import { useTranslation } from "@corabase/app";
import { tableAccessExpression, type TableInfo } from "./table_access";
import {
    ChevronRightIcon,
    ClockIcon,
    cls,
    ColumnsIcon,
    CopyIcon,
    DatabaseIcon,
    defaultBorderMixin,
    IconButton,
    iconSize,
    PlusIcon,
    StarIcon,
    Tab,
    Tabs,
    Tooltip,
    Trash2Icon,
    Typography
} from "@corabase/ui";

export interface JSSnippet {
    id: string;
    name: string;
    code: string;
    createdAt: number;
    isFavorite?: boolean;
}

interface JSEditorSidebarProps {
    tables: TableInfo[];
    snippets: JSSnippet[];
    history: string[];
    onSelectSnippet: (code: string) => void;
    onDeleteSnippet: (id: string) => void;
    onInsertCode: (code: string) => void;
}

type Translate = ReturnType<typeof useTranslation>["t"];

/**
 * The SDK quick reference. The code is code, in every language; the label and
 * the description are read through `t`, each by a literal key so the catalogue
 * checks can see it.
 */
function quickReference(t: Translate): { label: string; code: string; description: string }[] {
    return [
        {
            label: t("studio_js_ref_find_all"),
            code: "const result = await client.data.table(\"TABLE\").find({ limit: 20 });\nreturn result;",
            description: t("studio_js_ref_find_all_description")
        },
        {
            label: t("studio_js_ref_find_by_id"),
            code: "const item = await client.data.table(\"TABLE\").findById(\"ID\");\nreturn item;",
            description: t("studio_js_ref_find_by_id_description")
        },
        {
            label: t("studio_js_ref_create"),
            code: "const created = await client.data.table(\"TABLE\").create({\n  // your fields here\n});\nreturn created;",
            description: t("studio_js_ref_create_description")
        },
        {
            label: t("studio_js_ref_update"),
            code: "const updated = await client.data.table(\"TABLE\").update(\"ID\", {\n  // fields to update\n});\nreturn updated;",
            description: t("studio_js_ref_update_description")
        },
        {
            label: t("studio_js_ref_delete"),
            code: "await client.data.table(\"TABLE\").delete(\"ID\");\nreturn { success: true };",
            description: t("studio_js_ref_delete_description")
        },
        {
            label: t("studio_js_ref_fluent_query"),
            code: "const result = await client.data.table(\"TABLE\")\n  .where(\"field\", \">\", value)\n  .orderBy(\"field\", \"desc\")\n  .limit(10)\n  .find();\nreturn result;",
            description: t("studio_js_ref_fluent_query_description")
        },
        {
            label: t("studio_js_ref_who_am_i"),
            code: "return context.user;",
            description: t("studio_js_ref_who_am_i_description")
        },
        {
            label: t("studio_js_ref_current_session"),
            code: "const session = client.auth.getSession();\nreturn session;",
            description: t("studio_js_ref_current_session_description")
        },
        {
            label: t("studio_js_ref_list_users"),
            code: "// One page: raise limit or page with offset while users.length < total\nconst { users, total } = await client.admin.listUsers({ limit: 50, offset: 0 });\nreturn { users, total };",
            description: t("studio_js_ref_list_users_description")
        },
        {
            label: t("studio_js_ref_custom_endpoint"),
            code: "const result = await client.call(\"/my-endpoint\", { key: \"value\" });\nreturn result;",
            description: t("studio_js_ref_custom_endpoint_description")
        }
    ];
}

export const JSEditorSidebar = ({
    tables,
    snippets,
    history,
    onSelectSnippet,
    onDeleteSnippet,
    onInsertCode
}: JSEditorSidebarProps) => {
    const { t } = useTranslation();
    const [activeTab, setActiveTab] = useState<"collections" | "snippets" | "history" | "reference">("collections");

    return (
        <div className={cls("flex flex-col h-full w-full bg-surface-card border-r", defaultBorderMixin)}>
            <Tabs value={activeTab} onValueChange={(v) => setActiveTab(v as "collections" | "snippets" | "history" | "reference")} variant="boxy" className="border-b border-hairline px-2 bg-surface-sheet shrink-0">
                <Tab value="collections">
                    <Tooltip title={t("studio_js_browse_tables")}>
                        <span className="text-xs">{t("studio_js_tables_tab")}</span>
                    </Tooltip>
                </Tab>
                <Tab value="reference">
                    <Tooltip title={t("studio_js_reference_tooltip")}>
                        <span className="text-xs">{t("studio_js_reference_title")}</span>
                    </Tooltip>
                </Tab>
                <Tab value="snippets">
                    <span className="text-xs">{t("studio_sql_sidebar_snippets")}</span>
                </Tab>
                <Tab value="history">
                    <span className="text-xs">{t("studio_sql_sidebar_history")}</span>
                </Tab>
            </Tabs>

            <div className="flex-grow overflow-hidden relative">
                {/* Collections browser */}
                {activeTab === "collections" && (
                    <div className="flex flex-col h-full">
                        <div className={cls("flex items-center justify-between px-3 py-2 border-b bg-surface-sheet h-10 shrink-0", defaultBorderMixin)}>
                            <Typography variant="caption" className="font-semibold uppercase tracking-wider text-text-disabled dark:text-text-disabled-dark">
                                {t("studio_js_tables_tab")}
                            </Typography>
                        </div>
                        <div className="flex-grow overflow-y-auto p-1 space-y-1 no-scrollbar">
                            {tables.length === 0 ? (
                                <div className="p-4 text-center">
                                    <Typography variant="caption" className="text-text-disabled dark:text-text-disabled-dark">
                                        {t("studio_schema_no_tables")}
                                    </Typography>
                                </div>
                            ) : (
                                tables.map(table => (
                                    <CollectionItem
                                        key={table.slug}
                                        collection={table}
                                        onInsertCode={onInsertCode}
                                    />
                                ))
                            )}
                        </div>
                    </div>
                )}

                {/* Quick reference */}
                {activeTab === "reference" && (
                    <div className="flex flex-col h-full">
                        <div className={cls("flex items-center justify-between px-3 py-2 border-b bg-surface-sheet h-10 shrink-0", defaultBorderMixin)}>
                            <Typography variant="caption" className="font-semibold uppercase tracking-wider text-text-disabled dark:text-text-disabled-dark">
                                {t("studio_js_reference_title")}
                            </Typography>
                        </div>
                        <div className="flex-grow overflow-y-auto p-2 space-y-2 no-scrollbar">
                            {quickReference(t).map((ref, i) => (
                                <div
                                    key={i}
                                    className={cls(
                                        "group p-2.5 rounded-lg border hover:border-primary/40 dark:hover:border-primary/40",
                                        "bg-surface-card transition-all cursor-pointer",
                                        defaultBorderMixin
                                    )}
                                    onClick={() => onInsertCode(ref.code)}
                                >
                                    <div className="flex items-center justify-between mb-1">
                                        <Typography variant="body2" className="text-text-primary dark:text-text-primary-dark font-semibold text-[13px]">
                                            {ref.label}
                                        </Typography>
                                        <CopyIcon size={14} className="text-text-disabled group-hover:text-primary transition-colors"/>
                                    </div>
                                    <Typography variant="caption" className="text-text-disabled dark:text-text-disabled-dark text-xs leading-tight">
                                        {ref.description}
                                    </Typography>
                                </div>
                            ))}
                        </div>
                    </div>
                )}

                {/* Snippets */}
                {activeTab === "snippets" && (() => {
                    const favorites = snippets.filter(s => s.isFavorite);
                    const others = snippets.filter(s => !s.isFavorite);

                    return (
                        <div className="flex flex-col h-full">
                            <div className={cls("flex items-center justify-between px-3 py-2 border-b bg-surface-sheet h-10 shrink-0", defaultBorderMixin)}>
                                <Typography variant="caption" className="font-semibold uppercase tracking-wider text-text-disabled dark:text-text-disabled-dark">{t("studio_sql_sidebar_snippets")}</Typography>
                            </div>
                            <div className="flex-grow overflow-y-auto p-2 space-y-2 no-scrollbar">
                                {snippets.length === 0 ? (
                                    <div className="p-4 text-center">
                                        <Typography variant="caption" className="text-text-disabled dark:text-text-disabled-dark">
                                            {t("studio_js_no_snippets")}
                                        </Typography>
                                    </div>
                                ) : (
                                    <>
                                        {favorites.length > 0 && (
                                            <div className="mb-3">
                                                <Typography variant="caption" className="text-[10px] font-semibold uppercase tracking-wider text-text-disabled dark:text-text-disabled-dark mb-2 px-1 flex items-center">
                                                    <StarIcon size={12} className="mr-1 text-amber-500 fill-current"/>
                                                    {t("studio_sql_sidebar_favorites")}
                                                </Typography>
                                                <div className="space-y-2">
                                                    {favorites.map(snippet => (
                                                        <SnippetItem key={snippet.id} snippet={snippet} onSelect={onSelectSnippet} onDelete={onDeleteSnippet}/>
                                                    ))}
                                                </div>
                                            </div>
                                        )}
                                        {others.length > 0 && (
                                            <div>
                                                {favorites.length > 0 && (
                                                    <Typography variant="caption" className="text-[10px] font-semibold uppercase tracking-wider text-text-disabled dark:text-text-disabled-dark mb-2 px-1">
                                                        {t("studio_sql_sidebar_other_snippets")}
                                                    </Typography>
                                                )}
                                                <div className="space-y-2">
                                                    {others.map(snippet => (
                                                        <SnippetItem key={snippet.id} snippet={snippet} onSelect={onSelectSnippet} onDelete={onDeleteSnippet}/>
                                                    ))}
                                                </div>
                                            </div>
                                        )}
                                    </>
                                )}
                            </div>
                        </div>
                    );
                })()}

                {/* History */}
                {activeTab === "history" && (
                    <div className="flex flex-col h-full">
                        <div className={cls("flex items-center justify-between px-3 py-2 border-b bg-surface-sheet h-10 shrink-0", defaultBorderMixin)}>
                            <Typography variant="caption" className="font-semibold uppercase tracking-wider text-text-disabled dark:text-text-disabled-dark">{t("studio_sql_sidebar_history")}</Typography>
                        </div>
                        <div className="flex-grow overflow-y-auto p-1 space-y-1 no-scrollbar">
                            {history.length === 0 ? (
                                <div className="p-4 text-center">
                                    <Typography variant="caption" className="text-text-disabled dark:text-text-disabled-dark">
                                        {t("studio_js_no_history")}
                                    </Typography>
                                </div>
                            ) : (
                                [...history].reverse().map((code, i) => (
                                    <div
                                        key={i}
                                        className="p-2 py-1.5 rounded hover:bg-surface-hover cursor-pointer group transition-colors flex items-start"
                                        onClick={() => onSelectSnippet(code)}
                                    >
                                        <ClockIcon size={12} className="mt-1 mr-2 text-text-disabled dark:text-text-disabled-dark group-hover:text-primary transition-colors flex-shrink-0"/>
                                        <Typography variant="caption" className="text-text-secondary dark:text-text-secondary-dark group-hover:text-text-primary dark:group-hover:text-text-primary-dark text-xs line-clamp-2 leading-tight flex-grow font-mono">
                                            {code.length > 120 ? code.substring(0, 120) + "…" : code}
                                        </Typography>
                                    </div>
                                ))
                            )}
                        </div>
                    </div>
                )}
            </div>
        </div>
    );
};

// ─── Sub-components ──────────────────────────────────────────────────

function CollectionItem({ collection, onInsertCode }: { collection: TableInfo; onInsertCode: (code: string) => void }) {
    const [expanded, setExpanded] = useState(false);
    const { t } = useTranslation();

    return (
        <div>
            <div
                className="flex items-center p-1 cursor-pointer hover:bg-surface-hover rounded transition-colors group relative"
                onClick={() => setExpanded(!expanded)}
            >
                <ChevronRightIcon size={12} className={cls("mr-1 shrink-0 transition-transform", expanded && "rotate-90")}/>
                <DatabaseIcon size={14} className="mr-1 shrink-0 text-text-disabled dark:text-text-disabled-dark"/>
                <Typography variant="body2" className="text-text-secondary dark:text-text-secondary-dark text-xs truncate flex-1 min-w-0">
                    {collection.slug}
                </Typography>
                <Tooltip title={t("studio_js_insert_find_snippet")}>
                    <IconButton aria-label={t("studio_js_insert_find_snippet")}
                        size="smallest"
                        className="opacity-0 group-hover:opacity-100 focus-visible:opacity-100 [@media(hover:none)]:opacity-100 text-text-disabled hover:text-primary transition-all"
                        onClick={(e) => {
                            e.stopPropagation();
                            onInsertCode(`const result = await ${tableAccessExpression(collection)}.find({ limit: 20 });\nreturn result;`);
                        }}
                    >
                        <PlusIcon size={iconSize.smallest}/>
                    </IconButton>
                </Tooltip>
            </div>
            {expanded && collection.columns.length > 0 && (
                <div className={cls("ml-5 mt-1 space-y-0.5 border-l", defaultBorderMixin)}>
                    {collection.columns.map(prop => (
                        <div
                            key={prop}
                            className="flex items-center p-1 pl-2 hover:bg-surface-hover rounded-r cursor-pointer transition-colors group/prop relative min-h-[28px]"
                            onClick={() => onInsertCode(`"${prop}"`)}
                        >
                            <ColumnsIcon size={12} className="mr-1.5 shrink-0 text-text-disabled dark:text-text-disabled-dark"/>
                            <Typography variant="caption" className="text-text-primary dark:text-text-primary-dark text-xs truncate flex-grow font-mono">{prop}</Typography>
                        </div>
                    ))}
                </div>
            )}
        </div>
    );
}

function SnippetItem({ snippet, onSelect, onDelete }: { snippet: JSSnippet; onSelect: (code: string) => void; onDelete: (id: string) => void }) {
    const { t } = useTranslation();
    return (
        <div
            className={cls("group p-2 rounded border hover:border-hairline-strong bg-surface-card transition-all cursor-pointer relative", defaultBorderMixin)}
            onClick={() => onSelect(snippet.code)}
        >
            <Typography variant="body2" className="text-text-primary dark:text-text-primary-dark font-medium text-[13px] truncate pr-6">
                {snippet.name}
            </Typography>
            <Typography variant="caption" className="text-text-secondary dark:text-text-secondary-dark text-xs block mt-1 truncate font-mono">
                {snippet.code}
            </Typography>
            <IconButton aria-label={t("delete")}
                size="smallest"
                className="absolute right-1 top-1 opacity-0 group-hover:opacity-100 focus-visible:opacity-100 [@media(hover:none)]:opacity-100 text-text-disabled hover:text-red-500 transition-opacity"
                onClick={(e) => {
                    e.stopPropagation();
                    onDelete(snippet.id);
                }}
            >
                <Trash2Icon size={iconSize.smallest}/>
            </IconButton>
        </div>
    );
}
