
import React, { useState } from "react";
import {
    Button,
    ChevronRightIcon,
    CircularProgress,
    cls,
    ColumnsIcon,
    CopyIcon,
    defaultBorderMixin,
    IconButton,
    iconSize,
    Menu,
    MenuItem,
    MoreVerticalIcon,
    RefreshCwIcon,
    TableIcon,
    Typography
} from "@corabase/ui";
import type { TableInfo } from "./sql_editor_types";
import { tableStatementTemplates } from "../../utils/sql_utils";
import { ErrorView, useTranslation } from "@corabase/app";

export const SchemaBrowser = ({
    onTableClick,
    schemas,
    isSchemaLoading,
    schemaError,
    onRetrySchema
}: {
    onTableClick?: (tableName: string) => void,
    schemas: Record<string, TableInfo[]>,
    isSchemaLoading: boolean,
    schemaError: string | null,
    onRetrySchema: () => void
}) => {
    const [expandedSchemas, setExpandedSchemas] = useState<Record<string, boolean>>({ public: true });
    const [expandedTables, setExpandedTables] = useState<Record<string, boolean>>({});
    const { t } = useTranslation();

    if (isSchemaLoading) return <div className="p-4 flex justify-center"><CircularProgress size="small"/></div>;
    if (schemaError) return (
        <div className="p-2">
            <ErrorView error={schemaError} onRetry={onRetrySchema}/>
        </div>
    );

    return (
        <div className="flex flex-col h-full overflow-hidden">
            <div className={cls("flex items-center justify-between px-3 py-2 border-b bg-surface-sheet h-10 shrink-0", defaultBorderMixin)}>
                <Typography variant="caption" className="font-semibold uppercase tracking-wider text-text-disabled dark:text-text-disabled-dark">{t("studio_schema_tables")}</Typography>
                <IconButton aria-label={t("refresh")} size="small" onClick={onRetrySchema} title={t("refresh")}>
                    <RefreshCwIcon size={iconSize.smallest}/>
                </IconButton>
            </div>

            <div className="flex-grow overflow-y-auto no-scrollbar p-1">
                {Object.keys(schemas).length === 0 ? (
                    <div className="p-4 text-center">
                        <Typography variant="caption" className="text-text-disabled dark:text-text-disabled-dark italic">{t("studio_schema_no_tables")}</Typography>
                    </div>
                ) : Object.entries(schemas).map(([schemaName, tables]) => (
                    <div key={schemaName} className="mb-2">
                        <div
                            className="flex items-center p-1 cursor-pointer hover:bg-surface-hover rounded transition-colors"
                            onClick={() => setExpandedSchemas(prev => ({ ...prev,
[schemaName]: !prev[schemaName] }))}
                        >
                            <ChevronRightIcon size={12} className={cls("mr-1 shrink-0 transition-transform", expandedSchemas[schemaName] ? "rotate-90" : "")}/>
                            <Typography variant="body2" className="text-text-primary dark:text-text-primary-dark font-medium text-xs truncate flex-grow">{schemaName}</Typography>
                        </div>

                        {expandedSchemas[schemaName] && (
                            <div className="ml-3 mt-1 space-y-1">
                                {tables.map(table => (
                                    <div key={table.tableName}>
                                        <div
                                            className="flex items-center p-1 cursor-pointer hover:bg-surface-hover rounded transition-colors group relative"
                                            onClick={() => setExpandedTables(prev => ({ ...prev,
[`${schemaName}.${table.tableName}`]: !prev[`${schemaName}.${table.tableName}`] }))}
                                        >
                                            <ChevronRightIcon size={12} className={cls("mr-1 shrink-0 transition-transform", expandedTables[`${schemaName}.${table.tableName}`] ? "rotate-90" : "")}/>
                                            <TableIcon size={14} className="mr-1 shrink-0 text-text-disabled dark:text-text-disabled-dark"/>
                                            <Typography variant="body2" className="text-text-secondary dark:text-text-secondary-dark text-xs truncate flex-1 min-w-0">{table.tableName}</Typography>

                                            <div className="flex opacity-0 group-hover:opacity-100 focus-within:opacity-100 has-[[data-state=open]]:opacity-100 [@media(hover:none)]:opacity-100 absolute right-1 items-center bg-surface-raised px-1 gap-1 rounded transition-opacity">
                                                <IconButton aria-label={t("copy_table_name")}
                                                    size="small"
                                                    onClick={(e) => {
                                                        e.stopPropagation();
                                                        navigator.clipboard.writeText(table.tableName);
                                                    }}
                                                    title={t("copy_table_name")}
                                                >
                                                    <CopyIcon size={iconSize.small}/>
                                                </IconButton>

                                                <Menu
                                                    trigger={
                                                        <IconButton aria-label={t("generate_sql_templates")}
                                                            size={"small"}
                                                            onClick={(e) => e.stopPropagation()}
                                                            title={t("generate_sql_templates")}
                                                        >
                                                            <MoreVerticalIcon size={iconSize.small}/>
                                                        </IconButton>
                                                    }
                                                >
                                                    <MenuItem dense className="text-xs" onClick={(e: React.MouseEvent) => {
                                                        e.stopPropagation();
                                                        onTableClick?.(tableStatementTemplates(schemaName, table).selectTop);
                                                    }}>{t("studio_schema_template_select_top", { count: 100 })}</MenuItem>
                                                    <MenuItem dense className="text-xs" onClick={(e: React.MouseEvent) => {
                                                        e.stopPropagation();
                                                        onTableClick?.(tableStatementTemplates(schemaName, table).selectAll);
                                                    }}>{t("studio_schema_template_select_all")}</MenuItem>
                                                    <MenuItem dense className="text-xs" onClick={(e: React.MouseEvent) => {
                                                        e.stopPropagation();
                                                        onTableClick?.(tableStatementTemplates(schemaName, table).insert);
                                                    }}>{t("studio_schema_template_insert")}</MenuItem>
                                                    <MenuItem dense className="text-xs" onClick={(e: React.MouseEvent) => {
                                                        e.stopPropagation();
                                                        onTableClick?.(tableStatementTemplates(schemaName, table).update);
                                                    }}>{t("studio_schema_template_update")}</MenuItem>
                                                </Menu>

                                                <Button
                                                    variant="text"
                                                    size="small"
                                                    className="text-[10px] text-primary uppercase min-h-0 py-0.5 px-1 font-medium ml-1 flex-shrink-0 leading-none h-[22px]"
                                                    onClick={(e) => {
                                                        e.stopPropagation();
                                                        onTableClick?.(tableStatementTemplates(schemaName, table).selectTop);
                                                    }}
                                                >
                                                    SELECT
                                                </Button>
                                            </div>
                                        </div>

                                        {expandedTables[`${schemaName}.${table.tableName}`] && (
                                            <div className={cls("ml-5 mt-1 space-y-0.5 border-l", defaultBorderMixin)}>
                                                {table.columns.map(col => (
                                                    <div key={col.name} className="flex items-center p-1 group pl-2 hover:bg-surface-hover rounded-r relative min-h-[28px]">
                                                        <ColumnsIcon size={12} className="mr-1.5 shrink-0 text-text-disabled dark:text-text-disabled-dark"/>
                                                        <Typography variant="caption" className="text-text-primary dark:text-text-primary-dark text-xs truncate flex-grow mr-2">{col.name}</Typography>
                                                        <Typography variant="caption" className="text-text-disabled dark:text-text-disabled-dark text-[9px] truncate mr-1 uppercase shrink-0" title={col.dataType}>{col.dataType}</Typography>
                                                        <IconButton aria-label={t("copy_column_name")}
                                                            size="smallest"
                                                            className="opacity-0 group-hover:opacity-100 focus-visible:opacity-100 [@media(hover:none)]:opacity-100 absolute right-1 bg-surface-sheet transition-colors pointer-events-auto"
                                                            onClick={(e) => {
                                                                e.stopPropagation();
                                                                navigator.clipboard.writeText(col.name);
                                                            }}
                                                            title={t("copy_column_name")}
                                                        >
                                                            <CopyIcon size={iconSize.smallest}/>
                                                        </IconButton>
                                                    </div>
                                                ))}
                                            </div>
                                        )}
                                    </div>
                                ))}
                            </div>
                        )}
                    </div>
                ))}
            </div>
        </div>
    );
};
