/**
 * Recursively makes all properties optional.
 * Used to type partial translation overrides.
 */
export type DeepPartial<T> = T extends object
    ? { [K in keyof T]?: DeepPartial<T[K]> }
    : T;

/**
 * All user-visible strings used internally by @corabase/app.
 * Pass a `DeepPartial<CorabaseTranslations>` via the `translations` prop
 * on your Corabase entry-point component to override any key, or to add
 * a new locale.
 *
 * @group Core
 */
export interface CorabaseTranslations {
    // ─── Form actions ────────────────────────────────────────────
    save: string;
    create: string;
    /** Used when duplicating an existing entity */
    create_copy: string;
    save_and_close: string;
    create_copy_and_close: string;
    create_and_close: string;
    /** Discard changes on an existing entity */
    discard: string;
    /** Clear a new/copy form (not yet persisted) */
    clear: string;
    cancel: string;

    // ─── Entity actions ──────────────────────────────────────────
    edit: string;
    copy: string;
    delete: string;
    delete_not_allowed: string;
    edit_entity?: string;
    back_to_detail?: string;

    // ─── Delete dialog ───────────────────────────────────────────
    delete_confirmation_title: string;
    delete_confirmation_body: string;
    delete_multiple_confirmation_body: string;

    // ─── Unsaved-changes dialog ───────────────────────────────────
    unsaved_changes_title: string;
    unsaved_changes_body: string;
    discard_changes: string;
    keep_editing: string;
    /** Dialog title when clearing a new/copy form */
    clear_form?: string;
    /** Confirmation body when discarding changes on an existing entity */
    discard_changes_confirmation?: string;
    /** Confirmation body when clearing a new/copy form */
    clear_form_confirmation?: string;

    // ─── Collection table / toolbar ──────────────────────────────
    search: string;
    find_by_id: string;
    find_entity_by_id: string;
    filter: string;
    clear_filter: string;
    clear_filter_sort: string;
    clear_sort: string;
    /** Toolbar control that orders the collection, outside the table view */
    sort: string;
    sort_by: string;
    /** Heading over the columns a further key can still be added from */
    sort_then_by: string;
    /** What the next click does to a key currently running descending */
    sort_ascending: string;
    /** …and to one currently running ascending */
    sort_descending: string;
    /** …and to one whose next click clears it, which is the third state a header cycles through */
    sort_remove: string;
    /** Promote a key over the one above it, which is what changes which key decides */
    sort_move_up: string;
    sort_move_down: string;
    /** Drop one key of a multi-column sort, leaving the rest in place */
    sort_remove_key: string;
    /** A key's rank in a multi-column sort. Supports `{{position}}` interpolation, 1-based. */
    sort_key_position: string;
    /** How a column is added under the sort already in place, rather than replacing it */
    sort_shift_click_hint: string;
    /** Stands in for a subcollection list on an entity that has never been saved */
    save_entity_before_subcollections: string;
    /** Reset all active filters */
    clear_all: string;
    no_items: string;
    no_entries_found: string;
    all_entries_loaded: string;
    /** A list or card view that could not load: "Error loading data: {{message}}". */
    error_loading_data_message?: string;
    /** The search bar's clear button. */
    clear_search?: string;
    /** The button that opens a time-of-day field's picker. */
    open_time_picker?: string;
    /** Relative time, as list, card and history dates say it. `{{count}}` is the number. */
    relative_just_now?: string;
    relative_in_a_moment?: string;
    relative_minutes_ago?: string;
    relative_in_minutes?: string;
    relative_hours_ago?: string;
    relative_in_hours?: string;
    relative_days_ago?: string;
    relative_in_days?: string;
    create_your_first_entry: string;
    no_results_filter_sort: string;
    /** An empty view the user narrowed with filters */
    no_results_filter: string;
    /** Shown when a text search yields no results. Supports `{{search}}` interpolation. */
    no_results_search?: string;
    add: string;
    remove: string;
    copy_id: string;
    add_specific: string;
    /**
     * Offer to create the row a search did not find, with the search text as
     * its name — e.g. `Add "Acme Corp"`.
     */
    add_named: string;
    select_specific: string;
    select_from: string;
    done: string;
    log_out: string;
    column_cannot_be_edited: string;
    close: string;
    hide_list: string;
    show_list: string;
    unsaved_local_changes: string;
    unsaved_local_changes_description: string;
    preview_changes: string;
    apply_changes: string;
    discard_local_changes: string;
    preview_local_changes: string;
    preview_local_changes_description: string;
    type: string;
    string: string;
    number: string;
    boolean: string;
    date: string;
    map: string;
    array: string;
    arrays_of_arrays_not_supported: string;
    data_type_not_supported: string;
    browser_does_not_support_audio: string;
    user_not_found: string;

    // ─── Collection view actions ──────────────────────────────────
    /** "Delete" action on collections, may require permissions check */
    delete_selected: string;
    cannot_delete_selected: string;

    // ─── Array / field containers ─────────────────────────────────
    /** Label for buttons that add a new item to a list */
    add_entry: string;
    add_on_top: string;
    add_below: string;
    /** Label when a fieldName is provided — "Add to {fieldName}" */
    add_to_field: string;
    /** Placeholder for the 'value' input in a KeyValue field */
    value: string;
    /** Placeholder for the 'key' input in a KeyValue field */
    key: string;
    /** Drag and drop help text for multiple files */
    drag_drop_multiple: string;
    /** Drag and drop help text for a single file */
    drag_drop_single: string;
    /** Help text on a single-file field that already holds a file */
    drag_drop_replace?: string;

    // ─── Navigation / scaffold ────────────────────────────────────
    open_menu: string;
    close_drawer: string;
    navigation_drawer: string;
    collapse: string;
    expand: string;
    /** Tooltip for the language switcher in the drawer footer */
    change_language?: string;
    /** Tooltip for the theme toggle in the drawer footer */
    toggle_theme?: string;
    /** Aria label for the user menu trigger in the drawer footer */
    user_menu?: string;
    /** Names a split view's divider between a sidebar and what it opens */
    resize_sidebar?: string;
    /** Names a split view's divider between an editor and its results */
    resize_editor?: string;
    /** Names the divider between a collection list and the open record */
    resize_list?: string;
    /** Names the drawer's CMS / Studio switch */
    panel_mode?: string;
    panel_mode_content?: string;
    panel_mode_studio?: string;
    /** Placeholder of the command palette's search field */
    command_palette_placeholder?: string;
    /** Accessible name of the command palette's search field */
    command_palette_search?: string;
    /** Accessible name of the command palette's result list */
    command_palette_results?: string;
    /** Shown when nothing in the command palette matches */
    command_palette_no_results?: string;
    /** Command palette group heading for collections */
    command_palette_group_collections?: string;
    /** Command palette group heading for navigation entries */
    command_palette_group_navigation?: string;
    /** Command palette group heading for actions */
    command_palette_group_actions?: string;
    /** Command palette action that switches to Studio */
    command_palette_switch_to_studio?: string;
    /** Command palette action that switches from Studio back to the admin panel */
    command_palette_switch_to_cms?: string;
    /** Command palette action that switches to the dark theme */
    command_palette_switch_to_dark?: string;
    /** Command palette action that switches to the light theme */
    command_palette_switch_to_light?: string;
    /** Key hints at the foot of the command palette */
    command_palette_hint?: string;

    // ─── Error states ─────────────────────────────────────────────
    error: string;
    error_loading_data?: string;
    error_check_server_logs?: string;
    error_technical_details?: string;
    error_uploading_file: string;
    error_deleting: string;
    error_before_delete: string;
    error_firestore_index: string;
    /** Banner title while the realtime connection is down and live views are not updating */
    realtime_connection_lost_title: string;
    /** Banner body for the same */
    realtime_connection_lost_body: string;
    /** The app bar pill that opens the RLS simulator */
    rls_simulate_access: string;
    /** What the simulator does, at the top of its popover */
    rls_simulate_access_description: string;
    /** The "Connect AI" button in the drawer: the app's MCP server */
    mcp_connect: string;
    /** Heading of the Connect AI popover */
    mcp_connect_title: string;
    /** What connecting an AI agent does, under the heading */
    mcp_connect_description: string;
    /** Connect AI tab for any other MCP client */
    mcp_connect_tab_other: string;
    /** Under the `claude mcp add` command */
    mcp_connect_claude_code_hint: string;
    /** One-click install button for an editor; {{client}} is its name */
    mcp_connect_add_to: string;
    /** Under the Add to Cursor button */
    mcp_connect_cursor_hint: string;
    /** Under the Add to VS Code button */
    mcp_connect_vscode_hint: string;
    /** How to add the URL as a connector in Claude */
    mcp_connect_claude_steps: string;
    /** Link to Claude's connector settings */
    mcp_connect_open_claude: string;
    /** How to add the URL as a connector in ChatGPT */
    mcp_connect_chatgpt_steps: string;
    /** Under the generic mcpServers configuration */
    mcp_connect_other_hint: string;
    /** On localhost: why Claude and ChatGPT are not offered */
    mcp_connect_remote_only_local: string;
    /** Heading of the list of agents this person connected */
    mcp_connected_agents: string;
    /** The list of connected agents is empty */
    mcp_no_connected_agents: string;
    /** Revoke one connected agent */
    mcp_disconnect: string;
    /** After a disconnect: an issued access token lasts up to an hour */
    mcp_disconnected_note: string;
    /** The connected agents could not be loaded; {{message}} is why */
    mcp_grants_error: string;
    /** Shown to an administrator while /mcp is off */
    mcp_off_title: string;
    /** Why an administrator would turn /mcp on */
    mcp_off_description: string;
    /** How to turn /mcp on under cora dev */
    mcp_off_local: string;
    /** Before the variables that turn /mcp on for a deployment */
    mcp_off_deployed: string;
    /** Simulator tab: simulate a role */
    rls_simulate_tab_role: string;
    /** Simulator tab: simulate an existing user */
    rls_simulate_tab_user: string;
    /** Simulator tab: simulate a service API key */
    rls_simulate_tab_api_key: string;
    /** Optional uid sent with a simulated role */
    rls_simulate_user_id_optional: string;
    /** Button starting a role simulation */
    rls_simulate_apply: string;
    /** Button ending the simulation */
    rls_simulate_stop: string;
    /** Placeholder of the simulator's user search */
    rls_simulate_search_users: string;
    /** The user search found nobody */
    rls_simulate_no_users: string;
    /** The project has no live service keys */
    rls_simulate_no_api_keys: string;
    /** The simulator could not load its options; {{message}} is why */
    rls_simulate_options_error: string;
    /** The simulator's user search failed; {{message}} is why */
    rls_simulate_users_error: string;
    /** Banner: simulating a role, {{role}} */
    rls_simulation_viewing_as_role: string;
    /** Banner: simulating uid {{user}} holding {{role}} */
    rls_simulation_viewing_as_role_user: string;
    /** Banner: simulating an existing user, {{user}} */
    rls_simulation_viewing_as_user: string;
    /** Banner: simulating a service key, {{name}} and its prefix {{prefix}} */
    rls_simulation_viewing_as_api_key: string;
    /** Banner: {{count}} collections show this identity nothing */
    rls_simulation_hidden_collections: string;
    /** Same, for one collection */
    rls_simulation_hidden_collections_one: string;
    /** Banner: {{count}} fields this identity cannot read */
    rls_simulation_masked_columns: string;
    /** Same, for one field */
    rls_simulation_masked_columns_one: string;
    /** Banner while the per-collection preview loads */
    rls_simulation_counting: string;
    /** Banner when the per-collection preview failed; {{message}} is why */
    rls_simulation_count_failed: string;
    /** Banner body: what the data views show while simulating */
    rls_simulation_note: string;
    create_index: string;
    value_is_not_reference: string;
    click_to_edit: string;
    data_is_not_array_of_references: string;
    collection_does_not_exist: string;

    // ─── Misc ─────────────────────────────────────────────────────
    loading: string;
    local_changes_applied: string;
    local_changes_discarded: string;
    open_in_console: string;
    see_console_details: string;
    drop_here_create_group: string;
    filter_for_null_values: string;
    value_updated_elsewhere: string;
    /** Banner over a form whose record someone else deleted while it was open */
    entity_deleted_elsewhere: string;
    /** That banner's action: keep the form's values as a new record */
    save_as_new: string;
    add_property: string;
    edit_name: string;
    this_entity_not_exist: string;
    internal_error: string;
    /** Shown in unsaved-changes dialogs */
    are_you_sure_leave: string;
    passkey_error_unsupported: string;

    // ─── Entity form feedback ─────────────────────────────────────
    /** Snackbar message after a successful save */
    saved_correctly: string;
    /** Snackbar title when a beforeSave callback throws */
    error_before_saving: string;
    /** Snackbar title when an afterSave callback throws */
    error_after_saving: string;
    /** Snackbar title when the save itself fails */
    error_saving_entity: string;
    /** A save refused because the record changed since the form opened it (`412`). */
    error_record_changed_elsewhere: string;
    /** Alert shown when the entity does not exist in the database */
    entity_does_not_exist: string;
    /** Tooltip when the form has unsaved modifications */
    form_modified: string;
    /** Tooltip when the form is in sync with the database */
    form_in_sync: string;
    /** Tooltip/alert shown when form has validation errors */
    fix_errors_before_saving?: string;
    /** Above the fields a save went through with: untouched values that already broke a rule. */
    form_predating_rule_violations: string;
    /** A form creating a record that leaves out required fields with no default; `{{fields}}` names them. */
    form_required_fields_not_shown: string;

    admin: string;
    home: string;
    this_form_has_errors: string;
    error_loading_navigation: string;
    /** The panel could not load the tables the server serves; `{{message}}` is why. */
    tables_load_failed: string;
    /** The server refused to list its tables because the session is no longer valid. */
    tables_load_signed_out: string;
    error_loading_auth: string;
    this_form_has_been_modified: string;
    current_form_in_sync: string;
    unexpected_value: string;
    unexpected_value_click_to_edit: string;
    unexpected_reference_value: string;
    copy_url_to_clipboard: string;
    open_image_in_new_tab: string;
    reference_not_set: string;
    reference_does_not_exist: string;
    entity_not_found: string;
    /** Why a record the URL names is not there, without asserting it never was. */
    entity_not_found_body?: string;
    collection_not_found?: string;
    collection_not_found_body?: string;
    collection_not_found_hint?: string;
    /** Way out of a record that does not exist. `{{name}}` is the collection. */
    back_to_collection?: string;
    file_not_found: string;
    unsaved_changes_in_entity: string;
    delete_this_role: string;
    no_roles_yet: string;
    create_default_roles: string;
    delete_role_confirmation: string;
    delete_this_user: string;
    no_users_yet: string;
    add_logged_user_as_admin: string;
    add_current_user_as_admin: string;
    create_default_roles_and_add_admin: string;
    delete_user_confirmation: string;
    create_your_users_and_roles: string;
    no_users_or_roles_defined: string;
    save_before_changing_schema: string;
    edit_schema_for_this_form: string;
    no_permissions_to_edit_collection: string;

    // ─── Rename group dialog ──────────────────────────────────────
    rename_group: string;
    group_name_label: string;
    group_name_empty_error: string;
    group_name_exists_error: string;

    // ─── Search ───────────────────────────────────────────────────
    search_collections: string;
    home_no_tables_title?: string;
    home_no_tables_body?: string;
    home_no_tables_dev?: string;
    home_no_tables_docs?: string;

    // ─── Navigation groups ────────────────────────────────────────
    /** Default group name shown when collections/views have no explicit group */
    views_group: string;

    // ─── Entity Edit View ─────────────────────────────────────────
    youd_need_to_save_before_additional_collections: string;

    // ─── Not Found Page ───────────────────────────────────────────
    page_not_found: string;
    page_not_found_body: string;
    back_to_home: string;

    // ─── Collection Editor ─────────────────────────────────────────
    default_collection_view: string;
    table_view: string;
    cards_view: string;
    kanban_view: string;
    choose_how_entities_displayed_default: string;

    document_view: string;
    side_panel: string;
    full_screen: string;
    should_documents_opened_full_screen: string;

    select_custom_view: string;
    no_custom_views_defined: string;
    select_custom_action: string;
    no_custom_actions_defined: string;

    no_collections_found: string;
    start_building_collections: string;
    create_first_collection: string;
    define_collections_programmatically: string;

    no_permissions_edit_collection: string;
    no_permissions_create_collection: string;
    create_collection: string;
    update_collection: string;

    new_collection: string;
    collection_with_name: string;
    is_subcollection_of: string;
    name: string;
    collection_name_description: string;
    path: string;
    relative_path_to_parent: string;
    path_in_database: string;
    singular_name: string;
    singular_name_description: string;
    description: string;
    description_of_collection: string;
    collection_id: string;
    collection_id_description: string;
    collection_group: string;
    collection_group_description: string;
    advanced_settings: string;
    doc_history_global: string;
    doc_history_enabled: string;
    doc_history_not_enabled: string;
    doc_history_description: string;
    document_id_generation: string;
    code_defined: string;
    users_must_define_id: string;
    users_can_define_id: string;
    doc_id_auto_generated: string;
    config_doc_id_generation: string;
    enable_text_search: string;
    text_search_description: string;
    default_text: string;

    custom_actions: string;
    more_info: string;
    define_custom_actions_cli: string;
    action_defined_in_code: string;
    add_custom_entity_action: string;
    remove_this_action: string;
    remove_action_warning: string;

    subcollections_of: string;
    add_subcollection: string;
    custom_views: string;
    define_custom_views_cli: string;
    view_defined_in_code: string;
    add_custom_entity_view: string;
    delete_this_subcollection: string;
    remove_collection_warning: string;
    remove_this_view: string;
    remove_view_warning: string;

    no_collection_selected: string;
    code_for_collection: string;
    use_config_define_json: string;
    customise_collection_code: string;
    copied: string;

    property_cant_be_edited: string;
    property_not_editable_description: string;
    delete_this_property: string;
    delete_property_warning: string;
    error_must_specify_id: string;
    error_id_format: string;
    error_id_already_exists: string;
    error_must_specify_title: string;
    custom_or_other: string;
    select_property_widget: string;
    error_changing_data_type: string;
    required: string;

    enum_form_dialog: string;
    imported_data_preview: string;
    entities_with_same_id_overwritten: string;
    collection_editor: string;
    data_property_mapping: string;
    property_edit_view: string;
    all_of_these: string;
    any_of_these: string;

    only_admins_edit_roles: string;
    error_user_not_found: string;
    /** Placeholder / label for the "all roles" filter option */
    all_roles: string;
    role: string;
    name_of_this_role: string;
    id_of_this_role: string;
    create_entities: string;
    read_entities: string;
    update_entities: string;
    delete_entities: string;
    all_collections: string;
    create_entities_in_collections: string;
    access_all_data_in_every_collection: string;
    update_data_in_any_collection: string;
    delete_data_in_any_collection: string;
    allow_all_permissions_in_this_collections: string;
    all: string;
    customise_permissions_description: string;
    create_collections: string;
    yes: string;
    no: string;
    can_user_create_collections: string;
    edit_collections: string;
    only_own_collections: string;
    own: string;
    can_user_edit_collections: string;
    delete_collections: string;
    can_user_delete_collections: string;
    error_saving_role: string;
    create_role: string;
    update: string;

    only_admins_change_roles: string;
    must_be_at_least_one_admin: string;
    logged_user_not_found: string;
    user: string;
    user_id: string;
    error_updating_asset: string;
    error_deleting_asset: string;
    name_of_this_user: string;
    email_of_this_user: string;
    roles: string;
    create_user: string;

    filters: string;
    /** Tooltip on the record count in the collection toolbar */
    records_in_view: string;
    multiple_entities: string;
    unsaved_changes: string;
    so_empty: string;
    no_results: string;
    refresh_data: string;
    dark_mode: string;
    light_mode: string;
    system_mode: string;
    join_newsletter: string;
    /** The rule between the email form and the provider row in LoginView's form-first layout. */
    or_continue_with: string;
    ok: string;
    save_collection_config: string;
    search_for_more_icons: string;
    ai_modified: string;
    size_label: string;
    group_by: string;
    initialize_kanban_order: string;

    users: string;
    add_user: string;
    add_role: string;
    is_admin: string;
    default_permissions: string;
    created_on: string;
    email: string;
    id: string;
    read: string;

    // data import
    column_in_file: string;
    map_to_property: string;
    default_values: string;
    default_values_description: string;
    property: string;
    default_value: string;
    autogenerate_id: string;
    id_column_description: string;
    do_not_set_value: string;
    set_value_to_true: string;
    set_value_to_false: string;
    drag_and_drop_file: string;
    error_saving_data: string;
    retry: string;
    saving_data: string;
    entities_saved: string;
    do_not_close_tab: string;
    import: string;
    import_data: string;
    upload_file_description: string;
    back: string;
    next: string;
    save_data: string;
    use_column_as_id: string;
    do_not_import_property: string;
    import_problems_title: string;
    import_problems_description: string;
    import_problems_column: string;
    import_problems_example: string;
    import_problems_more: string;
    import_problem_not_a_number: string;
    import_problem_number_leading_zero: string;
    import_problem_number_too_precise: string;
    import_problem_not_a_boolean: string;
    import_problem_not_a_date: string;
    import_problem_ambiguous_date: string;
    import_problem_not_a_vector: string;
    import_problem_not_a_map: string;
    import_problem_not_a_geopoint: string;
    entities_will_be_overwritten: string;
    data_imported_successfully: string;

    // data export
    export: string;
    export_data: string;
    download_table_csv: string;
    csv: string;
    json: string;
    dates_as_timestamps: string;
    dates_as_strings: string;
    flatten_arrays: string;
    download: string;
    large_number_of_documents: string;
    too_many_documents_to_export: string;
    include_undefined_values: string;
    submit: string;

    no_filterable_properties: string;
    apply_filters: string;

    // ─── Filter Presets ──────────────────────────────────────────
    /** Label shown on the filter presets dropdown trigger */
    filter_presets?: string;
    /** Tooltip shown when hovering over a preset entry */
    filter_preset_apply?: string;
    /** Shown when a preset is active, with {{label}} interpolation */
    filter_preset_active?: string;

    list: string;
    table_view_mode: string;
    cards: string;
    board: string;
    initialize_kanban_order_desc: string;
    kanban_view_not_available: string;
    kanban_view_requires_enum: string;
    no_enum_values_configured: string;
    items_need_backfill: string;
    kanban_order_not_configured: string;
    /** A list in a one-line preview (a table cell, a card): `{{count}} items`. */
    preview_items_count?: string;
    preview_items_count_one?: string;
    /** A nested object in a one-line preview: `{{count}} fields`. */
    preview_fields_count?: string;
    preview_fields_count_one?: string;
    /** A list of typed blocks in a one-line preview: `{{count}} blocks`. */
    preview_blocks_count?: string;
    preview_blocks_count_one?: string;
    initialize: string;
    confirm_multiple_delete: string;
    delete_entity_confirm_title: string;
    /**
     * Confirmation for the destructive action on a tab whose rows are shared
     * through a junction. The row is not deleted — the parent's link to it is —
     * so this copy must not promise deletion.
     */
    /** Attach a row that already exists to this parent, on a junction-backed tab. */
    add_existing: string;
    unlink_entity_confirm_title: string;
    unlink_entity_confirm_body: string;
    confirm_multiple_unlink: string;
    /** The bulk remove button on a linked tab: unlinks the rows, deletes nothing */
    remove_from_record: string;
    /** Toast after rows were unlinked from a record */
    removed_from_record: string;

    no_filter: string;
    is_true: string;
    is_false: string;
    error_uploading_file_size: string;
    error_uploading_file_type: string;
    drag_drop_files: string;
    drag_drop_file: string;

    multiple_deleted: string;
    some_entities_deleted: string;
    error_deleting_entities: string;
    /** A bulk delete's rows that failed. `{{failed}}`, `{{total}}`, and the first `{{reason}}`. */
    delete_rows_failed?: string;
    deleted: string;

    /**
     * Selecting rows across a paginated view: the count, the escalation from
     * "the ones I ticked" to "every row that matches", and what the bulk
     * actions say while they work.
     */
    selection_select_all_loaded: string;
    selection_deselect_all: string;
    selection_options: string;
    selection_menu_all_loaded: string;
    selection_menu_all_matching: string;
    selection_menu_none: string;
    selection_reading_rows: string;
    selection_reading_rows_unknown: string;
    selection_deleting_progress: string;
    confirm_delete_selection: string;
    confirm_delete_selection_unknown: string;
    confirm_delete_selection_body: string;
    /** What an export is about to download, once a selection narrows it. */
    export_selection_count: string;
    export_selection_all_matching: string;

    select_reference: string;
    select_references: string;
    account_settings?: string;
    profile?: string;
    sessions?: string;
    security?: string;
    change_password?: string;
    current_password?: string;
    new_password?: string;
    confirm_password?: string;
    password_changed?: string;
    passwords_dont_match?: string;
    password_too_short?: string;
    password_change_not_available?: string;
    changing_password?: string;
    display_name?: string;
    photo_url?: string;
    save_profile?: string;
    saving?: string;
    no_active_sessions?: string;
    revoking?: string;
    revoke_all_sessions?: string;
    unknown_device?: string;
    unknown_address?: string;
    session_details?: string;
    revoke_session?: string;
    current?: string;
    role_id: string;
    role_name: string;
    add_reference: string;
    add_reference_to: string;

    /** RolesView — table & permissions */
    role_deleted_successfully: string;
    error_deleting_role: string;
    collection_permissions: string;
    collection: string;
    no_collections_configured: string;
    no_security_rules_defined: string;
    no_rules: string;

    /** UsersView — snackbar */
    bootstrap_admin_success: string;
    failed_to_bootstrap_admin: string;
    user_deleted_successfully: string;
    error_deleting_user: string;
    user_created_successfully?: string;
    invitation_sent?: string;
    invitation_sent_title?: string;
    temporary_password?: string;
    temporary_password_description?: string;
    temporary_password_email_failed_description?: string;
    copy_password?: string;
    password_copied?: string;

    /** UsersView — pagination & search */
    search_users?: string;
    created?: string;
    actions?: string;
    no_users_found?: string;
    reset_password?: string;
    reset_password_success?: string;
    reset_password_confirmation?: string;
    reset_password_send_email?: string;
    reset_password_set_manually?: string;
    reset_password_set_manually_description?: string;
    error_resetting_password?: string;

    /** Permission-denied empty states */
    no_permission_to_view_users?: string;
    no_permission_to_view_roles?: string;
    no_permission_description?: string;

    /** Editor table-bubble */
    add_row_before: string;
    add_row_after: string;
    delete_row: string;
    add_column_before: string;
    add_column_after: string;
    delete_column: string;
    delete_table: string;

    /** Editor image-bubble */
    alt_text: string;
    title: string;

    /** MapFieldBinding */
    a_property_of_this_map_has_error: string;

    /** AI Collection Generator Popover */
    generate_collection_with_ai: string;
    modify_collection_with_ai: string;
    ai_placeholder_create: string;
    ai_placeholder_modify: string;
    ai_assist: string;
    generating: string;

    /** Recently extracted strings for collection editor */
    this_is_subcollection_of: string;
    use_existing_paths_database: string;
    describe_collection_ai: string;
    generate_with_ai: string;
    create_from_json_config: string;
    paste_json_config: string;
    create_collection_from_file_formats: string;
    select_template: string;
    products: string;
    collection_products_subtitle: string;
    collection_users_subtitle: string;
    blog_posts: string;
    collection_blog_posts_subtitle: string;
    pages: string;
    collection_pages_subtitle: string;
    continue_from_scratch: string;

    /** Admin views config */
    admin_users: string;
    roles_menu: string;
    project_settings: string;

    // ─── Auth ────────────────────────────────────────────────────
    by_signing_in_you_agree_to_our: string;
    terms_and_conditions: string;
    and_our: string;
    privacy_policy: string;
    email_password: string;
    sign_in_with_google: string;

    // --- Auth error messages ---
    auth_user_not_found: string;
    auth_wrong_password: string;
    auth_user_disabled: string;
    auth_account_exists_with_different_credential: string;
    auth_account_exists_sign_in_with_password: string;
    auth_email_already_in_use: string;
    auth_google_permissions_required: string;
    auth_invalid_email_password: string;
    auth_enter_email_first: string;
    auth_password_reset_sent: string;
    auth_sign_in_account: string;
    auth_create_new_account: string;
    auth_password: string;
    auth_reset_password: string;
    auth_new_user: string;
    auth_have_account: string;
    auth_sign_in: string;
    auth_sign_up: string;
    auth_new_password_title: string;
    auth_new_password_subtitle: string;
    auth_password_requirements: string;
    auth_set_password: string;
    auth_password_changed_title: string;
    auth_password_changed_body: string;
    auth_continue_to_sign_in: string;
    auth_link_invalid_or_expired: string;
    auth_password_reset_unavailable: string;
    auth_verifying_email: string;
    auth_email_verified_title: string;
    auth_email_verified_body: string;
    auth_email_verification_failed_title: string;
    auth_email_verification_unavailable: string;
    auth_verify_email_proof_title: string;
    auth_verify_email_proof_body: string;
    auth_verify_email_password_label: string;
    auth_verify_email_with_password: string;
    auth_verify_email_without_password: string;
    auth_verify_email_wrong_password: string;
    auth_email_verified_password_removed_body: string;
    auth_confirm_email_sent_title: string;
    auth_confirm_email_sent_body: string;
    auth_email_not_confirmed: string;
    auth_mfa_title?: string;
    auth_mfa_subtitle?: string;
    auth_mfa_factor_label?: string;
    auth_mfa_factor_totp?: string;
    auth_mfa_code_label?: string;
    auth_mfa_verify?: string;
    auth_mfa_code_invalid?: string;
    auth_mfa_challenge_exhausted?: string;
    auth_mfa_expired?: string;
    auth_mfa_sign_in_again?: string;
    email_address?: string;
    email_change_description?: string;
    email_change_button?: string;
    email_change_pending?: string;
    email_change_taken?: string;
    email_change_undeliverable?: string;
    email_change_unchanged?: string;
    email_change_needs_second_factor?: string;
    auth_confirming_email_change?: string;
    auth_email_change_confirmed_title?: string;
    auth_email_change_confirmed_body?: string;
    auth_email_change_providers_removed?: string;
    auth_email_change_failed_title?: string;
    auth_email_change_continue?: string;
    auth_email_change_unavailable?: string;
    auth_signing_in_with_link?: string;
    auth_continue_with_platform?: string;
    auth_platform_signin_hint?: string;
    auth_magic_link_failed_title?: string;
    auth_magic_link_unavailable?: string;
    reset_mfa_title?: string;
    reset_mfa_description?: string;
    reset_mfa_confirm?: string;
    reset_mfa_success?: string;
    account_access_title?: string;
    /** The name of the "Disable or enable account" action on a user. */
    account_access_action?: string;
    account_disabled_label?: string;
    account_disabled_description?: string;
    account_disabled_success?: string;
    account_enabled_success?: string;

    auto_setup_collections_button: string;
    auto_setup_collections_title: string;
    auto_setup_collections_desc: string;
    this_can_take_a_minute: string;
    no_collections_found_to_setup: string;
    collections_have_been_setup: string;
    error_setting_up_collections: string;

    // --- Home ---

    // --- Welcome ---
    admin_panel_ready_bring_data: string;
    admin_panel_ready_get_started: string;
    auto_detect_collections: string;
    auto_detect_collections_desc: string;
    create_a_collection: string;
    create_collection_desc: string;
    read_the_docs: string;
    read_the_docs_desc: string;
    explore_docs: string;
    want_to_customize_with_code: string;
    to_scaffold_a_local_project: string;

    // ─── Collection Editor — Validation ──────────────────────────
    validation: string;
    unique: string;
    lowercase: string;
    uppercase: string;
    trim: string;
    min_length: string;
    max_length: string;
    less_than: string;
    more_than: string;

    // ─── Collection Editor — Property Edit ───────────────────────
    invalid_regular_expression: string;
    must_specify_target_collection: string;
    need_specify_repeat_field: string;
    need_specify_block_properties: string;
    incomplete_condition: string;

    // ─── Collection Editor — Display & Config ────────────────────
    kanban_column_property: string;
    select_a_property: string;
    kanban_property_not_found: string;
    no_enum_string_properties: string;
    kanban_column_description: string;
    create_property: string;
    order_property: string;
    order_property_not_found: string;
    no_number_properties: string;
    order_property_description: string;
    display_settings: string;
    default_row_size: string;
    side_dialog_width: string;
    side_dialog_width_description: string;
    inline_editing_enabled: string;
    inline_editing_disabled: string;
    inline_editing_description: string;
    include_json_view: string;
    no_json_view: string;
    json_view_description: string;
    not_found_suffix: string;

    // ─── Editor ─────────────────────────────────────────────────
    editor_text: string;
    editor_text_description: string;
    editor_heading_1: string;
    editor_heading_1_description: string;
    editor_heading_2: string;
    editor_heading_2_description: string;
    editor_heading_3: string;
    editor_heading_3_description: string;
    editor_todo_list: string;
    editor_todo_list_description: string;
    editor_bullet_list: string;
    editor_bullet_list_description: string;
    editor_numbered_list: string;
    editor_numbered_list_description: string;
    editor_quote: string;
    editor_quote_description: string;
    editor_code: string;
    editor_code_description: string;
    editor_image: string;
    editor_image_description: string;
    editor_multiple: string;
    editor_link: string;
    editor_save: string;
    editor_cancel: string;
    editor_remove_link: string;
    editor_paste_or_type_link: string;
    editor_invalid_url: string;
    editor_open_in_new_window: string;
    editor_bold: string;
    editor_italic: string;
    editor_underline: string;
    editor_strikethrough: string;
    editor_autocomplete: string;
    editor_autocomplete_description: string;

    // ─── Text Search Dialog ─────────────────────────────────────
    text_search_dialog_title: string;
    text_search_local_not_recommended: string;
    text_search_local_fetch_warning: string;
    text_search_external_suggestion: string;
    text_search_local_description: string;
    text_search_own_implementation: string;
    text_search_enable_for_collection: string;
    text_search_enable_for_project: string;
    text_search_enabled_snackbar: string;

    // ─── Settings ────────────────────────────────────────────────
    settings_heading: string;
    settings_project_name: string;
    settings_default_language: string;
    settings_default_language_caption: string;
    settings_enable_local_text_search: string;
    settings_local_text_search_caption: string;
    settings_doc_history_all_collections: string;
    settings_doc_history_caption: string;
    settings_theme: string;
    settings_primary_color: string;
    settings_secondary_color: string;
    settings_sample_theme_components: string;
    settings_drag_drop_logo: string;
    settings_security_rules: string;
    settings_security_rules_description: string;
    settings_security_rules_add_domain: string;
    settings_security_rules_caption: string;

    // ─── Studio: SQL Editor ─────────────────────────────────────
    studio_sql_executing_query?: string;
    studio_sql_query_error?: string;
    studio_sql_run_query_placeholder?: string;
    studio_sql_visual_execution_plan?: string;
    studio_sql_success?: string;
    studio_sql_no_results?: string;
    studio_sql_rows?: string;
    studio_sql_time?: string;
    studio_sql_copy_markdown?: string;
    studio_sql_export_json?: string;
    /** Export the SQL console's result as JSON with each value read by its column's type. */
    studio_sql_export_json_typed?: string;
    studio_sql_export_csv?: string;
    studio_sql_format_sql?: string;
    studio_sql_explain?: string;
    studio_sql_limit_1000: string;
    studio_sql_remove_from_favorites?: string;
    studio_sql_add_to_favorites?: string;
    studio_sql_save?: string;
    studio_sql_run?: string;
    /** Stops the SQL console's run in flight. */
    studio_sql_cancel_run?: string;
    /** Shown in place of a result when the run was cancelled. */
    studio_sql_run_cancelled?: string;
    studio_sql_database?: string;
    studio_sql_role?: string;
    studio_sql_admin?: string;
    studio_sql_select_db?: string;
    studio_sql_query_results?: string;
    studio_sql_save_snippet?: string;
    studio_sql_snippet_name?: string;
    studio_sql_snippet_name_placeholder?: string;
    studio_sql_snippet_saved_local?: string;
    studio_sql_cancel?: string;
    studio_sql_dangerous_operation?: string;
    studio_sql_dangerous_operation_body?: string;
    studio_sql_snippet_saved?: string;
    studio_sql_markdown_copied?: string;
    studio_sql_markdown_copy_failed?: string;
    studio_sql_row_updated?: string;
    studio_sql_cannot_edit_missing_query?: string;
    studio_sql_edit_unreadable_query?: string;
    studio_sql_edit_not_a_select?: string;
    studio_sql_edit_duplicate_column?: string;
    studio_sql_edit_computed_column?: string;
    studio_sql_edit_not_a_table?: string;
    studio_sql_edit_inherited_table?: string;
    studio_sql_edit_no_primary_key?: string;
    studio_sql_edit_key_missing?: string;
    studio_sql_edit_table_read_twice?: string;
    studio_sql_missing_pk?: string;
    studio_sql_cannot_edit_other_connection?: string;
    studio_sql_update_failed?: string;
    studio_sql_update_no_row?: string;
    studio_sql_ran_as_other_role?: string;
    studio_sql_result_truncated?: string;
    studio_sql_download_full_csv?: string;
    studio_sql_downloading_full_csv?: string;
    studio_sql_download_full_failed?: string;
    studio_sql_role_switching_disabled?: string;
    studio_sql_execution_not_supported?: string;
    studio_sql_error_executing?: string;
    studio_sql_error_explaining?: string;
    studio_sql_explain_single_statement?: string;
    studio_sql_save_first_to_favorite?: string;
    studio_sql_collections_label?: string;
    studio_sql_admin_collections_tooltip?: string;
    studio_sql_edit_entity?: string;
    studio_sql_sql_not_supported?: string;
    studio_sql_fetch_error?: string;
    studio_sql_unexpected_format?: string;
    studio_sql_no_tables?: string;
    studio_sql_schema_fetch_error?: string;

    // ─── Studio: SQL Editor Sidebar ──────────────────────────────
    studio_sql_sidebar_snippets?: string;
    studio_sql_sidebar_history?: string;
    studio_sql_sidebar_schema?: string;
    studio_sql_sidebar_no_snippets?: string;
    studio_sql_sidebar_save_snippet_hint?: string;
    studio_sql_sidebar_no_history?: string;
    studio_sql_sidebar_history_hint?: string;
    studio_sql_sidebar_delete_snippet?: string;
    /** Accessible name for the ✕ on a query tab. */
    studio_sql_close_tab?: string;
    /** Accessible name for the + beside the query tabs. */
    studio_sql_new_tab?: string;
    studio_sql_snippet_failed?: string;
    studio_sql_snippet_share_team?: string;
    studio_sql_snippet_saved_project?: string;
    studio_sql_snippet_team?: string;
    studio_sql_sidebar_favorites?: string;
    studio_sql_sidebar_other_snippets?: string;
    studio_sql_sidebar_search_history?: string;
    studio_sql_sidebar_no_history_match?: string;
    studio_sql_params_title?: string;
    studio_sql_params_value_for?: string;
    studio_sql_params_mode_for?: string;
    studio_sql_params_text_placeholder?: string;
    studio_sql_params_raw_placeholder?: string;
    studio_sql_params_mode_text?: string;
    studio_sql_params_mode_raw?: string;
    studio_sql_params_missing?: string;
    studio_sql_explain_options?: string;
    studio_sql_explain_plan_only?: string;
    studio_sql_explain_plan_only_hint?: string;
    studio_sql_explain_analyze?: string;
    studio_sql_explain_analyze_hint?: string;
    studio_sql_explain_analyze_note?: string;
    studio_sql_explain_analyze_unsupported?: string;
    studio_sql_visual_execution_plan_analyzed?: string;
    studio_sql_explain_planning_time?: string;
    studio_sql_explain_execution_time?: string;
    studio_sql_explain_slowest_hint?: string;
    studio_sql_explain_on_relation?: string;
    studio_sql_explain_slowest_rank?: string;
    studio_sql_explain_own_time?: string;
    studio_sql_explain_cost?: string;
    studio_sql_explain_rows?: string;
    studio_sql_explain_width?: string;
    studio_sql_explain_actual_time?: string;
    studio_sql_explain_loops?: string;
    studio_sql_explain_rows_removed?: string;
    studio_sql_explain_misestimate?: string;
    studio_sql_explain_buffers_hit?: string;
    studio_sql_explain_buffers_read?: string;
    studio_sql_explain_buffers_dirtied?: string;
    studio_sql_explain_buffers_written?: string;
    studio_sql_explain_buffers_temp?: string;
    studio_sql_explain_filter?: string;
    studio_sql_explain_index_cond?: string;
    studio_sql_explain_hash_cond?: string;
    studio_sql_statement?: string;
    studio_sql_statement_rows?: string;
    studio_sql_statement_rows_one?: string;
    studio_sql_statement_results?: string;
    studio_sql_result_view?: string;
    studio_sql_result_view_grid?: string;
    studio_sql_result_view_chart?: string;
    studio_sql_chart_kind?: string;
    studio_sql_chart_bar?: string;
    studio_sql_chart_line?: string;
    studio_sql_chart_x?: string;
    studio_sql_chart_y?: string;
    studio_sql_chart_first_rows?: string;
    studio_sql_chart_no_numbers?: string;
    studio_sql_chart_label?: string;

    // ─── Studio: Schema Browser ──────────────────────────────────
    studio_schema_tables?: string;
    studio_schema_loading?: string;
    studio_schema_no_tables?: string;
    studio_schema_retry?: string;
    studio_schema_primary_key?: string;
    studio_schema_select_all?: string;
    studio_schema_insert_into?: string;
    studio_schema_update?: string;
    studio_schema_delete_from?: string;
    studio_schema_columns?: string;
    studio_schema_template_select_top?: string;
    studio_schema_template_select_all?: string;
    studio_schema_template_insert?: string;
    studio_auth_label?: string;
    studio_auth_jwt?: string;
    studio_auth_none?: string;
    studio_auth_run_as?: string;
    studio_schema_template_update?: string;

    // ─── Studio: RLS Editor ──────────────────────────────────────
    studio_rls_title?: string;
    studio_rls_description?: string;
    studio_rls_enabled?: string;
    studio_rls_disabled?: string;
    studio_rls_no_rls?: string;
    studio_rls_enable_rls?: string;
    studio_rls_disable_rls?: string;
    studio_rls_create_policy?: string;
    studio_rls_policies?: string;
    studio_rls_no_policies?: string;
    studio_rls_no_policies_desc?: string;
    studio_rls_add_first_policy?: string;
    studio_rls_force_rls?: string;
    studio_rls_force_rls_desc?: string;
    studio_rls_enable_force_rls?: string;
    studio_rls_disable_force_rls?: string;
    studio_rls_edit?: string;
    studio_rls_edit_generated?: string;
    studio_rls_edit_not_declared?: string;
    studio_rls_edit_several_operations?: string;
    studio_rls_edit_redacted?: string;
    /** Title of the confirmation before a table's inherited rules are replaced by its own */
    schema_rules_detach_title?: string;
    /** Body of that confirmation; {{table}} is the table slug */
    schema_rules_detach_body?: string;
    studio_rls_delete?: string;
    studio_rls_confirm_delete_title?: string;
    studio_rls_confirm_delete_body?: string;
    studio_rls_confirm_enable_title?: string;
    studio_rls_confirm_enable_body?: string;
    studio_rls_confirm_disable_title?: string;
    studio_rls_confirm_disable_body?: string;
    studio_rls_select_table?: string;
    studio_rls_no_tables?: string;
    studio_rls_error?: string;
    studio_rls_retry?: string;
    studio_rls_loading?: string;

    // ─── Studio: Policy Editor ───────────────────────────────────
    studio_policy_edit?: string;
    studio_policy_create?: string;
    studio_policy_defining_rules?: string;
    studio_policy_cancel?: string;
    studio_policy_save?: string;
    studio_policy_template?: string;
    studio_policy_select_template?: string;
    studio_policy_name?: string;
    studio_policy_name_placeholder?: string;
    studio_policy_behavior?: string;
    studio_policy_permissive?: string;
    studio_policy_permissive_desc?: string;
    studio_policy_restrictive?: string;
    studio_policy_restrictive_desc?: string;
    studio_policy_command?: string;
    studio_policy_target_roles?: string;
    studio_policy_roles_placeholder?: string;
    studio_policy_using_expr?: string;
    studio_policy_using_expr_desc?: string;
    studio_policy_check_expr?: string;
    studio_policy_check_expr_desc?: string;
    studio_policy_help_title?: string;
    studio_policy_help_intro?: string;
    studio_policy_help_step1_title: string;
    studio_policy_help_step1_desc: string;
    studio_policy_help_step2_title: string;
    studio_policy_help_step2_desc: string;
    studio_policy_help_role_public?: string;
    studio_policy_help_role_cora_user?: string;
    /**
     * @deprecated Renamed to `studio_policy_help_role_cora_user` (the role is `cora_user`). An override
     * under this key is still applied there, with a warning.
     */
    studio_policy_help_role_rebase_user?: string;
    studio_policy_help_roles_not_users?: string;
    studio_policy_help_step3_title: string;
    studio_policy_help_step3_desc: string;
    studio_policy_help_step3_example: string;
    studio_policy_help_step4_title: string;
    studio_policy_help_step4_desc: string;
    studio_policy_help_step4_example: string;
    studio_policy_help_example?: string;
    studio_policy_help_auth_vars_title?: string;
    studio_policy_help_auth_vars_desc?: string;
    studio_policy_help_auth_uid?: string;
    studio_policy_help_auth_jwt?: string;
    studio_policy_help_auth_roles?: string;
    studio_policy_help_docs_cta?: string;
    studio_policy_help_read_docs?: string;
    studio_policy_help_got_it?: string;

    // ─── Studio: UI Actions ──────────────────────────────────────
    studio_add_kanban_column_name_placeholder?: string;
    studio_collection_view_sql?: string;
    studio_collection_view_admin?: string;
    studio_editor_collection_tooltip?: string;
    studio_editor_collection_start_tooltip?: string;
    studio_editor_collection_start_no_permission?: string;
    studio_editor_collection_start_copied?: string;
    studio_editor_entity_tooltip?: string;
    studio_home_edit_collection?: string;
    studio_home_delete_collection?: string;
    studio_home_confirm_delete_body?: string;
    studio_kanban_setup?: string;
    studio_missing_reference?: string;
    studio_new_collection_card?: string;
    studio_property_add_column_no_permission?: string;
    studio_collection_view_edit?: string;
    studio_tool_schema_description?: string;
    studio_js_tables_tab?: string;
    studio_js_browse_tables?: string;
    studio_js_reference_tooltip?: string;
    studio_js_reference_title?: string;
    studio_js_insert_find_snippet?: string;
    studio_js_no_snippets?: string;
    studio_js_no_history?: string;
    studio_js_ref_find_all?: string;
    studio_js_ref_find_all_description?: string;
    studio_js_ref_find_by_id?: string;
    studio_js_ref_find_by_id_description?: string;
    studio_js_ref_create?: string;
    studio_js_ref_create_description?: string;
    studio_js_ref_update?: string;
    studio_js_ref_update_description?: string;
    studio_js_ref_delete?: string;
    studio_js_ref_delete_description?: string;
    studio_js_ref_fluent_query?: string;
    studio_js_ref_fluent_query_description?: string;
    studio_js_ref_who_am_i?: string;
    studio_js_ref_who_am_i_description?: string;
    studio_js_ref_current_session?: string;
    studio_js_ref_current_session_description?: string;
    studio_js_ref_list_users?: string;
    studio_js_ref_list_users_description?: string;
    studio_js_ref_custom_endpoint?: string;
    studio_js_ref_custom_endpoint_description?: string;

    // ─── Schema change dialog ────────────────────────────────
    schema_change_title_review?: string;
    schema_change_title_applied?: string;
    schema_change_title_committed?: string;
    schema_change_verdict_safe_title?: string;
    schema_change_verdict_safe_body?: string;
    schema_change_verdict_diverges_title?: string;
    schema_change_verdict_diverges_body?: string;
    schema_change_verdict_migration_title?: string;
    schema_change_verdict_migration_body?: string;
    schema_change_commit_only_title?: string;
    schema_change_commit_only_body?: string;
    schema_change_commit_only_body_no_changes?: string;
    schema_change_chip_safe?: string;
    schema_change_chip_diverges?: string;
    schema_change_chip_migration?: string;
    schema_change_follow_up_one?: string;
    schema_change_follow_up?: string;
    schema_change_withheld_one?: string;
    schema_change_withheld_many?: string;
    schema_change_db_not_changed?: string;
    schema_change_db_maybe_changed?: string;
    schema_change_statements_partial?: string;
    schema_change_commit_holds?: string;
    schema_change_committed?: string;
    schema_change_committed_on?: string;
    schema_change_plan_failed?: string;
    schema_change_planning?: string;
    schema_change_source_only_changes?: string;
    schema_change_source_only_title?: string;
    schema_change_preview_only?: string;
    schema_change_statements?: string;
    schema_change_files?: string;
    schema_change_message?: string;
    schema_change_edit_source_only?: string;
    schema_change_committing?: string;
    schema_change_applying?: string;
    schema_change_commit?: string;
    schema_change_commit_and_apply?: string;

    // ─── API explorer ────────────────────────────────────────
    studio_api_explorer_spec_refused_title?: string;
    studio_api_explorer_spec_failed_title?: string;
    studio_api_explorer_spec_refused_body?: string;
    studio_api_explorer_spec_failed_body?: string;

    // ─── Property field labels ──────────────────────────────────
    mode?: string;
    timezone?: string;

    // ─── Column type and primary key selects ─────────────────

    // ─── Storage property ───────────────────────────────────────
    storage_file_upload_config?: string;
    storage_image_resize_config?: string;
    storage_all_file_types?: string;
    storage_allowed_file_types?: string;

    // ─── DateTime property ──────────────────────────────────────

    // ─── Date property selects ───────────────────────────────

    // ─── Markdown property ──────────────────────────────────────
    markdown_paste_behavior?: string;
    markdown_strip_html?: string;
    markdown_convert_pasted?: string;

    // ─── Entity identity bar and inspector ──────────────────────
    /** Save state shown in the entity header once a record has no pending edits */
    entity_saved?: string;
    /** Overflow menu button in the entity header */
    more_actions?: string;
    /** Overflow menu entry opening the revision history */
    record_history?: string;
    /** Overflow menu entry opening the raw values panel */
    inspect_record?: string;
    /** Title of the panel holding the raw values and the revision history */
    inspect?: string;
    /** Close button of that panel */
    close_inspector?: string;
    /** Overflow menu entry opening this record on the live site */
    open_in_live_site?: string;

    // ─── Revision history ───────────────────────────────────────
    /** Tooltip on the revert button of a revision */
    history_revert?: string;
    /** Confirmation title before reverting */
    history_revert_title?: string;
    /** Snackbar after a successful revert */
    history_reverted?: string;
    /** Snackbar when the revert fails */
    history_revert_error?: string;
    /** Refused because the form has unsaved edits */
    history_revert_dirty?: string;
    /** Empty state of the history panel */
    history_empty?: string;
    /** Explains what fills the history panel */
    history_empty_description?: string;
    /** History is meaningless for a record that does not exist yet */
    history_new_entity?: string;
    /** End of the paginated revision list */
    history_no_more?: string;

    // ─── Studio: tools, groups and empty states ─────────────────
    /** Heading for the admin's default navigation group. */
    studio_group_views?: string;
    /** Heading for the admin's `Admin` navigation group. */
    studio_group_admin?: string;
    /** Heading for the admin's `Settings` navigation group. */
    studio_group_settings?: string;
    studio_group_database?: string;
    studio_group_compute?: string;
    studio_group_storage?: string;
    studio_group_api?: string;
    studio_group_access_control?: string;
    studio_tool_sql?: string;
    studio_tool_sql_description?: string;
    studio_tool_js?: string;
    studio_tool_js_description?: string;
    studio_tool_rls?: string;
    studio_tool_rls_description?: string;
    studio_tool_storage?: string;
    studio_tool_storage_description?: string;
    studio_tool_cron?: string;
    studio_tool_cron_description?: string;
    studio_tool_schema_visualizer?: string;
    studio_tool_schema_visualizer_description?: string;
    studio_tool_branches?: string;
    studio_tool_branches_description?: string;
    studio_tool_backups?: string;
    studio_tool_backups_description?: string;
    studio_tool_database?: string;
    studio_tool_database_description?: string;
    studio_database_subtitle_named?: string;
    studio_database_sections_aria?: string;
    studio_database_source?: string;
    studio_database_source_default?: string;
    studio_database_section_advisors?: string;
    studio_database_section_queries?: string;
    studio_database_section_activity?: string;
    studio_database_section_functions?: string;
    studio_database_section_triggers?: string;
    studio_database_section_types?: string;
    studio_database_section_extensions?: string;
    studio_database_overview_version?: string;
    studio_database_overview_size?: string;
    studio_database_overview_connections?: string;
    studio_database_overview_refresh_aria?: string;
    studio_database_connections_of?: string;
    studio_database_engine_postgres?: string;
    studio_database_engine_pglite?: string;
    studio_database_refresh_aria?: string;
    studio_database_load_failed?: string;
    studio_database_denied_title?: string;
    studio_database_denied_hint?: string;
    studio_database_action_failed?: string;
    studio_database_search?: string;
    studio_database_open_in_sql?: string;
    studio_database_edit_in_sql?: string;
    studio_database_open_table?: string;
    studio_database_docs?: string;
    studio_database_show_details?: string;
    studio_database_hide_details?: string;
    studio_database_protected?: string;
    studio_database_drop?: string;
    studio_database_dropped?: string;
    studio_database_cascade?: string;
    studio_database_disabled?: string;
    studio_database_confirm_sql_label?: string;
    studio_database_preview_sql?: string;
    studio_database_advisors_description?: string;
    studio_database_advisors_all?: string;
    studio_database_advisors_security?: string;
    studio_database_advisors_performance?: string;
    studio_database_advisors_empty?: string;
    studio_database_advisors_security_failed?: string;
    studio_database_advisors_performance_failed?: string;
    studio_database_advisors_degraded?: string;
    studio_database_category_security?: string;
    studio_database_category_performance?: string;
    studio_database_severity_critical?: string;
    studio_database_severity_high?: string;
    studio_database_severity_medium?: string;
    studio_database_severity_low?: string;
    studio_database_severity_info?: string;
    studio_database_queries_description?: string;
    studio_database_queries_sort?: string;
    studio_database_queries_sort_total?: string;
    studio_database_queries_sort_mean?: string;
    studio_database_queries_sort_calls?: string;
    studio_database_queries_query?: string;
    studio_database_queries_calls?: string;
    studio_database_queries_total?: string;
    studio_database_queries_mean?: string;
    studio_database_queries_max?: string;
    studio_database_queries_rows?: string;
    studio_database_queries_empty?: string;
    studio_database_queries_unavailable?: string;
    studio_database_queries_not_installed?: string;
    studio_database_queries_not_available?: string;
    studio_database_queries_not_preloaded?: string;
    studio_database_queries_install?: string;
    studio_database_queries_reset?: string;
    studio_database_queries_reset_title?: string;
    studio_database_queries_reset_body?: string;
    studio_database_queries_reset_done?: string;
    studio_database_activity_description?: string;
    studio_database_activity_paused?: string;
    studio_database_activity_pause?: string;
    studio_database_activity_resume?: string;
    studio_database_activity_empty?: string;
    studio_database_activity_pid?: string;
    studio_database_activity_state?: string;
    studio_database_activity_duration?: string;
    studio_database_activity_wait?: string;
    studio_database_activity_unknown_state?: string;
    studio_database_activity_blocked_by?: string;
    studio_database_activity_cancel?: string;
    studio_database_activity_cancel_aria?: string;
    studio_database_activity_cancelled?: string;
    studio_database_activity_not_signalled?: string;
    studio_database_activity_terminate?: string;
    studio_database_activity_terminate_aria?: string;
    studio_database_activity_terminate_title?: string;
    studio_database_activity_terminate_body?: string;
    studio_database_activity_terminated?: string;
    studio_database_functions_description?: string;
    studio_database_functions_empty?: string;
    studio_database_functions_procedure?: string;
    studio_database_functions_security_definer?: string;
    studio_database_functions_drop_title?: string;
    studio_database_functions_drop_body?: string;
    studio_database_functions_drop_aria?: string;
    studio_database_triggers_description?: string;
    studio_database_triggers_empty?: string;
    studio_database_triggers_table?: string;
    studio_database_triggers_when?: string;
    studio_database_triggers_function?: string;
    studio_database_triggers_for_each_row?: string;
    studio_database_triggers_for_each_statement?: string;
    studio_database_types_description?: string;
    studio_database_types_empty?: string;
    studio_database_types_kind_enum?: string;
    studio_database_types_kind_composite?: string;
    studio_database_types_kind_domain?: string;
    studio_database_types_add_value?: string;
    studio_database_types_add_value_title?: string;
    studio_database_types_value?: string;
    studio_database_types_position?: string;
    studio_database_types_position_end?: string;
    studio_database_types_position_after?: string;
    studio_database_types_add_value_note?: string;
    studio_database_types_value_added?: string;
    studio_database_extensions_description?: string;
    studio_database_extensions_empty?: string;
    studio_database_extensions_install?: string;
    studio_database_extensions_installing?: string;
    studio_database_extensions_installed?: string;
    studio_database_extensions_installed_in?: string;
    studio_database_extensions_installed_message?: string;
    studio_database_extensions_drop_title?: string;
    studio_database_extensions_drop_body?: string;
    studio_database_extensions_drop_body_cascade?: string;
    studio_database_extensions_drop_aria?: string;
    studio_tool_api?: string;
    studio_tool_api_description?: string;
    studio_tool_logs?: string;
    studio_tool_logs_description?: string;
    studio_tool_api_keys?: string;
    studio_tool_api_keys_description?: string;
    studio_tool_tables?: string;
    studio_tool_tables_description?: string;
    studio_tool_webhooks?: string;
    studio_tool_webhooks_description?: string;
    studio_tool_users?: string;
    studio_tool_users_description?: string;
    studio_tool_not_offered_title?: string;
    studio_tool_not_offered_hint?: string;
    studio_enabled?: string;
    studio_save_changes?: string;
    studio_columns?: string;
    studio_events?: string;
    studio_roles_comma_separated?: string;
    studio_new_policy?: string;
    studio_tables_preset_authenticated?: string;
    studio_tables_preset_public_read?: string;
    studio_tables_preset_owner?: string;
    studio_tables_preset_admin_only?: string;
    studio_tables_load_failed?: string;
    studio_tables_denied_title?: string;
    studio_tables_denied_hint?: string;
    studio_tables_rows_load_failed?: string;
    studio_tables_not_served_rls_off?: string;
    studio_tables_not_served_not_exposed?: string;
    studio_tables_not_served_not_picked_up?: string;
    studio_tables_done_served?: string;
    studio_tables_done_not_served?: string;
    studio_tables_schema_reloaded?: string;
    studio_tables_schema_reloaded_one?: string;
    studio_tables_schema_reload_failed?: string;
    studio_tables_sql_preview_failed?: string;
    studio_tables_table_created?: string;
    studio_tables_create_failed?: string;
    studio_tables_column_added?: string;
    studio_tables_column_add_failed?: string;
    studio_tables_column_dropped?: string;
    studio_tables_column_drop_failed?: string;
    studio_tables_index_created?: string;
    studio_tables_index_create_failed?: string;
    studio_tables_index_dropped?: string;
    studio_tables_index_drop_failed?: string;
    studio_tables_rls_enabled_on?: string;
    studio_tables_rls_disabled_on?: string;
    studio_tables_rls_update_failed?: string;
    studio_tables_protected_and_exposed?: string;
    studio_tables_expose_failed?: string;
    studio_tables_meta_saved?: string;
    studio_tables_meta_save_failed?: string;
    studio_tables_table_dropped?: string;
    studio_tables_drop_failed?: string;
    studio_tables_row_updated?: string;
    studio_tables_row_inserted?: string;
    studio_tables_row_save_failed?: string;
    studio_tables_row_deleted?: string;
    studio_tables_row_delete_failed?: string;
    studio_tables_pk_not_editable?: string;
    studio_tables_row_no_pk?: string;
    studio_tables_edit_row?: string;
    studio_tables_reload_schema?: string;
    studio_tables_filter_placeholder?: string;
    studio_tables_empty?: string;
    studio_tables_no_match?: string;
    studio_tables_create_first?: string;
    studio_tables_served_tooltip?: string;
    studio_tables_not_exposed_tooltip?: string;
    studio_tables_intro_title?: string;
    studio_tables_intro_body?: string;
    studio_tables_new_table?: string;
    studio_tables_not_exposed?: string;
    studio_tables_rls_off?: string;
    studio_tables_enable_and_expose?: string;
    studio_tables_refresh_rows?: string;
    studio_tables_add_row?: string;
    studio_tables_add_index?: string;
    studio_tables_add_column?: string;
    studio_tables_tab_data?: string;
    studio_tables_tab_columns?: string;
    studio_tables_no_rows?: string;
    studio_tables_insert_first_row?: string;
    studio_tables_not_served?: string;
    studio_tables_constraints?: string;
    studio_tables_default?: string;
    studio_tables_drop_column?: string;
    studio_tables_indexes_heading?: string;
    studio_tables_definition?: string;
    studio_tables_drop_index?: string;
    studio_tables_meta_heading?: string;
    studio_tables_slug_label?: string;
    studio_tables_description_placeholder?: string;
    studio_tables_expose_label?: string;
    studio_tables_enable_rls_label?: string;
    studio_tables_read_only_label?: string;
    studio_tables_soft_delete_label?: string;
    studio_tables_history_label?: string;
    studio_tables_save_settings?: string;
    studio_tables_danger_zone?: string;
    studio_tables_drop_description?: string;
    studio_tables_drop_table?: string;
    studio_tables_create_table?: string;
    studio_tables_name_label?: string;
    studio_tables_initial_rls?: string;
    studio_tables_default_optional_placeholder?: string;
    studio_tables_remove_draft_column?: string;
    studio_tables_preview_sql?: string;
    studio_tables_creating?: string;
    studio_tables_add_column_to?: string;
    studio_tables_column_name?: string;
    studio_tables_sql_type?: string;
    studio_tables_default_expr?: string;
    studio_tables_nullable?: string;
    studio_tables_adding?: string;
    studio_tables_create_index_on?: string;
    studio_tables_index_columns?: string;
    studio_tables_unique_index?: string;
    studio_tables_edit_row_title?: string;
    studio_tables_insert_row_into?: string;
    studio_tables_field_required?: string;
    studio_tables_default_placeholder?: string;
    studio_tables_insert_row?: string;
    studio_tables_drop_warning?: string;
    studio_tables_drop_confirm_label?: string;
    studio_tables_dropping?: string;
    studio_tables_add_constraint?: string;
    studio_tables_add_filter?: string;
    studio_tables_analyze?: string;
    studio_tables_analyze_done?: string;
    studio_tables_apply_filter?: string;
    studio_tables_check_expression?: string;
    studio_tables_clear_filters?: string;
    studio_tables_column_updated?: string;
    studio_tables_columns_heading?: string;
    studio_tables_constraint_added?: string;
    studio_tables_constraint_check?: string;
    studio_tables_constraint_dropped?: string;
    studio_tables_constraint_exclusion?: string;
    studio_tables_constraint_foreign_key?: string;
    studio_tables_constraint_name_optional?: string;
    studio_tables_constraint_other?: string;
    studio_tables_constraint_primary_key?: string;
    studio_tables_constraint_unique?: string;
    studio_tables_constraints_heading?: string;
    studio_tables_ddl_body?: string;
    studio_tables_ddl_open_in_sql?: string;
    studio_tables_ddl_preview_intro?: string;
    studio_tables_ddl_run?: string;
    studio_tables_ddl_running?: string;
    studio_tables_ddl_title?: string;
    studio_tables_delete_rows_body?: string;
    studio_tables_delete_rows_title?: string;
    studio_tables_delete_selected?: string;
    studio_tables_details_failed?: string;
    studio_tables_diagram_depth?: string;
    studio_tables_diagram_empty?: string;
    studio_tables_diagram_empty_body?: string;
    studio_tables_diagram_legend_fk?: string;
    studio_tables_diagram_legend_mn?: string;
    studio_tables_diagram_not_served?: string;
    studio_tables_diagram_not_served_tooltip?: string;
    studio_tables_diagram_neighbourhood?: string;
    studio_tables_diagram_relayout?: string;
    studio_tables_diagram_source_catalog?: string;
    studio_tables_disable_trigger?: string;
    studio_tables_drop_constraint?: string;
    studio_tables_drop_trigger?: string;
    studio_tables_edit_column?: string;
    studio_tables_enable_trigger?: string;
    studio_tables_export_csv?: string;
    studio_tables_export_failed?: string;
    studio_tables_filter_operator?: string;
    studio_tables_filter_value?: string;
    studio_tables_filter_values?: string;
    studio_tables_identity_placeholder?: string;
    studio_tables_import_choose?: string;
    studio_tables_import_csv?: string;
    studio_tables_import_failed_at?: string;
    studio_tables_import_help?: string;
    studio_tables_import_ignored?: string;
    studio_tables_import_into?: string;
    studio_tables_import_progress?: string;
    studio_tables_import_rows?: string;
    studio_tables_import_summary?: string;
    studio_tables_imported_rows?: string;
    studio_tables_importing?: string;
    studio_tables_index_invalid?: string;
    studio_tables_index_method?: string;
    studio_tables_index_name_optional?: string;
    studio_tables_index_scans?: string;
    studio_tables_index_size?: string;
    studio_tables_kind_matview?: string;
    studio_tables_kind_view?: string;
    studio_tables_maintenance_heading?: string;
    studio_tables_matview_refresh?: string;
    studio_tables_matview_refresh_hint?: string;
    studio_tables_matview_refreshed?: string;
    studio_tables_mode_diagram?: string;
    studio_tables_mode_tables?: string;
    studio_tables_new_trigger?: string;
    studio_tables_next_page?: string;
    studio_tables_no_constraints?: string;
    studio_tables_no_matching_rows?: string;
    studio_tables_no_triggers?: string;
    studio_tables_on_delete?: string;
    studio_tables_page_size?: string;
    studio_tables_policies_no_access_control?: string;
    studio_tables_policies_none_body?: string;
    studio_tables_policies_none_title?: string;
    studio_tables_policy_action?: string;
    studio_tables_policy_applied?: string;
    studio_tables_policy_db_only?: string;
    studio_tables_policy_db_only_tooltip?: string;
    studio_tables_policy_dropped?: string;
    studio_tables_policy_import?: string;
    studio_tables_policy_imported?: string;
    studio_tables_policy_roles?: string;
    studio_tables_policy_saved?: string;
    studio_tables_previous_page?: string;
    studio_tables_privileges_default?: string;
    studio_tables_privileges_grantable_note?: string;
    studio_tables_privileges_granted?: string;
    studio_tables_privileges_heading?: string;
    studio_tables_privileges_owner?: string;
    studio_tables_privileges_role?: string;
    studio_tables_read_only_no_pk?: string;
    studio_tables_references_column?: string;
    studio_tables_references_columns?: string;
    studio_tables_references_table?: string;
    studio_tables_relations_diagram?: string;
    studio_tables_relations_from?: string;
    studio_tables_relations_incoming?: string;
    studio_tables_relations_incoming_none?: string;
    studio_tables_relations_open_diagram?: string;
    studio_tables_relations_outgoing?: string;
    studio_tables_relations_outgoing_none?: string;
    studio_tables_relations_references?: string;
    studio_tables_remove_filter?: string;
    studio_tables_rename?: string;
    studio_tables_rename_heading?: string;
    studio_tables_renamed?: string;
    studio_tables_review_sql?: string;
    studio_tables_rls_chip_tooltip?: string;
    studio_tables_row_estimate?: string;
    studio_tables_rows_deleted?: string;
    studio_tables_rows_range?: string;
    studio_tables_stats_dead_ratio?: string;
    studio_tables_stats_dead_rows?: string;
    studio_tables_stats_estimate?: string;
    studio_tables_stats_index_scans?: string;
    studio_tables_stats_index_size?: string;
    studio_tables_stats_last_analyze?: string;
    studio_tables_stats_last_vacuum?: string;
    studio_tables_stats_never?: string;
    studio_tables_stats_rows?: string;
    studio_tables_stats_rows_fetched?: string;
    studio_tables_stats_rows_read?: string;
    studio_tables_stats_seq_scans?: string;
    studio_tables_stats_table_size?: string;
    studio_tables_stats_toast?: string;
    studio_tables_stats_total_size?: string;
    studio_tables_stats_unavailable?: string;
    studio_tables_stats_writes?: string;
    studio_tables_stats_writes_hint?: string;
    studio_tables_tab_data_plain?: string;
    studio_tables_tab_policies?: string;
    studio_tables_tab_relations?: string;
    studio_tables_tab_stats?: string;
    studio_tables_tab_structure?: string;
    studio_tables_trigger_disabled_done?: string;
    studio_tables_trigger_dropped?: string;
    studio_tables_trigger_enabled?: string;
    studio_tables_trigger_enabled_done?: string;
    studio_tables_triggers_heading?: string;
    studio_tables_type_using?: string;
    studio_tables_vacuum?: string;
    studio_tables_vacuum_done?: string;
    studio_tables_view_as?: string;
    studio_tables_view_as_hint?: string;
    studio_tables_view_as_owner?: string;
    studio_tables_view_as_user?: string;
    studio_tables_view_mode?: string;
    studio_tables_view_sql?: string;
    studio_tables_view_value?: string;
    studio_users_load_failed?: string;
    studio_users_roles_load_failed?: string;
    studio_users_user_updated?: string;
    studio_users_user_created?: string;
    studio_users_user_save_failed?: string;
    studio_users_user_deleted?: string;
    studio_users_user_delete_failed?: string;
    studio_users_role_updated?: string;
    studio_users_role_created?: string;
    studio_users_role_save_failed?: string;
    studio_users_role_deleted?: string;
    studio_users_role_delete_failed?: string;
    studio_users_new_role?: string;
    studio_users_tab_users?: string;
    studio_users_tab_roles?: string;
    studio_users_search_placeholder?: string;
    studio_users_empty?: string;
    studio_users_no_roles?: string;
    disabled?: string;
    studio_users_status_active?: string;
    studio_users_edit_user_aria?: string;
    studio_users_delete_user_aria?: string;
    studio_users_roles_empty?: string;
    studio_users_default_role_chip?: string;
    studio_users_no_scopes?: string;
    /** The users table's roles picker, when the caller cannot read the project's roles. */
    roles_field_unavailable?: string;
    studio_tool_roles?: string;
    studio_tool_roles_description?: string;
    studio_roles_header_description?: string;
    studio_roles_source_code?: string;
    studio_roles_source_builtin?: string;
    /** The zero-code panel's home: generated from the database, and how to move to code. */
    zero_code_panel_title?: string;
    zero_code_panel_body?: string;
    zero_code_panel_link?: string;
    studio_users_edit_role_aria?: string;
    studio_users_delete_role_aria?: string;
    studio_users_edit_user_title?: string;
    studio_users_new_password_label?: string;
    studio_users_disable_account?: string;
    studio_users_edit_role_title?: string;
    studio_users_role_description_placeholder?: string;
    studio_users_builtin_scopes?: string;
    studio_users_custom_scope_label?: string;
    studio_users_default_role_label?: string;
    studio_users_assignable_label?: string;
    studio_users_save_role?: string;
    studio_webhooks_load_failed?: string;
    studio_webhooks_denied_title?: string;
    studio_webhooks_denied_hint?: string;
    studio_webhooks_headers_not_object?: string;
    studio_webhooks_headers_invalid_json?: string;
    studio_webhooks_updated?: string;
    studio_webhooks_created?: string;
    studio_webhooks_save_failed?: string;
    studio_webhooks_toggle_failed?: string;
    studio_webhooks_test_succeeded?: string;
    studio_webhooks_test_failed_detail?: string;
    studio_webhooks_network_error?: string;
    studio_webhooks_test_failed?: string;
    studio_webhooks_deleted?: string;
    studio_webhooks_delete_failed?: string;
    studio_webhooks_subtitle?: string;
    studio_webhooks_refresh_aria?: string;
    studio_webhooks_new?: string;
    studio_webhooks_empty?: string;
    studio_webhooks_create?: string;
    studio_webhooks_endpoint_url?: string;
    studio_webhooks_all_tables?: string;
    studio_webhooks_send_test?: string;
    studio_webhooks_test_aria?: string;
    studio_webhooks_edit_aria?: string;
    studio_webhooks_delete_aria?: string;
    studio_webhooks_edit_title?: string;
    studio_webhooks_new_title?: string;
    studio_webhooks_name_placeholder?: string;
    studio_webhooks_destination_url?: string;
    studio_webhooks_target_table?: string;
    studio_webhooks_secret_keep?: string;
    studio_webhooks_secret_optional?: string;
    studio_webhooks_headers_label?: string;
    studio_cron_tab_scheduler?: string;
    studio_cron_tab_db?: string;
    studio_cron_db_preset_minute?: string;
    studio_cron_db_preset_5_minutes?: string;
    studio_cron_db_preset_hour?: string;
    studio_cron_db_preset_midnight?: string;
    studio_cron_db_load_failed?: string;
    studio_cron_db_updated?: string;
    studio_cron_db_created?: string;
    studio_cron_db_save_failed?: string;
    studio_cron_db_toggle_failed?: string;
    studio_cron_db_deleted?: string;
    studio_cron_db_delete_failed?: string;
    studio_cron_db_title?: string;
    studio_cron_db_subtitle?: string;
    studio_cron_db_refresh_aria?: string;
    studio_cron_db_new?: string;
    studio_cron_db_empty?: string;
    studio_cron_db_create?: string;
    studio_cron_db_target?: string;
    studio_cron_db_edit_aria?: string;
    studio_cron_db_delete_aria?: string;
    studio_cron_db_edit_title?: string;
    studio_cron_db_job_name?: string;
    studio_cron_db_schedule_label?: string;
    studio_cron_db_job_type?: string;
    studio_cron_db_kind_sql?: string;
    studio_cron_db_kind_http?: string;
    studio_cron_db_http_url?: string;
    studio_cron_db_save?: string;
    studio_rls_tab_inspector?: string;
    studio_rls_tab_direct?: string;
    studio_rls_direct_tpl_public_read?: string;
    studio_rls_direct_tpl_authenticated?: string;
    studio_rls_direct_tpl_owner?: string;
    studio_rls_direct_tpl_admin?: string;
    studio_rls_direct_load_failed?: string;
    studio_rls_direct_update_failed?: string;
    studio_rls_direct_policy_created?: string;
    studio_rls_direct_policy_create_failed?: string;
    studio_rls_direct_policy_dropped?: string;
    studio_rls_direct_policy_drop_failed?: string;
    studio_rls_direct_tables_heading?: string;
    studio_rls_direct_refresh_aria?: string;
    studio_rls_direct_select_table?: string;
    studio_rls_direct_enabled_label?: string;
    studio_rls_direct_no_policies?: string;
    studio_rls_direct_add_first_policy?: string;
    studio_rls_direct_command?: string;
    studio_rls_direct_drop_policy_aria?: string;
    studio_rls_direct_new_policy_title?: string;
    studio_rls_direct_with_check_label?: string;
    studio_storage_tab_files?: string;
    studio_storage_tab_policies?: string;
    studio_storage_policies_rule_public?: string;
    studio_storage_policies_rule_authenticated?: string;
    studio_storage_policies_rule_owner?: string;
    studio_storage_policies_rule_roles?: string;
    studio_storage_policies_rule_claim?: string;
    studio_storage_policies_load_failed?: string;
    studio_storage_policies_updated?: string;
    studio_storage_policies_created?: string;
    studio_storage_policies_save_failed?: string;
    studio_storage_policies_toggle_failed?: string;
    studio_storage_policies_deleted?: string;
    studio_storage_policies_delete_failed?: string;
    studio_storage_policies_title?: string;
    studio_storage_policies_subtitle?: string;
    studio_storage_policies_refresh?: string;
    studio_storage_policies_refresh_aria?: string;
    studio_storage_policies_empty?: string;
    studio_storage_policies_create_first?: string;
    studio_storage_policies_priority?: string;
    studio_storage_policies_bucket?: string;
    studio_storage_policies_path_pattern?: string;
    studio_storage_policies_operations?: string;
    studio_storage_policies_rule?: string;
    studio_storage_policies_edit_aria?: string;
    studio_storage_policies_delete_aria?: string;
    studio_storage_policies_edit_title?: string;
    studio_storage_policies_new_title?: string;
    studio_storage_policies_default_name?: string;
    studio_storage_policies_name_placeholder?: string;
    studio_storage_policies_priority_label?: string;
    studio_storage_policies_path_placeholder?: string;
    studio_storage_policies_allowed_operations?: string;
    studio_storage_policies_access_rule?: string;
    studio_storage_policies_owner_param_label?: string;
    studio_storage_policies_claim_key?: string;
    studio_storage_policies_claim_value?: string;
    studio_app_auth_failed?: string;
    studio_app_setup_subtitle?: string;
    studio_app_register_subtitle?: string;
    studio_app_signin_subtitle?: string;
    studio_app_display_name_optional?: string;
    studio_app_please_wait?: string;
    studio_app_create_admin?: string;
    studio_app_create_account?: string;
    studio_app_have_account?: string;
    studio_app_need_account?: string;
    studio_app_light_mode?: string;
    studio_app_dark_mode?: string;
    studio_app_sign_out?: string;
    studio_home_overview?: string;
    studio_home_backend_runtime?: string;
    studio_home_online?: string;
    studio_home_postgres_schema?: string;
    studio_home_tables_unit?: string;
    studio_home_tables_unit_one?: string;
    studio_home_cols?: string;
    studio_home_rels?: string;
    studio_home_security_rls?: string;
    studio_home_enforced?: string;
    studio_home_protected?: string;
    studio_home_default_deny?: string;
    studio_home_workbench?: string;
    studio_home_groups?: string;
    studio_home_tools_unit?: string;
    studio_backups_denied_title?: string;
    studio_backups_denied_hint?: string;
    studio_backups_read_failed?: string;
    studio_backups_downloading?: string;
    studio_backups_roles_file?: string;
    studio_backups_roles_file_hint?: string;
    studio_backups_no_roles_file?: string;
    studio_backups_no_roles_file_hint?: string;
    studio_backups_empty?: string;
    studio_backups_empty_hint?: string;
    studio_backups_last_run_failed?: string;
    studio_backups_last_run_ok?: string;
    studio_backups_never_ran?: string;
    studio_backups_next_run?: string;
    studio_backups_schedule_paused?: string;
    studio_backups_schedule_off_in_code?: string;
    studio_backups_manual_run_ok?: string;
    studio_backups_manual_run_failed?: string;
    studio_backups_history_unreadable?: string;
    studio_backups_job_refused?: string;
    studio_backups_local_disk_of_this_process?: string;
    studio_backups_unavailable_title?: string;
    studio_backups_unavailable_body?: string;
    studio_cron_denied_title?: string;
    studio_cron_denied_hint?: string;
    studio_cron_read_failed?: string;
    studio_cron_logs_read_failed?: string;
    studio_cron_logs_denied_title?: string;
    studio_cron_run_succeeded?: string;
    studio_cron_last_error?: string;
    studio_cron_no_executions?: string;
    studio_cron_manual_run?: string;
    studio_cron_result?: string;
    studio_cron_job_enabled?: string;
    studio_cron_job_paused?: string;
    studio_cron_refresh?: string;
    studio_cron_select_job?: string;
    studio_cron_pause_job?: string;
    studio_cron_enable_job?: string;
    studio_cron_run_now?: string;
    studio_cron_schedule?: string;
    studio_cron_last_run?: string;
    studio_cron_next_run?: string;
    studio_cron_paused?: string;
    studio_cron_duration?: string;
    studio_cron_status?: string;
    studio_cron_total_runs?: string;
    studio_cron_failures?: string;
    studio_cron_execution_history?: string;
    studio_cron_refresh_logs?: string;
    studio_cron_run_failed?: string;
    studio_cron_job_refused?: string;
    studio_cron_files_failed?: string;
    studio_cron_files_failed_one?: string;
    studio_api_keys_denied_title?: string;
    studio_api_keys_denied_hint?: string;
    studio_api_keys_read_failed?: string;
    studio_api_keys_empty_title?: string;
    studio_api_keys_empty_hint?: string;
    studio_api_keys_revoke?: string;
    studio_api_keys_select_hint?: string;
    studio_api_keys_revoke_confirmation?: string;
    studio_api_keys_name_label?: string;
    studio_api_keys_access_label?: string;
    studio_api_keys_admin_granted?: string;
    studio_api_keys_admin_granted_hint?: string;
    studio_api_keys_done?: string;
    studio_api_keys_status_active?: string;
    studio_api_keys_status_expired?: string;
    studio_api_keys_status_revoked?: string;
    studio_api_keys_inactive_heading?: string;
    studio_api_keys_stat_status?: string;
    studio_api_keys_stat_last_used?: string;
    studio_api_keys_stat_expires?: string;
    studio_api_keys_never?: string;
    studio_api_keys_stat_rate_limit?: string;
    studio_api_keys_rate_limit_default?: string;
    studio_api_keys_stat_created_by?: string;
    studio_api_keys_copy_failed?: string;
    studio_api_keys_tab_service?: string;
    studio_api_keys_tab_personal?: string;
    studio_api_keys_refresh?: string;
    studio_api_keys_new?: string;
    studio_api_keys_personal_empty_title?: string;
    studio_api_keys_personal_empty_hint?: string;
    studio_api_keys_personal_read_failed?: string;
    studio_api_keys_personal_denied_title?: string;
    studio_api_keys_personal_denied_hint?: string;
    studio_api_keys_personal_off_title?: string;
    studio_api_keys_personal_off_body?: string;
    studio_api_keys_kind_service?: string;
    studio_api_keys_kind_personal?: string;
    studio_api_keys_stat_kind?: string;
    studio_api_keys_stat_owner?: string;
    studio_api_keys_rate_limit_value?: string;
    studio_api_keys_scopes?: string;
    studio_api_keys_no_scopes?: string;
    studio_api_keys_scopes_count?: string;
    studio_api_keys_plane_data?: string;
    studio_api_keys_plane_data_hint?: string;
    studio_api_keys_plane_admin?: string;
    studio_api_keys_plane_admin_hint?: string;
    studio_api_keys_plane_app?: string;
    studio_api_keys_plane_app_hint?: string;
    studio_api_keys_target_all_collection?: string;
    studio_api_keys_target_all_bucket?: string;
    studio_api_keys_target_all_function?: string;
    studio_api_keys_target_all_other?: string;
    studio_api_keys_target_some?: string;
    studio_api_keys_target_mode?: string;
    studio_api_keys_target_pick?: string;
    studio_api_keys_target_typed_placeholder?: string;
    studio_api_keys_target_missing?: string;
    studio_api_keys_bucket_default?: string;
    studio_api_keys_roles?: string;
    studio_api_keys_roles_rows_hint?: string;
    studio_api_keys_roles_service_only?: string;
    studio_api_keys_roles_service_plus?: string;
    studio_api_keys_admin_bypasses_rls?: string;
    studio_api_keys_admin_chip_tooltip?: string;
    studio_api_keys_personal_roles?: string;
    studio_api_keys_revoke_title?: string;
    studio_api_keys_revoke_body?: string;
    studio_api_keys_revoked?: string;
    studio_api_keys_created_title?: string;
    studio_api_keys_copy_now?: string;
    studio_api_keys_copy_now_hint?: string;
    studio_api_keys_copied?: string;
    studio_api_keys_create_title?: string;
    studio_api_keys_create_personal_title?: string;
    studio_api_keys_create_intro?: string;
    studio_api_keys_create_personal_intro?: string;
    studio_api_keys_field_name?: string;
    studio_api_keys_field_name_placeholder?: string;
    studio_api_keys_section_scopes_hint?: string;
    studio_api_keys_scopes_read_failed?: string;
    studio_api_keys_scopes_offered_note?: string;
    studio_api_keys_roles_explainer?: string;
    studio_api_keys_roles_other?: string;
    studio_api_keys_roles_other_placeholder?: string;
    studio_api_keys_roles_unavailable?: string;
    studio_api_keys_roles_admin_warning?: string;
    studio_api_keys_section_limits?: string;
    studio_api_keys_expiry_7d?: string;
    studio_api_keys_expiry_30d?: string;
    studio_api_keys_expiry_90d?: string;
    studio_api_keys_expiry_1y?: string;
    studio_api_keys_rate_limit_unit?: string;
    studio_api_keys_rate_limit_hint?: string;
    studio_api_keys_rate_limit_scope?: string;
    studio_api_keys_summary_title?: string;
    studio_api_keys_summary_empty?: string;
    studio_api_keys_summary_roles?: string;
    studio_api_keys_block_name?: string;
    studio_api_keys_block_scopes?: string;
    studio_api_keys_block_targets?: string;
    studio_api_keys_creating?: string;
    studio_api_keys_create?: string;
    studio_api_keys_unsupported?: string;
    studio_api_keys_error_invalid_scopes?: string;
    studio_api_keys_error_scope_exceeds_creator?: string;
    studio_api_keys_error_role_exceeds_creator?: string;
    studio_api_keys_error_unknown_scope_target?: string;
    studio_api_keys_error_key_management_scope?: string;
    studio_api_keys_error_generic?: string;
    /** Built-in scopes, keyed by the scope: `data:read` → `studio_scope_data_read_label` / `_description`. */
    studio_scope_data_read_label?: string;
    studio_scope_data_read_description?: string;
    studio_scope_data_write_label?: string;
    studio_scope_data_write_description?: string;
    studio_scope_data_delete_label?: string;
    studio_scope_data_delete_description?: string;
    studio_scope_storage_read_label?: string;
    studio_scope_storage_read_description?: string;
    studio_scope_storage_write_label?: string;
    studio_scope_storage_write_description?: string;
    studio_scope_storage_delete_label?: string;
    studio_scope_storage_delete_description?: string;
    studio_scope_functions_invoke_label?: string;
    studio_scope_functions_invoke_description?: string;
    studio_scope_users_read_label?: string;
    studio_scope_users_read_description?: string;
    studio_scope_users_write_label?: string;
    studio_scope_users_write_description?: string;
    studio_scope_schema_read_label?: string;
    studio_scope_schema_read_description?: string;
    studio_scope_schema_write_label?: string;
    studio_scope_schema_write_description?: string;
    studio_scope_database_read_label?: string;
    studio_scope_database_read_description?: string;
    studio_scope_database_write_label?: string;
    studio_scope_database_write_description?: string;
    studio_scope_backups_read_label?: string;
    studio_scope_backups_read_description?: string;
    studio_scope_cron_read_label?: string;
    studio_scope_cron_read_description?: string;
    studio_scope_cron_write_label?: string;
    studio_scope_cron_write_description?: string;
    studio_scope_logs_read_label?: string;
    studio_scope_logs_read_description?: string;
    studio_scope_keys_read_label?: string;
    studio_scope_keys_read_description?: string;
    studio_scope_keys_write_label?: string;
    studio_scope_keys_write_description?: string;
    studio_branches_denied_title?: string;
    studio_branches_denied_hint?: string;
    studio_branches_read_failed?: string;
    studio_schema_no_tables_declared?: string;
    studio_schema_no_tables_declared_body?: string;
    studio_schema_introspect_hint?: string;
    studio_schema_visualizer_source?: string;
    studio_auth_service_key?: string;
    studio_auth_service_key_hint?: string;
    studio_users_header_description?: string;
    studio_users_columns_in_content?: string;
    studio_users_platform_granted?: string;
    studio_users_platform_granted_tooltip?: string;
    studio_schema_visualizer_fit_view?: string;
    studio_schema_visualizer_history_enabled?: string;
    studio_rls_served_tables?: string;
    studio_logs_transport_connecting?: string;
    studio_logs_transport_live?: string;
    studio_logs_transport_polling?: string;
    studio_logs_transport_connecting_title?: string;
    studio_logs_transport_live_title?: string;
    studio_logs_transport_polling_title?: string;
    studio_logs_instance_title?: string;
    studio_logs_all_levels?: string;
    studio_logs_level_debug?: string;
    studio_logs_level_info?: string;
    studio_logs_level_warn?: string;
    studio_logs_level_error?: string;
    studio_logs_all_sources?: string;
    studio_logs_source_api?: string;
    studio_logs_source_auth?: string;
    studio_logs_source_storage?: string;
    studio_logs_source_realtime?: string;
    studio_logs_source_system?: string;
    studio_logs_level_min_info?: string;
    studio_logs_level_min_warn?: string;
    studio_logs_search_label?: string;
    studio_logs_search_placeholder?: string;
    studio_logs_auto_scroll?: string;
    studio_logs_this_instance?: string;
    studio_logs_this_instance_only?: string;
    studio_logs_entry_count_one?: string;
    studio_logs_entry_count?: string;
    studio_logs_dropped_one?: string;
    studio_logs_dropped?: string;
    studio_logs_read_failed?: string;
    studio_logs_denied_title?: string;
    studio_logs_denied_hint?: string;
    studio_logs_empty?: string;
    studio_logs_new_entries_one?: string;
    studio_logs_new_entries?: string;
    studio_logs_copy_visible?: string;
    studio_logs_copy_entry?: string;
    studio_schema_outdated_title?: string;
    studio_schema_outdated_body?: string;
    studio_schema_no_auth_title?: string;
    studio_schema_no_auth_body?: string;
    studio_schema_load_failed?: string;
    studio_rls_declared_withheld?: string;
    studio_rls_save_needs_schema_read?: string;
    studio_schema_laying_out?: string;
    studio_schema_neighbourhood?: string;
    studio_schema_neighbourhood_depth_1?: string;
    studio_schema_neighbourhood_depth_2?: string;


    // ─── Studio: RLS editor confirmations ───────────────────────
    studio_rls_enable_confirm_title?: string;
    studio_rls_enable_confirm_body?: string;
    studio_rls_disable_confirm_title?: string;
    studio_rls_disable_confirm_body?: string;
    studio_rls_drop_policy_title?: string;
    studio_rls_drop_policy_body?: string;
    studio_rls_unapplied?: string;
    studio_rls_unapplied_tooltip?: string;
    studio_rls_drift?: string;
    studio_rls_drift_tooltip?: string;
    studio_rls_reapplied_on_start?: string;
    studio_rls_disable_reapplied?: string;
    studio_rls_nothing_changed?: string;


    // ─── Studio: empty states that name a remedy ────────────────
    studio_branches_unavailable_title?: string;
    studio_branches_unavailable_body?: string;
    studio_branch_diff_tab_schema?: string;
    studio_branch_diff_tab_data?: string;
    studio_branch_diff_tab_details?: string;
    studio_branch_diff_merge?: string;
    studio_branch_diff_failed?: string;
    studio_branch_diff_denied_title?: string;
    studio_branch_diff_denied_hint?: string;
    studio_branch_diff_unreadable?: string;
    studio_branch_diff_no_api?: string;
    studio_branch_diff_fork_unknown?: string;
    studio_branch_diff_schema_empty?: string;
    studio_branch_diff_schema_not_merged?: string;
    studio_branch_diff_object_table?: string;
    studio_branch_diff_object_column?: string;
    studio_branch_diff_object_policy?: string;
    studio_branch_diff_object_rls?: string;
    studio_branch_diff_object_constraint?: string;
    studio_branch_diff_object_index?: string;
    studio_branch_diff_object_trigger?: string;
    studio_branch_diff_object_enum?: string;
    studio_branch_diff_object_view?: string;
    studio_branch_diff_object_function?: string;
    studio_branch_diff_change_added?: string;
    studio_branch_diff_change_dropped?: string;
    studio_branch_diff_change_altered?: string;
    studio_branch_diff_data_empty?: string;
    studio_branch_diff_row_inserted?: string;
    studio_branch_diff_row_updated?: string;
    studio_branch_diff_row_deleted?: string;
    studio_branch_diff_row_conflict?: string;
    studio_branch_diff_conflicts?: string;
    studio_branch_diff_target_changes?: string;
    studio_branch_diff_target_changes_referencing?: string;
    studio_branch_diff_referenced_by?: string;
    studio_branch_diff_row_counts?: string;
    studio_branch_diff_column_change?: string;
    studio_branch_diff_column_key?: string;
    studio_branch_diff_column_values?: string;
    studio_branch_diff_samples_shown?: string;
    studio_branch_diff_merge_title?: string;
    studio_branch_diff_merge_writes?: string;
    studio_branch_diff_merge_target_kept?: string;
    studio_branch_diff_merge_target_kept_count?: string;
    studio_branch_diff_merge_schema_skipped?: string;
    studio_branch_diff_merge_conflicts?: string;
    studio_branch_diff_merge_referenced_conflicts?: string;
    studio_branch_diff_merge_referenced_reached?: string;
    studio_branch_diff_conflict_abort?: string;
    studio_branch_diff_conflict_branch?: string;
    studio_branch_diff_conflict_target?: string;
    studio_branch_diff_merge_blocked?: string;
    studio_branch_diff_merge_skip_blocked?: string;
    studio_branch_diff_merge_atomic?: string;
    studio_branch_diff_merge_confirm?: string;
    studio_branch_diff_merged?: string;
    studio_backups_not_configured_title?: string;
    studio_backups_not_configured_body?: string;
    studio_cron_empty_title?: string;
    studio_cron_empty_body?: string;
    studio_read_the_docs?: string;


    // ─── Studio: storage browser ────────────────────────────────
    studio_storage_root?: string;
    studio_storage_root_folder?: string;
    studio_storage_loading?: string;
    studio_storage_denied_title?: string;
    studio_storage_denied_hint?: string;
    studio_storage_read_failed?: string;
    studio_storage_empty?: string;
    studio_storage_new_folder?: string;
    studio_storage_upload_files?: string;
    studio_storage_upload?: string;
    studio_storage_upload_count?: string;
    studio_storage_uploading?: string;
    studio_storage_upload_failed?: string;
    studio_storage_upload_dialog_title?: string;
    studio_storage_upload_to?: string;
    studio_storage_drop_or_browse?: string;
    studio_storage_any_file_type?: string;
    studio_storage_selected_files?: string;
    studio_storage_drop_to_upload?: string;
    studio_storage_files_uploaded?: string;
    studio_storage_files_uploaded_one?: string;
    studio_storage_cancel?: string;
    studio_storage_create?: string;
    studio_storage_download?: string;
    studio_storage_delete?: string;
    studio_storage_deselect?: string;
    studio_storage_refresh?: string;
    studio_storage_go_up?: string;
    studio_storage_grid_view?: string;
    studio_storage_list_view?: string;
    studio_storage_view_mode?: string;
    studio_storage_mode_grid?: string;
    studio_storage_mode_list?: string;
    studio_storage_filter_placeholder?: string;
    studio_storage_no_match?: string;
    studio_storage_default_source?: string;
    studio_storage_name?: string;
    studio_storage_type?: string;
    studio_storage_type_unknown?: string;
    studio_storage_size?: string;
    studio_storage_extension?: string;
    studio_storage_path?: string;
    studio_storage_url?: string;
    studio_storage_copy_url?: string;
    studio_storage_url_copied?: string;
    studio_storage_url_temporary?: string;
    studio_storage_url_public?: string;
    studio_storage_folder?: string;
    studio_storage_folders?: string;
    studio_storage_files_heading?: string;
    studio_storage_file_count?: string;
    studio_storage_file_count_one?: string;
    studio_storage_folder_count?: string;
    studio_storage_folder_count_one?: string;
    studio_storage_selected_count?: string;
    studio_storage_selected_count_one?: string;
    studio_storage_items_selected?: string;
    studio_storage_items_selected_one?: string;
    studio_storage_selected_label?: string;
    studio_storage_no_preview?: string;
    studio_storage_file_info?: string;
    studio_storage_delete_file_title?: string;
    studio_storage_delete_file_question?: string;
    studio_storage_delete_file_body?: string;
    studio_storage_delete_confirmation_title?: string;
    studio_storage_delete_question?: string;
    studio_storage_delete_items_question?: string;
    studio_storage_delete_items_question_one?: string;
    studio_storage_delete_folder_question?: string;
    studio_storage_delete_selection_body?: string;
    studio_storage_delete_folder_body?: string;
    studio_storage_file_deleted?: string;
    studio_storage_folder_deleted?: string;
    studio_storage_items_deleted?: string;
    studio_storage_items_deleted_one?: string;
    studio_storage_delete_incomplete?: string;
    studio_storage_delete_incomplete_one?: string;
    studio_storage_replace_title?: string;
    studio_storage_replace_question?: string;
    studio_storage_replace_question_one?: string;
    studio_storage_replace_body?: string;
    studio_storage_replace_body_one?: string;
    studio_storage_replace?: string;
    studio_storage_new_folder_title?: string;
    studio_storage_folder_name?: string;
    studio_storage_folder_name_placeholder?: string;
    studio_storage_created_in?: string;
    studio_storage_folder_name_has_slash?: string;
    studio_storage_folder_exists?: string;
    studio_storage_folder_created?: string;
    studio_storage_create_folder_failed?: string;

    // ─── Studio: Branches pane ───────────────────────────────────
    studio_branches_empty?: string;
    studio_branches_create_action?: string;
    studio_branches_empty_detail?: string;
    studio_branches_select_prompt?: string;
    studio_branches_list_from?: string;
    studio_branches_created_from?: string;
    studio_branches_branch_name?: string;
    studio_branches_source_database?: string;
    studio_branches_created?: string;
    studio_branches_size?: string;
    studio_branches_usage_title?: string;
    studio_branches_usage_switch?: string;
    studio_branches_usage_off?: string;
    studio_branches_usage_isolated?: string;
    studio_branches_connection_details?: string;
    studio_branches_row_database?: string;
    studio_branches_row_connect?: string;
    studio_branches_row_branched_from?: string;
    studio_branches_row_created_at?: string;
    studio_branches_create_title?: string;
    studio_branches_create_body?: string;
    studio_branches_name_placeholder?: string;
    studio_branches_source_main?: string;
    studio_branches_creating?: string;
    studio_branches_delete_title?: string;
    studio_branches_delete_body?: string;
    studio_branches_created_snackbar?: string;
    studio_branches_deleted_snackbar?: string;

    // ─── Insights plugin ─────────────────────────────────────────
    /** Above a row of insights: the window their figures cover. Pluralised on `count`. */
    insights_period_last_days?: string;
    insights_period_last_days_one?: string;
    insights_previous_period_value?: string;
    insights_previous_period_value_one?: string;
    insights_change_up?: string;
    insights_change_down?: string;
    insights_change_none?: string;
    /** In place of a chart that has no values to draw. */
    insights_no_data?: string;
    /** A `TimeBars` bucket in which nothing was recorded — a gap, which is not a zero. */
    insights_nothing_recorded?: string;

    // ─── Icon button names ───────────────────────────────────────
    add_to_favourites?: string;
    remove_from_favourites?: string;
    change_value_type?: string;
    refresh?: string;
    create_branch?: string;
    new_tab?: string;
    close_tab?: string;
    help?: string;
    copy_table_name?: string;
    copy_column_name?: string;
    generate_sql_templates?: string;
    select_row?: string;
    relation_open_record?: string;
    select?: string;
    studio_home_quick_start?: string;
    studio_home_quick_start_dev?: string;
    studio_home_quick_start_outside_dev?: string;
}

// The pre-Corabase names, kept so code written against them still compiles.
/** @deprecated Renamed to `CorabaseTranslations` in 0.39. */
export type { CorabaseTranslations as RebaseTranslations };
