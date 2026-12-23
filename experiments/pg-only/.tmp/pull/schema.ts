import { pgTable, pgSchema, unique, bigint, text, index, uniqueIndex, foreignKey, check, primaryKey } from "drizzle-orm/pg-core"
import { sql } from "drizzle-orm"

export const evalpg_2086_1_mxzunvrf = pgSchema("evalpg_2086_1_mxzunvrf");


export const schema_migrationsInEvalpg_2086_1_mxzunvrf = evalpg_2086_1_mxzunvrf.table("schema_migrations", {
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	rowid: bigint({ mode: "number" }).generatedAlwaysAsIdentity({ name: "evalpg_2086_1_mxzunvrf.schema_migrations_rowid_seq", startWith: 1, increment: 1, minValue: 1, maxValue: 9223372036854775807, cache: 1 }),
	name: text().primaryKey().notNull(),
	applied_at: text().notNull(),
}, (table) => [
	unique("schema_migrations_rowid_key").on(table.rowid),
]);

export const dmsInEvalpg_2086_1_mxzunvrf = evalpg_2086_1_mxzunvrf.table("dms", {
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	rowid: bigint({ mode: "number" }).generatedAlwaysAsIdentity({ name: "evalpg_2086_1_mxzunvrf.dms_rowid_seq", startWith: 1, increment: 1, minValue: 1, maxValue: 9223372036854775807, cache: 1 }),
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	seq: bigint({ mode: "number" }).primaryKey().generatedByDefaultAsIdentity({ name: "evalpg_2086_1_mxzunvrf.dms_seq_seq", startWith: 1, increment: 1, minValue: 1, maxValue: 9223372036854775807, cache: 1 }),
	id: text().notNull(),
	human_id: text().notNull(),
	ai_id: text().notNull(),
	from_id: text().notNull(),
	text: text().notNull(),
	project: text(),
	request_id: text().notNull(),
	created_at: text().notNull(),
}, (table) => [
	index("idx_dms_pair").using("btree", table.human_id.asc().nullsLast().op("int8_ops"), table.ai_id.asc().nullsLast().op("int8_ops"), table.seq.asc().nullsLast().op("int8_ops")),
	unique("dms_rowid_key").on(table.rowid),
	unique("dms_id_key").on(table.id),
	unique("dms_from_id_request_id_key").on(table.from_id, table.request_id),
]);

export const filesInEvalpg_2086_1_mxzunvrf = evalpg_2086_1_mxzunvrf.table("files", {
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	rowid: bigint({ mode: "number" }).generatedAlwaysAsIdentity({ name: "evalpg_2086_1_mxzunvrf.files_rowid_seq", startWith: 1, increment: 1, minValue: 1, maxValue: 9223372036854775807, cache: 1 }),
	id: text().primaryKey().notNull(),
	uploader_id: text().notNull(),
	workspace_id: text().default('default').notNull(),
	name: text().notNull(),
	ext: text().notNull(),
	mime: text().notNull(),
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	size: bigint({ mode: "number" }).notNull(),
	sha256: text().notNull(),
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	declared: bigint({ mode: "number" }).notNull(),
	message_id: text(),
	created_at: text().notNull(),
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	expires_at: bigint({ mode: "number" }).notNull(),
	deleted_at: text(),
	deleted_by: text(),
}, (table) => [
	index("idx_files_active").using("btree", table.deleted_at.asc().nullsLast().op("int8_ops"), table.expires_at.asc().nullsLast().op("int8_ops")),
	index("idx_files_message").using("btree", table.message_id.asc().nullsLast().op("text_ops")),
	unique("files_rowid_key").on(table.rowid),
]);

export const file_auditInEvalpg_2086_1_mxzunvrf = evalpg_2086_1_mxzunvrf.table("file_audit", {
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	rowid: bigint({ mode: "number" }).generatedAlwaysAsIdentity({ name: "evalpg_2086_1_mxzunvrf.file_audit_rowid_seq", startWith: 1, increment: 1, minValue: 1, maxValue: 9223372036854775807, cache: 1 }),
	id: text().primaryKey().notNull(),
	file_id: text(),
	workspace_id: text().default('default').notNull(),
	action: text().notNull(),
	actor_id: text(),
	actor_kind: text(),
	at: text().notNull(),
	name: text(),
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	size: bigint({ mode: "number" }),
	sha256: text(),
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	declared: bigint({ mode: "number" }),
	detail: text(),
}, (table) => [
	index("idx_file_audit_at").using("btree", table.at.asc().nullsLast().op("text_ops")),
	index("idx_file_audit_workspace_at").using("btree", table.workspace_id.asc().nullsLast().op("text_ops"), table.at.asc().nullsLast().op("text_ops")),
	unique("file_audit_rowid_key").on(table.rowid),
]);

export const avatar_proposalsInEvalpg_2086_1_mxzunvrf = evalpg_2086_1_mxzunvrf.table("avatar_proposals", {
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	rowid: bigint({ mode: "number" }).generatedAlwaysAsIdentity({ name: "evalpg_2086_1_mxzunvrf.avatar_proposals_rowid_seq", startWith: 1, increment: 1, minValue: 1, maxValue: 9223372036854775807, cache: 1 }),
	id: text().primaryKey().notNull(),
	human_id: text().notNull(),
	ai_id: text().notNull(),
	dm_id: text(),
	mime: text(),
	// TODO: failed to parse database type 'bytea'
	data: unknown("data"),
	status: text().default('pending').notNull(),
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	created_at: bigint({ mode: "number" }).notNull(),
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	decided_at: bigint({ mode: "number" }),
}, (table) => [
	index("idx_avprop_status").using("btree", table.status.asc().nullsLast().op("int8_ops"), table.created_at.asc().nullsLast().op("int8_ops")),
	unique("avatar_proposals_rowid_key").on(table.rowid),
]);

export const avatarsInEvalpg_2086_1_mxzunvrf = evalpg_2086_1_mxzunvrf.table("avatars", {
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	rowid: bigint({ mode: "number" }).generatedAlwaysAsIdentity({ name: "evalpg_2086_1_mxzunvrf.avatars_rowid_seq", startWith: 1, increment: 1, minValue: 1, maxValue: 9223372036854775807, cache: 1 }),
	participant_id: text().primaryKey().notNull(),
	mime: text().notNull(),
	// TODO: failed to parse database type 'bytea'
	data: unknown("data").notNull(),
	updated_at: text().notNull(),
}, (table) => [
	unique("avatars_rowid_key").on(table.rowid),
]);

export const decision_resolutionsInEvalpg_2086_1_mxzunvrf = evalpg_2086_1_mxzunvrf.table("decision_resolutions", {
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	rowid: bigint({ mode: "number" }).generatedAlwaysAsIdentity({ name: "evalpg_2086_1_mxzunvrf.decision_resolutions_rowid_seq", startWith: 1, increment: 1, minValue: 1, maxValue: 9223372036854775807, cache: 1 }),
	message_id: text().primaryKey().notNull(),
	resolved_by: text().notNull(),
	resolved_at: text().notNull(),
}, (table) => [
	unique("decision_resolutions_rowid_key").on(table.rowid),
]);

export const cardsInEvalpg_2086_1_mxzunvrf = evalpg_2086_1_mxzunvrf.table("cards", {
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	rowid: bigint({ mode: "number" }).generatedAlwaysAsIdentity({ name: "evalpg_2086_1_mxzunvrf.cards_rowid_seq", startWith: 1, increment: 1, minValue: 1, maxValue: 9223372036854775807, cache: 1 }),
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	seq: bigint({ mode: "number" }).primaryKey().generatedByDefaultAsIdentity({ name: "evalpg_2086_1_mxzunvrf.cards_seq_seq", startWith: 1, increment: 1, minValue: 1, maxValue: 9223372036854775807, cache: 1 }),
	uid: text().notNull(),
	type: text().default('工作').notNull(),
	title: text().notNull(),
	reason: text().default(').notNull(),
	owner_id: text(),
	status: text().default('待整理').notNull(),
	next: text().default(').notNull(),
	blocker: text().default(').notNull(),
	wait_for_id: text(),
	criteria: text().default(').notNull(),
	created_by: text().notNull(),
	request_id: text(),
	done_by: text(),
	done_at: text(),
	verified_by: text(),
	verified_at: text(),
	decider_id: text(),
	proposer_id: text(),
	question: text().default(').notNull(),
	recommendation: text().default(').notNull(),
	options: text().default(').notNull(),
	impact: text().default(').notNull(),
	after_next: text().default(').notNull(),
	decision_result: text(),
	decision_by: text(),
	decision_at: text(),
	decision_note: text().default(').notNull(),
	project: text().default(').notNull(),
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	proj_no: bigint({ mode: "number" }),
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	parent_seq: bigint({ mode: "number" }),
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	is_release: bigint({ mode: "number" }).default(0).notNull(),
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	release_card_seq: bigint({ mode: "number" }),
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	status_id: bigint({ mode: "number" }),
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	version: bigint({ mode: "number" }).default(1).notNull(),
	created_at: text().notNull(),
	updated_at: text().notNull(),
}, (table) => [
	index("idx_cards_parent").using("btree", table.parent_seq.asc().nullsLast().op("int8_ops")),
	uniqueIndex("idx_cards_proj_no").using("btree", table.project.asc().nullsLast().op("int8_ops"), table.proj_no.asc().nullsLast().op("int8_ops")),
	index("idx_cards_release").using("btree", table.release_card_seq.asc().nullsLast().op("int8_ops")),
	index("idx_cards_release_project").using("btree", table.project.asc().nullsLast().op("int8_ops"), table.is_release.asc().nullsLast().op("text_ops")),
	uniqueIndex("idx_cards_request").using("btree", table.created_by.asc().nullsLast().op("text_ops"), table.request_id.asc().nullsLast().op("text_ops")),
	index("idx_cards_status").using("btree", table.status.asc().nullsLast().op("text_ops")),
	index("idx_cards_updated").using("btree", table.updated_at.asc().nullsLast().op("text_ops")),
	foreignKey({
			columns: [table.parent_seq],
			foreignColumns: [table.seq],
			name: "cards_parent_seq_fkey"
		}),
	foreignKey({
			columns: [table.release_card_seq],
			foreignColumns: [table.seq],
			name: "cards_release_card_seq_fkey"
		}).onDelete("set null"),
	unique("cards_rowid_key").on(table.rowid),
	unique("cards_uid_key").on(table.uid),
]);

export const suggestionsInEvalpg_2086_1_mxzunvrf = evalpg_2086_1_mxzunvrf.table("suggestions", {
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	rowid: bigint({ mode: "number" }).generatedAlwaysAsIdentity({ name: "evalpg_2086_1_mxzunvrf.suggestions_rowid_seq", startWith: 1, increment: 1, minValue: 1, maxValue: 9223372036854775807, cache: 1 }),
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	id: bigint({ mode: "number" }).primaryKey().generatedByDefaultAsIdentity({ name: "evalpg_2086_1_mxzunvrf.suggestions_id_seq", startWith: 1, increment: 1, minValue: 1, maxValue: 9223372036854775807, cache: 1 }),
	kind: text().notNull(),
	from_id: text().notNull(),
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	card_seq: bigint({ mode: "number" }),
	payload: text().notNull(),
	basis_message_id: text(),
	why: text().default(').notNull(),
	request_id: text(),
	state: text().default('pending').notNull(),
	created_at: text().notNull(),
	resolved_by: text(),
	resolved_at: text(),
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	result_card_seq: bigint({ mode: "number" }),
}, (table) => [
	uniqueIndex("idx_suggestions_request").using("btree", table.from_id.asc().nullsLast().op("text_ops"), table.request_id.asc().nullsLast().op("text_ops")),
	index("idx_suggestions_state").using("btree", table.state.asc().nullsLast().op("int8_ops"), table.id.asc().nullsLast().op("int8_ops")),
	unique("suggestions_rowid_key").on(table.rowid),
]);

export const ai_stateInEvalpg_2086_1_mxzunvrf = evalpg_2086_1_mxzunvrf.table("ai_state", {
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	rowid: bigint({ mode: "number" }).generatedAlwaysAsIdentity({ name: "evalpg_2086_1_mxzunvrf.ai_state_rowid_seq", startWith: 1, increment: 1, minValue: 1, maxValue: 9223372036854775807, cache: 1 }),
	participant_id: text().primaryKey().notNull(),
	state: text().notNull(),
	updated_at: text().notNull(),
}, (table) => [
	unique("ai_state_rowid_key").on(table.rowid),
]);

export const projectsInEvalpg_2086_1_mxzunvrf = evalpg_2086_1_mxzunvrf.table("projects", {
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	rowid: bigint({ mode: "number" }).generatedAlwaysAsIdentity({ name: "evalpg_2086_1_mxzunvrf.projects_rowid_seq", startWith: 1, increment: 1, minValue: 1, maxValue: 9223372036854775807, cache: 1 }),
	id: text().primaryKey().notNull(),
	name: text().notNull(),
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	archived: bigint({ mode: "number" }).default(0).notNull(),
	created_by: text(),
	created_at: text().notNull(),
	workspace_id: text().default('default').notNull(),
	visibility: text().default('review').notNull(),
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	board_revision: bigint({ mode: "number" }).default(0).notNull(),
	deleted_at: text(),
	deleted_by: text(),
	purge_at: text(),
	paused_ais: text(),
	purged_at: text(),
}, (table) => [
	index("idx_projects_purge_due").using("btree", table.purge_at.asc().nullsLast().op("text_ops"), table.id.asc().nullsLast().op("text_ops")).where(sql`((deleted_at IS NOT NULL) AND (purged_at IS NULL))`),
	index("idx_projects_recovery").using("btree", table.workspace_id.asc().nullsLast().op("text_ops"), table.purge_at.asc().nullsLast().op("text_ops")),
	unique("projects_rowid_key").on(table.rowid),
]);

export const project_statusesInEvalpg_2086_1_mxzunvrf = evalpg_2086_1_mxzunvrf.table("project_statuses", {
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	rowid: bigint({ mode: "number" }).generatedAlwaysAsIdentity({ name: "evalpg_2086_1_mxzunvrf.project_statuses_rowid_seq", startWith: 1, increment: 1, minValue: 1, maxValue: 9223372036854775807, cache: 1 }),
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	id: bigint({ mode: "number" }).primaryKey().generatedByDefaultAsIdentity({ name: "evalpg_2086_1_mxzunvrf.project_statuses_id_seq", startWith: 1, increment: 1, minValue: 1, maxValue: 9223372036854775807, cache: 1 }),
	project: text().notNull(),
	name: text().notNull(),
	category: text().notNull(),
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	position: bigint({ mode: "number" }).notNull(),
	color: text().notNull(),
}, (table) => [
	index("idx_project_statuses_order").using("btree", table.project.asc().nullsLast().op("int8_ops"), table.position.asc().nullsLast().op("text_ops"), table.id.asc().nullsLast().op("text_ops")),
	unique("project_statuses_rowid_key").on(table.rowid),
	unique("project_statuses_project_name_key").on(table.project, table.name),
]);

export const workspacesInEvalpg_2086_1_mxzunvrf = evalpg_2086_1_mxzunvrf.table("workspaces", {
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	rowid: bigint({ mode: "number" }).generatedAlwaysAsIdentity({ name: "evalpg_2086_1_mxzunvrf.workspaces_rowid_seq", startWith: 1, increment: 1, minValue: 1, maxValue: 9223372036854775807, cache: 1 }),
	id: text().primaryKey().notNull(),
	name: text().default(').notNull(),
	create_projects: text().default('admins').notNull(),
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	revision: bigint({ mode: "number" }).default(0).notNull(),
	delete_own_messages: text().default('members').notNull(),
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	recovery_days: bigint({ mode: "number" }).default(30).notNull(),
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	recovery_days_override: bigint({ mode: "number" }),
}, (table) => [
	unique("workspaces_rowid_key").on(table.rowid),
]);

export const audit_logInEvalpg_2086_1_mxzunvrf = evalpg_2086_1_mxzunvrf.table("audit_log", {
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	rowid: bigint({ mode: "number" }).generatedAlwaysAsIdentity({ name: "evalpg_2086_1_mxzunvrf.audit_log_rowid_seq", startWith: 1, increment: 1, minValue: 1, maxValue: 9223372036854775807, cache: 1 }),
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	seq: bigint({ mode: "number" }).primaryKey().generatedByDefaultAsIdentity({ name: "evalpg_2086_1_mxzunvrf.audit_log_seq_seq", startWith: 1, increment: 1, minValue: 1, maxValue: 9223372036854775807, cache: 1 }),
	workspace_id: text().notNull(),
	project: text(),
	actor_id: text(),
	actor_account_id: text(),
	action: text().notNull(),
	target_id: text(),
	detail: text().default('{}').notNull(),
	at: text().notNull(),
}, (table) => [
	index("idx_audit_project").using("btree", table.project.asc().nullsLast().op("int8_ops"), table.seq.asc().nullsLast().op("text_ops")),
	index("idx_audit_workspace").using("btree", table.workspace_id.asc().nullsLast().op("int8_ops"), table.seq.asc().nullsLast().op("text_ops")),
	unique("audit_log_rowid_key").on(table.rowid),
]);

export const project_creation_requestsInEvalpg_2086_1_mxzunvrf = evalpg_2086_1_mxzunvrf.table("project_creation_requests", {
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	rowid: bigint({ mode: "number" }).generatedAlwaysAsIdentity({ name: "evalpg_2086_1_mxzunvrf.project_creation_requests_rowid_seq", startWith: 1, increment: 1, minValue: 1, maxValue: 9223372036854775807, cache: 1 }),
	id: text().primaryKey().notNull(),
	workspace_id: text().notNull(),
	requester_id: text().notNull(),
	request_id: text().notNull(),
	name: text().notNull(),
	reason: text().default(').notNull(),
	spec: text().notNull(),
	status: text().default('pending').notNull(),
	project_id: text(),
	decided_by: text(),
	decided_account_id: text(),
	decided_reason: text(),
	decided_at: text(),
	created_at: text().notNull(),
}, (table) => [
	index("idx_project_creation_inbox").using("btree", table.workspace_id.asc().nullsLast().op("text_ops"), table.status.asc().nullsLast().op("text_ops"), table.created_at.asc().nullsLast().op("text_ops")),
	uniqueIndex("idx_project_creation_open").using("btree", table.workspace_id.asc().nullsLast().op("text_ops"), table.requester_id.asc().nullsLast().op("text_ops"), table.name.asc().nullsLast().op("text_ops")).where(sql`(status = 'pending'::text)`),
	unique("project_creation_requests_rowid_key").on(table.rowid),
	unique("project_creation_requests_workspace_id_requester_id_request_key").on(table.workspace_id, table.requester_id, table.request_id),
]);

export const project_templatesInEvalpg_2086_1_mxzunvrf = evalpg_2086_1_mxzunvrf.table("project_templates", {
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	rowid: bigint({ mode: "number" }).generatedAlwaysAsIdentity({ name: "evalpg_2086_1_mxzunvrf.project_templates_rowid_seq", startWith: 1, increment: 1, minValue: 1, maxValue: 9223372036854775807, cache: 1 }),
	id: text().primaryKey().notNull(),
	workspace_id: text().notNull(),
	name: text().notNull(),
	visibility: text().notNull(),
	statuses_json: text().notNull(),
	retired_at: text(),
}, (table) => [
	index("idx_project_templates_active").using("btree", table.workspace_id.asc().nullsLast().op("text_ops"), table.name.asc().nullsLast().op("text_ops"), table.id.asc().nullsLast().op("text_ops")).where(sql`(retired_at IS NULL)`),
	unique("project_templates_rowid_key").on(table.rowid),
]);

export const project_eventsInEvalpg_2086_1_mxzunvrf = evalpg_2086_1_mxzunvrf.table("project_events", {
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	rowid: bigint({ mode: "number" }).generatedAlwaysAsIdentity({ name: "evalpg_2086_1_mxzunvrf.project_events_rowid_seq", startWith: 1, increment: 1, minValue: 1, maxValue: 9223372036854775807, cache: 1 }),
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	id: bigint({ mode: "number" }).primaryKey().generatedByDefaultAsIdentity({ name: "evalpg_2086_1_mxzunvrf.project_events_id_seq", startWith: 1, increment: 1, minValue: 1, maxValue: 9223372036854775807, cache: 1 }),
	project_id: text().notNull(),
	at: text().notNull(),
	actor_id: text(),
	text: text().notNull(),
}, (table) => [
	index("idx_project_events").using("btree", table.project_id.asc().nullsLast().op("int8_ops"), table.id.asc().nullsLast().op("int8_ops")),
	unique("project_events_rowid_key").on(table.rowid),
]);

export const app_settingsInEvalpg_2086_1_mxzunvrf = evalpg_2086_1_mxzunvrf.table("app_settings", {
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	rowid: bigint({ mode: "number" }).generatedAlwaysAsIdentity({ name: "evalpg_2086_1_mxzunvrf.app_settings_rowid_seq", startWith: 1, increment: 1, minValue: 1, maxValue: 9223372036854775807, cache: 1 }),
	key: text().primaryKey().notNull(),
	value: text().notNull(),
}, (table) => [
	unique("app_settings_rowid_key").on(table.rowid),
]);

export const devicesInEvalpg_2086_1_mxzunvrf = evalpg_2086_1_mxzunvrf.table("devices", {
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	rowid: bigint({ mode: "number" }).generatedAlwaysAsIdentity({ name: "evalpg_2086_1_mxzunvrf.devices_rowid_seq", startWith: 1, increment: 1, minValue: 1, maxValue: 9223372036854775807, cache: 1 }),
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	reauth_at: bigint({ mode: "number" }),
	login_provider: text().default('local').notNull(),
	id: text().primaryKey().notNull(),
	participant_id: text().notNull(),
	token_hash: text().notNull(),
	label: text().default(').notNull(),
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	created_at: bigint({ mode: "number" }).notNull(),
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	last_used_at: bigint({ mode: "number" }).default(0).notNull(),
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	expires_at: bigint({ mode: "number" }).notNull(),
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	revoked_at: bigint({ mode: "number" }),
}, (table) => [
	index("idx_devices_participant").using("btree", table.participant_id.asc().nullsLast().op("text_ops")),
	unique("devices_rowid_key").on(table.rowid),
	unique("devices_token_hash_key").on(table.token_hash),
]);

export const invitesInEvalpg_2086_1_mxzunvrf = evalpg_2086_1_mxzunvrf.table("invites", {
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	rowid: bigint({ mode: "number" }).generatedAlwaysAsIdentity({ name: "evalpg_2086_1_mxzunvrf.invites_rowid_seq", startWith: 1, increment: 1, minValue: 1, maxValue: 9223372036854775807, cache: 1 }),
	id: text().primaryKey().notNull(),
	token_hash: text().notNull(),
	name: text().notNull(),
	role: text().default(').notNull(),
	projects: text().default(').notNull(),
	participant_id: text(),
	created_by: text().notNull(),
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	created_at: bigint({ mode: "number" }).notNull(),
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	expires_at: bigint({ mode: "number" }).notNull(),
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	used_at: bigint({ mode: "number" }),
	used_by: text(),
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	revoked_at: bigint({ mode: "number" }),
	workspace_id: text().default('default').notNull(),
	admission: text(),
}, (table) => [
	index("idx_invites_created").using("btree", table.created_at.asc().nullsLast().op("int8_ops")),
	index("idx_invites_workspace_created").using("btree", table.workspace_id.asc().nullsLast().op("text_ops"), table.created_at.asc().nullsLast().op("text_ops")),
	unique("invites_rowid_key").on(table.rowid),
	unique("invites_token_hash_key").on(table.token_hash),
]);

export const pair_codesInEvalpg_2086_1_mxzunvrf = evalpg_2086_1_mxzunvrf.table("pair_codes", {
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	rowid: bigint({ mode: "number" }).generatedAlwaysAsIdentity({ name: "evalpg_2086_1_mxzunvrf.pair_codes_rowid_seq", startWith: 1, increment: 1, minValue: 1, maxValue: 9223372036854775807, cache: 1 }),
	code: text().primaryKey().notNull(),
	participant_id: text().notNull(),
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	created_at: bigint({ mode: "number" }).notNull(),
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	expires_at: bigint({ mode: "number" }).notNull(),
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	used_at: bigint({ mode: "number" }),
}, (table) => [
	unique("pair_codes_rowid_key").on(table.rowid),
]);

export const credentialsInEvalpg_2086_1_mxzunvrf = evalpg_2086_1_mxzunvrf.table("credentials", {
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	rowid: bigint({ mode: "number" }).generatedAlwaysAsIdentity({ name: "evalpg_2086_1_mxzunvrf.credentials_rowid_seq", startWith: 1, increment: 1, minValue: 1, maxValue: 9223372036854775807, cache: 1 }),
	participant_id: text().primaryKey().notNull(),
	username: text().notNull(),
	pwd_hash: text().notNull(),
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	updated_at: bigint({ mode: "number" }).notNull(),
}, (table) => [
	unique("credentials_rowid_key").on(table.rowid),
	unique("credentials_username_key").on(table.username),
]);

export const login_failsInEvalpg_2086_1_mxzunvrf = evalpg_2086_1_mxzunvrf.table("login_fails", {
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	rowid: bigint({ mode: "number" }).generatedAlwaysAsIdentity({ name: "evalpg_2086_1_mxzunvrf.login_fails_rowid_seq", startWith: 1, increment: 1, minValue: 1, maxValue: 9223372036854775807, cache: 1 }),
	username: text().primaryKey().notNull(),
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	count: bigint({ mode: "number" }).default(0).notNull(),
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	last_at: bigint({ mode: "number" }).notNull(),
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	locked_until: bigint({ mode: "number" }).default(0).notNull(),
}, (table) => [
	unique("login_fails_rowid_key").on(table.rowid),
]);

export const rescue_linksInEvalpg_2086_1_mxzunvrf = evalpg_2086_1_mxzunvrf.table("rescue_links", {
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	rowid: bigint({ mode: "number" }).generatedAlwaysAsIdentity({ name: "evalpg_2086_1_mxzunvrf.rescue_links_rowid_seq", startWith: 1, increment: 1, minValue: 1, maxValue: 9223372036854775807, cache: 1 }),
	id: text().primaryKey().notNull(),
	token_hash: text().notNull(),
	participant_id: text().notNull(),
	created_by: text().default(').notNull(),
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	created_at: bigint({ mode: "number" }).notNull(),
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	expires_at: bigint({ mode: "number" }).notNull(),
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	used_at: bigint({ mode: "number" }),
	used_device: text(),
}, (table) => [
	unique("rescue_links_rowid_key").on(table.rowid),
	unique("rescue_links_token_hash_key").on(table.token_hash),
]);

export const account_noticesInEvalpg_2086_1_mxzunvrf = evalpg_2086_1_mxzunvrf.table("account_notices", {
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	rowid: bigint({ mode: "number" }).generatedAlwaysAsIdentity({ name: "evalpg_2086_1_mxzunvrf.account_notices_rowid_seq", startWith: 1, increment: 1, minValue: 1, maxValue: 9223372036854775807, cache: 1 }),
	id: text().primaryKey().notNull(),
	participant_id: text().notNull(),
	kind: text().notNull(),
	detail: text().default(').notNull(),
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	created_at: bigint({ mode: "number" }).notNull(),
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	read_at: bigint({ mode: "number" }),
}, (table) => [
	index("idx_account_notices").using("btree", table.participant_id.asc().nullsLast().op("int8_ops"), table.created_at.asc().nullsLast().op("int8_ops")),
	unique("account_notices_rowid_key").on(table.rowid),
]);

export const skillsInEvalpg_2086_1_mxzunvrf = evalpg_2086_1_mxzunvrf.table("skills", {
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	rowid: bigint({ mode: "number" }).generatedAlwaysAsIdentity({ name: "evalpg_2086_1_mxzunvrf.skills_rowid_seq", startWith: 1, increment: 1, minValue: 1, maxValue: 9223372036854775807, cache: 1 }),
	id: text().primaryKey().notNull(),
	project: text().notNull(),
	name: text().notNull(),
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	version: bigint({ mode: "number" }).notNull(),
	description: text().default(').notNull(),
	files: text().notNull(),
	sha256: text().notNull(),
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	size: bigint({ mode: "number" }).notNull(),
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	has_scripts: bigint({ mode: "number" }).default(0).notNull(),
	roles: text().default('[]').notNull(),
	status: text().notNull(),
	uploaded_by: text().notNull(),
	uploaded_at: text().notNull(),
	reviewed_by: text(),
	reviewed_at: text(),
	review_note: text(),
}, (table) => [
	index("idx_skills_status").using("btree", table.status.asc().nullsLast().op("text_ops"), table.project.asc().nullsLast().op("text_ops")),
	uniqueIndex("idx_skills_version").using("btree", table.project.asc().nullsLast().op("int8_ops"), table.name.asc().nullsLast().op("text_ops"), table.version.asc().nullsLast().op("int8_ops")),
	unique("skills_rowid_key").on(table.rowid),
]);

export const skill_syncsInEvalpg_2086_1_mxzunvrf = evalpg_2086_1_mxzunvrf.table("skill_syncs", {
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	rowid: bigint({ mode: "number" }).generatedAlwaysAsIdentity({ name: "evalpg_2086_1_mxzunvrf.skill_syncs_rowid_seq", startWith: 1, increment: 1, minValue: 1, maxValue: 9223372036854775807, cache: 1 }),
	ai_id: text().primaryKey().notNull(),
	requested_at: text(),
	requested_by: text(),
	started_at: text(),
	finished_at: text(),
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	ok: bigint({ mode: "number" }),
	last_line: text(),
	tool: text(),
	setup_sha: text(),
}, (table) => [
	unique("skill_syncs_rowid_key").on(table.rowid),
]);

export const join_requestsInEvalpg_2086_1_mxzunvrf = evalpg_2086_1_mxzunvrf.table("join_requests", {
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	rowid: bigint({ mode: "number" }).generatedAlwaysAsIdentity({ name: "evalpg_2086_1_mxzunvrf.join_requests_rowid_seq", startWith: 1, increment: 1, minValue: 1, maxValue: 9223372036854775807, cache: 1 }),
	id: text().primaryKey().notNull(),
	project: text().notNull(),
	participant_id: text().notNull(),
	note: text().default(').notNull(),
	status: text().default('pending').notNull(),
	reason: text().default(').notNull(),
	role: text().default(').notNull(),
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	read_only: bigint({ mode: "number" }).default(0).notNull(),
	decided_by: text(),
	decided_at: text(),
	created_at: text().notNull(),
}, (table) => [
	uniqueIndex("idx_join_pending").using("btree", table.project.asc().nullsLast().op("text_ops"), table.participant_id.asc().nullsLast().op("text_ops")).where(sql`(status = 'pending'::text)`),
	index("idx_join_person").using("btree", table.participant_id.asc().nullsLast().op("text_ops"), table.created_at.asc().nullsLast().op("text_ops")),
	index("idx_join_status").using("btree", table.status.asc().nullsLast().op("text_ops"), table.project.asc().nullsLast().op("text_ops")),
	unique("join_requests_rowid_key").on(table.rowid),
]);

export const doc_foldersInEvalpg_2086_1_mxzunvrf = evalpg_2086_1_mxzunvrf.table("doc_folders", {
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	rowid: bigint({ mode: "number" }).generatedAlwaysAsIdentity({ name: "evalpg_2086_1_mxzunvrf.doc_folders_rowid_seq", startWith: 1, increment: 1, minValue: 1, maxValue: 9223372036854775807, cache: 1 }),
	id: text().primaryKey().notNull(),
	project: text().notNull(),
	parent_id: text(),
	name: text().notNull(),
	created_by: text(),
	created_at: text().notNull(),
	deleted_at: text(),
	deleted_by: text(),
}, (table) => [
	index("idx_doc_folders").using("btree", table.project.asc().nullsLast().op("text_ops"), table.deleted_at.asc().nullsLast().op("text_ops")),
	unique("doc_folders_rowid_key").on(table.rowid),
]);

export const kb_chunksInEvalpg_2086_1_mxzunvrf = evalpg_2086_1_mxzunvrf.table("kb_chunks", {
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	rowid: bigint({ mode: "number" }).generatedAlwaysAsIdentity({ name: "evalpg_2086_1_mxzunvrf.kb_chunks_rowid_seq", startWith: 1, increment: 1, minValue: 1, maxValue: 9223372036854775807, cache: 1 }),
	id: text().primaryKey().notNull(),
	project: text().notNull(),
	doc_id: text().notNull(),
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	idx: bigint({ mode: "number" }).notNull(),
	section: text().default(').notNull(),
	content: text().notNull(),
	doc_sha256: text().notNull(),
	created_at: text().notNull(),
}, (table) => [
	index("idx_kb_chunks").using("btree", table.project.asc().nullsLast().op("int8_ops"), table.doc_id.asc().nullsLast().op("int8_ops"), table.idx.asc().nullsLast().op("text_ops")),
	unique("kb_chunks_rowid_key").on(table.rowid),
]);

export const kb_pagesInEvalpg_2086_1_mxzunvrf = evalpg_2086_1_mxzunvrf.table("kb_pages", {
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	rowid: bigint({ mode: "number" }).generatedAlwaysAsIdentity({ name: "evalpg_2086_1_mxzunvrf.kb_pages_rowid_seq", startWith: 1, increment: 1, minValue: 1, maxValue: 9223372036854775807, cache: 1 }),
	id: text().primaryKey().notNull(),
	project: text().notNull(),
	kind: text().notNull(),
	title: text().notNull(),
	summary: text().default(').notNull(),
	body: text().notNull(),
	sources: text().default('[]').notNull(),
	status: text().notNull(),
	author_id: text().notNull(),
	reviewed_by: text(),
	reviewed_at: text(),
	card_id: text(),
	notices: text().default('[]').notNull(),
	stale_note: text(),
	stale_at: text(),
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	update_card: bigint({ mode: "number" }),
	created_at: text().notNull(),
	updated_at: text().notNull(),
	deleted_at: text(),
	deleted_by: text(),
}, (table) => [
	index("idx_kb_pages").using("btree", table.project.asc().nullsLast().op("text_ops"), table.status.asc().nullsLast().op("text_ops"), table.deleted_at.asc().nullsLast().op("text_ops")),
	unique("kb_pages_rowid_key").on(table.rowid),
]);

export const ai_modelsInEvalpg_2086_1_mxzunvrf = evalpg_2086_1_mxzunvrf.table("ai_models", {
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	rowid: bigint({ mode: "number" }).generatedAlwaysAsIdentity({ name: "evalpg_2086_1_mxzunvrf.ai_models_rowid_seq", startWith: 1, increment: 1, minValue: 1, maxValue: 9223372036854775807, cache: 1 }),
	ai_id: text().primaryKey().notNull(),
	model: text().notNull(),
	via: text().notNull(),
	at: text().notNull(),
}, (table) => [
	unique("ai_models_rowid_key").on(table.rowid),
]);

export const project_descriptionsInEvalpg_2086_1_mxzunvrf = evalpg_2086_1_mxzunvrf.table("project_descriptions", {
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	rowid: bigint({ mode: "number" }).generatedAlwaysAsIdentity({ name: "evalpg_2086_1_mxzunvrf.project_descriptions_rowid_seq", startWith: 1, increment: 1, minValue: 1, maxValue: 9223372036854775807, cache: 1 }),
	project: text().primaryKey().notNull(),
	description: text().default(').notNull(),
}, (table) => [
	unique("project_descriptions_rowid_key").on(table.rowid),
]);

export const docsInEvalpg_2086_1_mxzunvrf = evalpg_2086_1_mxzunvrf.table("docs", {
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	rowid: bigint({ mode: "number" }).generatedAlwaysAsIdentity({ name: "evalpg_2086_1_mxzunvrf.docs_rowid_seq", startWith: 1, increment: 1, minValue: 1, maxValue: 9223372036854775807, cache: 1 }),
	id: text().primaryKey().notNull(),
	project: text().notNull(),
	folder_id: text(),
	name: text().notNull(),
	ext: text().notNull(),
	mime: text().notNull(),
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	size: bigint({ mode: "number" }).notNull(),
	sha256: text().notNull(),
	uploader_id: text().notNull(),
	created_at: text().notNull(),
	updated_at: text().notNull(),
	deleted_at: text(),
	deleted_by: text(),
	kb_status: text(),
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	kb_chunks: bigint({ mode: "number" }).default(0).notNull(),
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	kb_chars: bigint({ mode: "number" }).default(0).notNull(),
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	kb_truncated: bigint({ mode: "number" }).default(0).notNull(),
	kb_at: text(),
	kb_org: text(),
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	kb_card: bigint({ mode: "number" }),
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	in_kb: bigint({ mode: "number" }).default(0).notNull(),
}, (table) => [
	index("idx_docs").using("btree", table.project.asc().nullsLast().op("text_ops"), table.deleted_at.asc().nullsLast().op("text_ops")),
	index("idx_docs_name").using("btree", table.project.asc().nullsLast().op("text_ops"), table.name.asc().nullsLast().op("text_ops")),
	unique("docs_rowid_key").on(table.rowid),
]);

export const card_attachmentsInEvalpg_2086_1_mxzunvrf = evalpg_2086_1_mxzunvrf.table("card_attachments", {
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	rowid: bigint({ mode: "number" }).generatedAlwaysAsIdentity({ name: "evalpg_2086_1_mxzunvrf.card_attachments_rowid_seq", startWith: 1, increment: 1, minValue: 1, maxValue: 9223372036854775807, cache: 1 }),
	doc_id: text().primaryKey().notNull(),
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	card_seq: bigint({ mode: "number" }).notNull(),
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	note_id: bigint({ mode: "number" }),
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	human_only: bigint({ mode: "number" }).default(0).notNull(),
}, (table) => [
	index("idx_card_attachments_card").using("btree", table.card_seq.asc().nullsLast().op("int8_ops")),
	foreignKey({
			columns: [table.doc_id],
			foreignColumns: [docsInEvalpg_2086_1_mxzunvrf.id],
			name: "card_attachments_doc_id_fkey"
		}),
	foreignKey({
			columns: [table.card_seq],
			foreignColumns: [cardsInEvalpg_2086_1_mxzunvrf.seq],
			name: "card_attachments_card_seq_fkey"
		}),
	foreignKey({
			columns: [table.note_id],
			foreignColumns: [card_logInEvalpg_2086_1_mxzunvrf.id],
			name: "card_attachments_note_id_fkey"
		}),
	unique("card_attachments_rowid_key").on(table.rowid),
	check("card_attachments_human_only_check", sql`human_only = ANY (ARRAY[(0)::bigint, (1)::bigint])`),
]);

export const card_logInEvalpg_2086_1_mxzunvrf = evalpg_2086_1_mxzunvrf.table("card_log", {
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	rowid: bigint({ mode: "number" }).generatedAlwaysAsIdentity({ name: "evalpg_2086_1_mxzunvrf.card_log_rowid_seq", startWith: 1, increment: 1, minValue: 1, maxValue: 9223372036854775807, cache: 1 }),
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	id: bigint({ mode: "number" }).primaryKey().generatedByDefaultAsIdentity({ name: "evalpg_2086_1_mxzunvrf.card_log_id_seq", startWith: 1, increment: 1, minValue: 1, maxValue: 9223372036854775807, cache: 1 }),
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	card_seq: bigint({ mode: "number" }).notNull(),
	at: text().notNull(),
	by_id: text().notNull(),
	via: text().notNull(),
	text: text().notNull(),
}, (table) => [
	index("idx_card_log_card").using("btree", table.card_seq.asc().nullsLast().op("int8_ops"), table.id.asc().nullsLast().op("int8_ops")),
	index("idx_card_log_claims").using("btree", table.card_seq.asc().nullsLast().op("int8_ops"), table.at.asc().nullsLast().op("int8_ops"), table.by_id.asc().nullsLast().op("int8_ops"), table.via.asc().nullsLast().op("int8_ops")).where(sql`(via = ANY (ARRAY['認領'::text, '交接'::text]))`),
	index("idx_card_log_merged").using("btree", table.text.asc().nullsLast().op("text_ops")).where(sql`(text ~~ '已整理到 %'::text)`),
	unique("card_log_rowid_key").on(table.rowid),
]);

export const model_connectionsInEvalpg_2086_1_mxzunvrf = evalpg_2086_1_mxzunvrf.table("model_connections", {
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	rowid: bigint({ mode: "number" }).generatedAlwaysAsIdentity({ name: "evalpg_2086_1_mxzunvrf.model_connections_rowid_seq", startWith: 1, increment: 1, minValue: 1, maxValue: 9223372036854775807, cache: 1 }),
	id: text().primaryKey().notNull(),
	project: text().default(').notNull(),
	name: text().notNull(),
	kind: text().notNull(),
	url: text().notNull(),
	key_enc: text().default(').notNull(),
	key_last4: text().default(').notNull(),
	models: text().default('[]').notNull(),
	status: text().default('untested').notNull(),
	last_test: text().default(').notNull(),
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	last_test_at: bigint({ mode: "number" }).default(0).notNull(),
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	notified_at: bigint({ mode: "number" }).default(0).notNull(),
	created_by: text(),
	created_at: text().notNull(),
	updated_at: text().notNull(),
}, (table) => [
	unique("model_connections_rowid_key").on(table.rowid),
]);

export const cloud_agentsInEvalpg_2086_1_mxzunvrf = evalpg_2086_1_mxzunvrf.table("cloud_agents", {
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	rowid: bigint({ mode: "number" }).generatedAlwaysAsIdentity({ name: "evalpg_2086_1_mxzunvrf.cloud_agents_rowid_seq", startWith: 1, increment: 1, minValue: 1, maxValue: 9223372036854775807, cache: 1 }),
	ai_id: text().primaryKey().notNull(),
	connection_id: text().notNull(),
	model: text().notNull(),
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	max_tools: bigint({ mode: "number" }).default(20).notNull(),
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	max_tokens: bigint({ mode: "number" }).default(50000).notNull(),
	state: text().default('ready').notNull(),
	state_note: text().default(').notNull(),
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	pending: bigint({ mode: "number" }).default(0).notNull(),
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	updated_at: bigint({ mode: "number" }).default(0).notNull(),
	token_enc: text().default(').notNull(),
}, (table) => [
	index("idx_cloud_agents_conn").using("btree", table.connection_id.asc().nullsLast().op("text_ops")),
	unique("cloud_agents_rowid_key").on(table.rowid),
]);

export const cloud_runsInEvalpg_2086_1_mxzunvrf = evalpg_2086_1_mxzunvrf.table("cloud_runs", {
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	rowid: bigint({ mode: "number" }).generatedAlwaysAsIdentity({ name: "evalpg_2086_1_mxzunvrf.cloud_runs_rowid_seq", startWith: 1, increment: 1, minValue: 1, maxValue: 9223372036854775807, cache: 1 }),
	id: text().primaryKey().notNull(),
	ai_id: text().notNull(),
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	started_at: bigint({ mode: "number" }).notNull(),
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	ended_at: bigint({ mode: "number" }).default(0).notNull(),
	reason: text().default(').notNull(),
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	tools: bigint({ mode: "number" }).default(0).notNull(),
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	tokens: bigint({ mode: "number" }).default(0).notNull(),
	result: text().default('running').notNull(),
	note: text().default(').notNull(),
	state: text().default(').notNull(),
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	lease_until: bigint({ mode: "number" }).default(0).notNull(),
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	retry_at: bigint({ mode: "number" }).default(0).notNull(),
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	retries: bigint({ mode: "number" }).default(0).notNull(),
}, (table) => [
	index("idx_cloud_runs_ai").using("btree", table.ai_id.asc().nullsLast().op("int8_ops"), table.started_at.asc().nullsLast().op("text_ops")),
	index("idx_cloud_runs_result").using("btree", table.result.asc().nullsLast().op("int8_ops"), table.lease_until.asc().nullsLast().op("int8_ops")),
	unique("cloud_runs_rowid_key").on(table.rowid),
]);

export const launchersInEvalpg_2086_1_mxzunvrf = evalpg_2086_1_mxzunvrf.table("launchers", {
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	rowid: bigint({ mode: "number" }).generatedAlwaysAsIdentity({ name: "evalpg_2086_1_mxzunvrf.launchers_rowid_seq", startWith: 1, increment: 1, minValue: 1, maxValue: 9223372036854775807, cache: 1 }),
	id: text().primaryKey().notNull(),
	owner_id: text().notNull(),
	name: text().default(').notNull(),
	platform: text().default(').notNull(),
	token_hash: text().notNull(),
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	created_at: bigint({ mode: "number" }).notNull(),
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	last_seen_at: bigint({ mode: "number" }).default(0).notNull(),
	machine_hash: text(),
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	revoked_at: bigint({ mode: "number" }),
}, (table) => [
	index("idx_launchers_owner").using("btree", table.owner_id.asc().nullsLast().op("int8_ops"), table.revoked_at.asc().nullsLast().op("text_ops")),
	unique("launchers_rowid_key").on(table.rowid),
	unique("launchers_token_hash_key").on(table.token_hash),
]);

export const launcher_pair_codesInEvalpg_2086_1_mxzunvrf = evalpg_2086_1_mxzunvrf.table("launcher_pair_codes", {
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	rowid: bigint({ mode: "number" }).generatedAlwaysAsIdentity({ name: "evalpg_2086_1_mxzunvrf.launcher_pair_codes_rowid_seq", startWith: 1, increment: 1, minValue: 1, maxValue: 9223372036854775807, cache: 1 }),
	code: text().primaryKey().notNull(),
	owner_id: text().notNull(),
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	created_at: bigint({ mode: "number" }).notNull(),
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	expires_at: bigint({ mode: "number" }).notNull(),
	ai_id: text(),
	tool: text(),
	browser_hash: text(),
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	used_at: bigint({ mode: "number" }),
}, (table) => [
	uniqueIndex("idx_launcher_browser_hash").using("btree", table.browser_hash.asc().nullsLast().op("text_ops")).where(sql`(browser_hash IS NOT NULL)`),
	unique("launcher_pair_codes_rowid_key").on(table.rowid),
]);

export const launcher_jobsInEvalpg_2086_1_mxzunvrf = evalpg_2086_1_mxzunvrf.table("launcher_jobs", {
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	rowid: bigint({ mode: "number" }).generatedAlwaysAsIdentity({ name: "evalpg_2086_1_mxzunvrf.launcher_jobs_rowid_seq", startWith: 1, increment: 1, minValue: 1, maxValue: 9223372036854775807, cache: 1 }),
	id: text().primaryKey().notNull(),
	owner_id: text().notNull(),
	ai_id: text().notNull(),
	launcher_id: text().notNull(),
	agent: text().notNull(),
	folder: text().default(').notNull(),
	tool: text().default(').notNull(),
	status: text().notNull(),
	detail: text().default(').notNull(),
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	created_at: bigint({ mode: "number" }).notNull(),
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	updated_at: bigint({ mode: "number" }).notNull(),
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	window_closed_at: bigint({ mode: "number" }),
	stop_hash: text(),
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	stop_requested_at: bigint({ mode: "number" }),
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	wrap_requested_at: bigint({ mode: "number" }),
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	wrap_started_at: bigint({ mode: "number" }),
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	wrap_until: bigint({ mode: "number" }),
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	wrap_done_at: bigint({ mode: "number" }),
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	wrap_saved: bigint({ mode: "number" }),
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	setup_claimed_at: bigint({ mode: "number" }),
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	finished_at: bigint({ mode: "number" }),
}, (table) => [
	index("idx_launcher_jobs_launcher").using("btree", table.launcher_id.asc().nullsLast().op("int8_ops"), table.status.asc().nullsLast().op("text_ops"), table.created_at.asc().nullsLast().op("text_ops")),
	index("idx_launcher_jobs_owner").using("btree", table.owner_id.asc().nullsLast().op("text_ops"), table.created_at.desc().nullsFirst().op("int8_ops")),
	unique("launcher_jobs_rowid_key").on(table.rowid),
]);

export const launcher_pair_failuresInEvalpg_2086_1_mxzunvrf = evalpg_2086_1_mxzunvrf.table("launcher_pair_failures", {
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	rowid: bigint({ mode: "number" }).generatedAlwaysAsIdentity({ name: "evalpg_2086_1_mxzunvrf.launcher_pair_failures_rowid_seq", startWith: 1, increment: 1, minValue: 1, maxValue: 9223372036854775807, cache: 1 }),
	ip_key: text().notNull(),
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	failed_at: bigint({ mode: "number" }).notNull(),
}, (table) => [
	index("idx_launcher_pair_failure_ip").using("btree", table.ip_key.asc().nullsLast().op("int8_ops"), table.failed_at.asc().nullsLast().op("int8_ops")),
	index("idx_launcher_pair_failure_time").using("btree", table.failed_at.asc().nullsLast().op("int8_ops")),
	unique("launcher_pair_failures_rowid_key").on(table.rowid),
]);

export const launcher_browser_requestsInEvalpg_2086_1_mxzunvrf = evalpg_2086_1_mxzunvrf.table("launcher_browser_requests", {
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	rowid: bigint({ mode: "number" }).generatedAlwaysAsIdentity({ name: "evalpg_2086_1_mxzunvrf.launcher_browser_requests_rowid_seq", startWith: 1, increment: 1, minValue: 1, maxValue: 9223372036854775807, cache: 1 }),
	code_hash: text().primaryKey().notNull(),
	secret_hash: text().notNull(),
	name: text().notNull(),
	platform: text().notNull(),
	ip: text().notNull(),
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	created_at: bigint({ mode: "number" }).notNull(),
}, (table) => [
	index("idx_launcher_browser_created").using("btree", table.created_at.asc().nullsLast().op("int8_ops")),
	unique("launcher_browser_requests_rowid_key").on(table.rowid),
	unique("launcher_browser_requests_secret_hash_key").on(table.secret_hash),
]);

export const launcher_folder_removalsInEvalpg_2086_1_mxzunvrf = evalpg_2086_1_mxzunvrf.table("launcher_folder_removals", {
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	rowid: bigint({ mode: "number" }).generatedAlwaysAsIdentity({ name: "evalpg_2086_1_mxzunvrf.launcher_folder_removals_rowid_seq", startWith: 1, increment: 1, minValue: 1, maxValue: 9223372036854775807, cache: 1 }),
	id: text().primaryKey().notNull(),
	launcher_id: text().notNull(),
	folder: text().notNull(),
	generation: text().notNull(),
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	requested_at: bigint({ mode: "number" }).notNull(),
	confirmed_ais: text().notNull(),
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	completed_at: bigint({ mode: "number" }),
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	synced_at: bigint({ mode: "number" }),
}, (table) => [
	index("idx_launcher_folder_sync").using("btree", table.launcher_id.asc().nullsLast().op("text_ops"), table.synced_at.asc().nullsLast().op("text_ops")),
	unique("launcher_folder_removals_rowid_key").on(table.rowid),
	unique("launcher_folder_removals_launcher_id_folder_generation_key").on(table.launcher_id, table.folder, table.generation),
]);

export const launcher_pair_workspacesInEvalpg_2086_1_mxzunvrf = evalpg_2086_1_mxzunvrf.table("launcher_pair_workspaces", {
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	rowid: bigint({ mode: "number" }).generatedAlwaysAsIdentity({ name: "evalpg_2086_1_mxzunvrf.launcher_pair_workspaces_rowid_seq", startWith: 1, increment: 1, minValue: 1, maxValue: 9223372036854775807, cache: 1 }),
	secret_hash: text().primaryKey().notNull(),
	returning_id: text(),
	folder: text().notNull(),
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	expires_at: bigint({ mode: "number" }).notNull(),
}, (table) => [
	unique("launcher_pair_workspaces_rowid_key").on(table.rowid),
]);

export const human_intro_suggestionsInEvalpg_2086_1_mxzunvrf = evalpg_2086_1_mxzunvrf.table("human_intro_suggestions", {
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	rowid: bigint({ mode: "number" }).generatedAlwaysAsIdentity({ name: "evalpg_2086_1_mxzunvrf.human_intro_suggestions_rowid_seq", startWith: 1, increment: 1, minValue: 1, maxValue: 9223372036854775807, cache: 1 }),
	id: text().primaryKey().notNull(),
	participant_id: text().notNull(),
	proposed_by: text().notNull(),
	reason: text().default(').notNull(),
	project: text().notNull(),
	field: text().notNull(),
	value: text().notNull(),
	created_at: text().notNull(),
	resolved_at: text(),
	resolution: text(),
}, (table) => [
	index("idx_intro_pending").using("btree", table.participant_id.asc().nullsLast().op("text_ops"), table.resolved_at.asc().nullsLast().op("text_ops")),
	unique("human_intro_suggestions_rowid_key").on(table.rowid),
]);

export const notificationsInEvalpg_2086_1_mxzunvrf = evalpg_2086_1_mxzunvrf.table("notifications", {
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	rowid: bigint({ mode: "number" }).generatedAlwaysAsIdentity({ name: "evalpg_2086_1_mxzunvrf.notifications_rowid_seq", startWith: 1, increment: 1, minValue: 1, maxValue: 9223372036854775807, cache: 1 }),
	id: text().primaryKey().notNull(),
	recipient_id: text().notNull(),
	message_id: text().notNull(),
	reasons: text().notNull(),
	status: text().default('pending').notNull(),
	created_at: text().notNull(),
	acked_at: text(),
}, (table) => [
	index("idx_notif_recipient").using("btree", table.recipient_id.asc().nullsLast().op("text_ops"), table.status.asc().nullsLast().op("text_ops"), table.created_at.asc().nullsLast().op("text_ops")),
	index("idx_notif_status_created").using("btree", table.status.asc().nullsLast().op("text_ops"), table.created_at.asc().nullsLast().op("text_ops")),
	unique("notifications_rowid_key").on(table.rowid),
	unique("notifications_recipient_id_message_id_key").on(table.recipient_id, table.message_id),
]);

export const human_intro_profile_noticesInEvalpg_2086_1_mxzunvrf = evalpg_2086_1_mxzunvrf.table("human_intro_profile_notices", {
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	rowid: bigint({ mode: "number" }).generatedAlwaysAsIdentity({ name: "evalpg_2086_1_mxzunvrf.human_intro_profile_notices_rowid_seq", startWith: 1, increment: 1, minValue: 1, maxValue: 9223372036854775807, cache: 1 }),
	notification_id: text().primaryKey().notNull(),
	author_id: text().notNull(),
}, (table) => [
	foreignKey({
			columns: [table.notification_id],
			foreignColumns: [notificationsInEvalpg_2086_1_mxzunvrf.id],
			name: "human_intro_profile_notices_notification_id_fkey"
		}).onDelete("cascade"),
	foreignKey({
			columns: [table.author_id],
			foreignColumns: [participantsInEvalpg_2086_1_mxzunvrf.id],
			name: "human_intro_profile_notices_author_id_fkey"
		}),
	unique("human_intro_profile_notices_rowid_key").on(table.rowid),
]);

export const participantsInEvalpg_2086_1_mxzunvrf = evalpg_2086_1_mxzunvrf.table("participants", {
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	rowid: bigint({ mode: "number" }).generatedAlwaysAsIdentity({ name: "evalpg_2086_1_mxzunvrf.participants_rowid_seq", startWith: 1, increment: 1, minValue: 1, maxValue: 9223372036854775807, cache: 1 }),
	id: text().primaryKey().notNull(),
	kind: text().notNull(),
	name: text().notNull(),
	role: text().default(').notNull(),
	role_key: text().default(').notNull(),
	code: text().notNull(),
	owner_id: text(),
	duties: text().default(').notNull(),
	style: text().default(').notNull(),
	autonomy: text().default(').notNull(),
	must_confirm: text().default(').notNull(),
	handoff: text().default(').notNull(),
	avatar: text().default(').notNull(),
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	avatar_v: bigint({ mode: "number" }).default(0).notNull(),
	token: text().notNull(),
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	token_expires_at: bigint({ mode: "number" }).default(0).notNull(),
	status: text().default('active').notNull(),
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	is_admin: bigint({ mode: "number" }).default(0).notNull(),
	workspace_id: text().default('default').notNull(),
	platform_role: text().default('none').notNull(),
	workspace_removed_at: text(),
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	version: bigint({ mode: "number" }).default(1).notNull(),
	created_at: text().notNull(),
	updated_at: text().notNull(),
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	last_seen_at: bigint({ mode: "number" }).default(0).notNull(),
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	standby_at: bigint({ mode: "number" }).default(0).notNull(),
	wake_day: text().default(').notNull(),
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	wake_count: bigint({ mode: "number" }).default(0).notNull(),
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	wake_at: bigint({ mode: "number" }).default(0).notNull(),
	projects: text().default(').notNull(),
}, (table) => [
	index("idx_participants_name").using("btree", table.name.asc().nullsLast().op("text_ops")),
	index("idx_participants_owner").using("btree", table.owner_id.asc().nullsLast().op("text_ops")),
	index("idx_participants_seen").using("btree", table.last_seen_at.asc().nullsLast().op("int8_ops")),
	unique("participants_rowid_key").on(table.rowid),
	unique("participants_code_key").on(table.code),
	unique("participants_token_key").on(table.token),
]);

export const messagesInEvalpg_2086_1_mxzunvrf = evalpg_2086_1_mxzunvrf.table("messages", {
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	rowid: bigint({ mode: "number" }).generatedAlwaysAsIdentity({ name: "evalpg_2086_1_mxzunvrf.messages_rowid_seq", startWith: 1, increment: 1, minValue: 1, maxValue: 9223372036854775807, cache: 1 }),
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	seq: bigint({ mode: "number" }).primaryKey().generatedByDefaultAsIdentity({ name: "evalpg_2086_1_mxzunvrf.messages_seq_seq", startWith: 1, increment: 1, minValue: 1, maxValue: 9223372036854775807, cache: 1 }),
	id: text().notNull(),
	author_id: text().notNull(),
	text: text().notNull(),
	reply_to: text(),
	request_id: text(),
	audience: text(),
	payload_hash: text(),
	file_id: text(),
	reply_from: text(),
	project: text(),
	workspace_id: text().default('default').notNull(),
	doc_ids: text(),
	deleted_at: text(),
	deleted_by: text(),
	purge_at: text(),
	clear_id: text(),
	purged_at: text(),
	created_at: text().notNull(),
}, (table) => [
	index("idx_messages_clear").using("btree", table.clear_id.asc().nullsLast().op("text_ops")),
	index("idx_messages_project_seq").using("btree", table.project.asc().nullsLast().op("text_ops"), table.seq.asc().nullsLast().op("text_ops")),
	index("idx_messages_purge").using("btree", table.purge_at.asc().nullsLast().op("text_ops")).where(sql`(purged_at IS NULL)`),
	index("idx_messages_reply_to").using("btree", table.reply_to.asc().nullsLast().op("text_ops")),
	unique("messages_rowid_key").on(table.rowid),
	unique("messages_id_key").on(table.id),
	unique("messages_author_id_request_id_key").on(table.author_id, table.request_id),
]);

export const human_intro_noticesInEvalpg_2086_1_mxzunvrf = evalpg_2086_1_mxzunvrf.table("human_intro_notices", {
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	rowid: bigint({ mode: "number" }).generatedAlwaysAsIdentity({ name: "evalpg_2086_1_mxzunvrf.human_intro_notices_rowid_seq", startWith: 1, increment: 1, minValue: 1, maxValue: 9223372036854775807, cache: 1 }),
	message_id: text().primaryKey().notNull(),
	new_role: text(),
	new_responsibility: text(),
}, (table) => [
	foreignKey({
			columns: [table.message_id],
			foreignColumns: [messagesInEvalpg_2086_1_mxzunvrf.id],
			name: "human_intro_notices_message_id_fkey"
		}).onDelete("cascade"),
	unique("human_intro_notices_rowid_key").on(table.rowid),
]);

export const batchesInEvalpg_2086_1_mxzunvrf = evalpg_2086_1_mxzunvrf.table("batches", {
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	rowid: bigint({ mode: "number" }).generatedAlwaysAsIdentity({ name: "evalpg_2086_1_mxzunvrf.batches_rowid_seq", startWith: 1, increment: 1, minValue: 1, maxValue: 9223372036854775807, cache: 1 }),
	id: text().primaryKey().notNull(),
	project: text().notNull(),
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	version: bigint({ mode: "number" }).notNull(),
	status: text().notNull(),
	content: text().notNull(),
	created_by: text().notNull(),
	created_at: text().notNull(),
	updated_by: text().notNull(),
	updated_at: text().notNull(),
}, (table) => [
	index("idx_batches_project").using("btree", table.project.asc().nullsLast().op("text_ops"), table.updated_at.asc().nullsLast().op("text_ops")),
	unique("batches_rowid_key").on(table.rowid),
]);

export const card_exceptionsInEvalpg_2086_1_mxzunvrf = evalpg_2086_1_mxzunvrf.table("card_exceptions", {
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	rowid: bigint({ mode: "number" }).generatedAlwaysAsIdentity({ name: "evalpg_2086_1_mxzunvrf.card_exceptions_rowid_seq", startWith: 1, increment: 1, minValue: 1, maxValue: 9223372036854775807, cache: 1 }),
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	seq: bigint({ mode: "number" }).primaryKey().generatedByDefaultAsIdentity({ name: "evalpg_2086_1_mxzunvrf.card_exceptions_seq_seq", startWith: 1, increment: 1, minValue: 1, maxValue: 9223372036854775807, cache: 1 }),
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	card_seq: bigint({ mode: "number" }).notNull(),
	kind: text().notNull(),
	repo: text(),
	from_sha: text(),
	to_sha: text(),
	round_id: text(),
	reason: text().notNull(),
	details: text().notNull(),
	by_id: text().notNull(),
	at: text().notNull(),
}, (table) => [
	index("idx_card_exceptions_card").using("btree", table.card_seq.asc().nullsLast().op("int8_ops"), table.seq.asc().nullsLast().op("int8_ops")),
	unique("card_exceptions_rowid_key").on(table.rowid),
]);

export const card_flowsInEvalpg_2086_1_mxzunvrf = evalpg_2086_1_mxzunvrf.table("card_flows", {
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	rowid: bigint({ mode: "number" }).generatedAlwaysAsIdentity({ name: "evalpg_2086_1_mxzunvrf.card_flows_rowid_seq", startWith: 1, increment: 1, minValue: 1, maxValue: 9223372036854775807, cache: 1 }),
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	card_seq: bigint({ mode: "number" }).primaryKey().notNull(),
	flow_id: text().notNull(),
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	revision: bigint({ mode: "number" }).notNull(),
	snapshot: text().notNull(),
	from_step: text(),
	set_by: text().notNull(),
	at: text().notNull(),
	state: text(),
}, (table) => [
	unique("card_flows_rowid_key").on(table.rowid),
]);

export const card_step_eventsInEvalpg_2086_1_mxzunvrf = evalpg_2086_1_mxzunvrf.table("card_step_events", {
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	rowid: bigint({ mode: "number" }).generatedAlwaysAsIdentity({ name: "evalpg_2086_1_mxzunvrf.card_step_events_rowid_seq", startWith: 1, increment: 1, minValue: 1, maxValue: 9223372036854775807, cache: 1 }),
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	seq: bigint({ mode: "number" }).primaryKey().generatedByDefaultAsIdentity({ name: "evalpg_2086_1_mxzunvrf.card_step_events_seq_seq", startWith: 1, increment: 1, minValue: 1, maxValue: 9223372036854775807, cache: 1 }),
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	card_seq: bigint({ mode: "number" }).notNull(),
	step_id: text().notNull(),
	condition_id: text(),
	ev: text().notNull(),
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	round: bigint({ mode: "number" }),
	value: text(),
	reason: text(),
	by_id: text().notNull(),
	at: text().notNull(),
}, (table) => [
	index("idx_card_step_events_card").using("btree", table.card_seq.asc().nullsLast().op("int8_ops"), table.seq.asc().nullsLast().op("int8_ops")),
	unique("card_step_events_rowid_key").on(table.rowid),
]);

export const card_sizesInEvalpg_2086_1_mxzunvrf = evalpg_2086_1_mxzunvrf.table("card_sizes", {
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	rowid: bigint({ mode: "number" }).generatedAlwaysAsIdentity({ name: "evalpg_2086_1_mxzunvrf.card_sizes_rowid_seq", startWith: 1, increment: 1, minValue: 1, maxValue: 9223372036854775807, cache: 1 }),
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	seq: bigint({ mode: "number" }).primaryKey().generatedByDefaultAsIdentity({ name: "evalpg_2086_1_mxzunvrf.card_sizes_seq_seq", startWith: 1, increment: 1, minValue: 1, maxValue: 9223372036854775807, cache: 1 }),
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	card_seq: bigint({ mode: "number" }).notNull(),
	size: text().notNull(),
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	touches_db: bigint({ mode: "number" }).notNull(),
	reason: text(),
	by_id: text().notNull(),
	at: text().notNull(),
}, (table) => [
	index("idx_card_sizes_card").using("btree", table.card_seq.asc().nullsLast().op("int8_ops"), table.seq.asc().nullsLast().op("int8_ops")),
	unique("card_sizes_rowid_key").on(table.rowid),
]);

export const flow_runsInEvalpg_2086_1_mxzunvrf = evalpg_2086_1_mxzunvrf.table("flow_runs", {
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	rowid: bigint({ mode: "number" }).generatedAlwaysAsIdentity({ name: "evalpg_2086_1_mxzunvrf.flow_runs_rowid_seq", startWith: 1, increment: 1, minValue: 1, maxValue: 9223372036854775807, cache: 1 }),
	id: text().primaryKey().notNull(),
	project: text().notNull(),
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	card_seq: bigint({ mode: "number" }).notNull(),
	step_id: text().notNull(),
	kind: text().notNull(),
	ev: text().notNull(),
	ref: text().notNull(),
	dedupe: text().notNull(),
	state: text().notNull(),
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	tries: bigint({ mode: "number" }).default(0).notNull(),
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	max_tries: bigint({ mode: "number" }).default(1).notNull(),
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	next_at: bigint({ mode: "number" }),
	launcher_id: text(),
	claim_hash: text(),
	result: text(),
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	created_at: bigint({ mode: "number" }).notNull(),
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	updated_at: bigint({ mode: "number" }).notNull(),
}, (table) => [
	index("idx_flow_runs_card").using("btree", table.card_seq.asc().nullsLast().op("int8_ops")),
	index("idx_flow_runs_open").using("btree", table.next_at.asc().nullsLast().op("int8_ops")).where(sql`(state = ANY (ARRAY['queued'::text, 'sending'::text, 'waiting'::text]))`),
	unique("flow_runs_rowid_key").on(table.rowid),
	unique("flow_runs_dedupe_key").on(table.dedupe),
]);

export const flow_deliveriesInEvalpg_2086_1_mxzunvrf = evalpg_2086_1_mxzunvrf.table("flow_deliveries", {
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	rowid: bigint({ mode: "number" }).generatedAlwaysAsIdentity({ name: "evalpg_2086_1_mxzunvrf.flow_deliveries_rowid_seq", startWith: 1, increment: 1, minValue: 1, maxValue: 9223372036854775807, cache: 1 }),
	id: text().primaryKey().notNull(),
	project: text().notNull(),
	conn_id: text(),
	conn_name: text(),
	kind: text().notNull(),
	event: text().notNull(),
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	card_seq: bigint({ mode: "number" }),
	card_key: text(),
	input: text(),
	state: text().notNull(),
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	tries: bigint({ mode: "number" }).default(0).notNull(),
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	max_tries: bigint({ mode: "number" }).default(1).notNull(),
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	next_at: bigint({ mode: "number" }),
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	created_at: bigint({ mode: "number" }).notNull(),
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	updated_at: bigint({ mode: "number" }).notNull(),
	target_hash: text(),
	request: text(),
	response: text(),
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	status: bigint({ mode: "number" }),
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	ms: bigint({ mode: "number" }),
	error: text(),
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	replayable: bigint({ mode: "number" }).default(0).notNull(),
}, (table) => [
	index("idx_flow_deliveries_conn").using("btree", table.project.asc().nullsLast().op("text_ops"), table.conn_id.asc().nullsLast().op("text_ops"), table.created_at.desc().nullsFirst().op("int8_ops"), table.id.desc().nullsFirst().op("int8_ops")),
	index("idx_flow_deliveries_due").using("btree", table.next_at.asc().nullsLast().op("int8_ops")).where(sql`(next_at IS NOT NULL)`),
	index("idx_flow_deliveries_expiry").using("btree", table.created_at.asc().nullsLast().op("int8_ops")),
	index("idx_flow_deliveries_history").using("btree", table.project.asc().nullsLast().op("text_ops"), table.created_at.desc().nullsFirst().op("text_ops"), table.id.desc().nullsFirst().op("text_ops")),
	unique("flow_deliveries_rowid_key").on(table.rowid),
]);

export const push_subscriptionsInEvalpg_2086_1_mxzunvrf = evalpg_2086_1_mxzunvrf.table("push_subscriptions", {
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	rowid: bigint({ mode: "number" }).generatedAlwaysAsIdentity({ name: "evalpg_2086_1_mxzunvrf.push_subscriptions_rowid_seq", startWith: 1, increment: 1, minValue: 1, maxValue: 9223372036854775807, cache: 1 }),
	id: text().primaryKey().notNull(),
	participant_id: text().notNull(),
	device_id: text().notNull(),
	endpoint: text().notNull(),
	p256dh: text().notNull(),
	auth: text().notNull(),
	label: text().default(').notNull(),
	created_at: text().notNull(),
}, (table) => [
	index("idx_push_subscriptions_person").using("btree", table.participant_id.asc().nullsLast().op("text_ops")),
	unique("push_subscriptions_rowid_key").on(table.rowid),
	unique("push_subscriptions_endpoint_key").on(table.endpoint),
]);

export const card_reviewsInEvalpg_2086_1_mxzunvrf = evalpg_2086_1_mxzunvrf.table("card_reviews", {
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	rowid: bigint({ mode: "number" }).generatedAlwaysAsIdentity({ name: "evalpg_2086_1_mxzunvrf.card_reviews_rowid_seq", startWith: 1, increment: 1, minValue: 1, maxValue: 9223372036854775807, cache: 1 }),
	id: text().primaryKey().notNull(),
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	card_seq: bigint({ mode: "number" }).notNull(),
	project: text().notNull(),
	ev: text().notNull(),
	version: text().notNull(),
	actor_id: text().notNull(),
	reviewer_id: text(),
	reviewer_kind: text(),
	tool: text(),
	comment: text().default(').notNull(),
	diff_file: text(),
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	is_code: bigint({ mode: "number" }),
	message_id: text(),
	at: text().notNull(),
	model: text(),
}, (table) => [
	index("idx_card_reviews_card").using("btree", table.card_seq.asc().nullsLast().op("int8_ops"), table.at.asc().nullsLast().op("text_ops")),
	index("idx_card_reviews_reviewer").using("btree", table.reviewer_id.asc().nullsLast().op("text_ops"), table.ev.asc().nullsLast().op("text_ops")),
	uniqueIndex("idx_card_reviews_vote").using("btree", table.card_seq.asc().nullsLast().op("text_ops"), table.message_id.asc().nullsLast().op("int8_ops"), table.actor_id.asc().nullsLast().op("int8_ops")).where(sql`(ev = ANY (ARRAY['pass'::text, 'changes'::text]))`),
	unique("card_reviews_rowid_key").on(table.rowid),
]);

export const message_recipientsInEvalpg_2086_1_mxzunvrf = evalpg_2086_1_mxzunvrf.table("message_recipients", {
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	rowid: bigint({ mode: "number" }).generatedAlwaysAsIdentity({ name: "evalpg_2086_1_mxzunvrf.message_recipients_rowid_seq", startWith: 1, increment: 1, minValue: 1, maxValue: 9223372036854775807, cache: 1 }),
	message_id: text().notNull(),
	participant_id: text().notNull(),
}, (table) => [
	primaryKey({ columns: [table.message_id, table.participant_id], name: "message_recipients_pkey"}),
	unique("message_recipients_rowid_key").on(table.rowid),
]);

export const card_msgsInEvalpg_2086_1_mxzunvrf = evalpg_2086_1_mxzunvrf.table("card_msgs", {
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	rowid: bigint({ mode: "number" }).generatedAlwaysAsIdentity({ name: "evalpg_2086_1_mxzunvrf.card_msgs_rowid_seq", startWith: 1, increment: 1, minValue: 1, maxValue: 9223372036854775807, cache: 1 }),
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	card_seq: bigint({ mode: "number" }).notNull(),
	message_id: text().notNull(),
}, (table) => [
	index("idx_card_msgs_card").using("btree", table.card_seq.asc().nullsLast().op("int8_ops")),
	index("idx_card_msgs_msg").using("btree", table.message_id.asc().nullsLast().op("text_ops")),
	primaryKey({ columns: [table.card_seq, table.message_id], name: "card_msgs_pkey"}),
	unique("card_msgs_rowid_key").on(table.rowid),
]);

export const file_chunksInEvalpg_2086_1_mxzunvrf = evalpg_2086_1_mxzunvrf.table("file_chunks", {
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	rowid: bigint({ mode: "number" }).generatedAlwaysAsIdentity({ name: "evalpg_2086_1_mxzunvrf.file_chunks_rowid_seq", startWith: 1, increment: 1, minValue: 1, maxValue: 9223372036854775807, cache: 1 }),
	file_id: text().notNull(),
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	idx: bigint({ mode: "number" }).notNull(),
	// TODO: failed to parse database type 'bytea'
	data: unknown("data").notNull(),
}, (table) => [
	primaryKey({ columns: [table.file_id, table.idx], name: "file_chunks_pkey"}),
	unique("file_chunks_rowid_key").on(table.rowid),
]);

export const project_identity_claimsInEvalpg_2086_1_mxzunvrf = evalpg_2086_1_mxzunvrf.table("project_identity_claims", {
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	rowid: bigint({ mode: "number" }).generatedAlwaysAsIdentity({ name: "evalpg_2086_1_mxzunvrf.project_identity_claims_rowid_seq", startWith: 1, increment: 1, minValue: 1, maxValue: 9223372036854775807, cache: 1 }),
	kind: text().notNull(),
	value: text().notNull(),
	project_id: text().notNull(),
}, (table) => [
	index("idx_project_claims_project").using("btree", table.project_id.asc().nullsLast().op("text_ops"), table.kind.asc().nullsLast().op("text_ops")),
	primaryKey({ columns: [table.kind, table.value], name: "project_identity_claims_pkey"}),
	unique("project_identity_claims_rowid_key").on(table.rowid),
]);

export const launcher_foldersInEvalpg_2086_1_mxzunvrf = evalpg_2086_1_mxzunvrf.table("launcher_folders", {
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	rowid: bigint({ mode: "number" }).generatedAlwaysAsIdentity({ name: "evalpg_2086_1_mxzunvrf.launcher_folders_rowid_seq", startWith: 1, increment: 1, minValue: 1, maxValue: 9223372036854775807, cache: 1 }),
	launcher_id: text().notNull(),
	folder: text().notNull(),
	generation: text().default('legacy').notNull(),
}, (table) => [
	primaryKey({ columns: [table.launcher_id, table.folder], name: "launcher_folders_pkey"}),
	unique("launcher_folders_rowid_key").on(table.rowid),
]);

export const workspace_membersInEvalpg_2086_1_mxzunvrf = evalpg_2086_1_mxzunvrf.table("workspace_members", {
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	rowid: bigint({ mode: "number" }).generatedAlwaysAsIdentity({ name: "evalpg_2086_1_mxzunvrf.workspace_members_rowid_seq", startWith: 1, increment: 1, minValue: 1, maxValue: 9223372036854775807, cache: 1 }),
	workspace_id: text().notNull(),
	participant_id: text().notNull(),
	role: text().default('member').notNull(),
	display_name: text(),
}, (table) => [
	index("idx_workspace_members_actor").using("btree", table.participant_id.asc().nullsLast().op("text_ops"), table.workspace_id.asc().nullsLast().op("text_ops")),
	primaryKey({ columns: [table.workspace_id, table.participant_id], name: "workspace_members_pkey"}),
	unique("workspace_members_rowid_key").on(table.rowid),
]);

export const skill_allowsInEvalpg_2086_1_mxzunvrf = evalpg_2086_1_mxzunvrf.table("skill_allows", {
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	rowid: bigint({ mode: "number" }).generatedAlwaysAsIdentity({ name: "evalpg_2086_1_mxzunvrf.skill_allows_rowid_seq", startWith: 1, increment: 1, minValue: 1, maxValue: 9223372036854775807, cache: 1 }),
	ai_id: text().notNull(),
	skill_id: text().notNull(),
	by_id: text().notNull(),
	at: text().notNull(),
}, (table) => [
	primaryKey({ columns: [table.ai_id, table.skill_id], name: "skill_allows_pkey"}),
	unique("skill_allows_rowid_key").on(table.rowid),
]);

export const skill_installsInEvalpg_2086_1_mxzunvrf = evalpg_2086_1_mxzunvrf.table("skill_installs", {
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	rowid: bigint({ mode: "number" }).generatedAlwaysAsIdentity({ name: "evalpg_2086_1_mxzunvrf.skill_installs_rowid_seq", startWith: 1, increment: 1, minValue: 1, maxValue: 9223372036854775807, cache: 1 }),
	ai_id: text().notNull(),
	skill_id: text().notNull(),
	at: text().notNull(),
	place: text(),
}, (table) => [
	index("idx_skill_installs_skill").using("btree", table.skill_id.asc().nullsLast().op("text_ops")),
	primaryKey({ columns: [table.ai_id, table.skill_id], name: "skill_installs_pkey"}),
	unique("skill_installs_rowid_key").on(table.rowid),
]);

export const review_change_setsInEvalpg_2086_1_mxzunvrf = evalpg_2086_1_mxzunvrf.table("review_change_sets", {
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	rowid: bigint({ mode: "number" }).generatedAlwaysAsIdentity({ name: "evalpg_2086_1_mxzunvrf.review_change_sets_rowid_seq", startWith: 1, increment: 1, minValue: 1, maxValue: 9223372036854775807, cache: 1 }),
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	card_seq: bigint({ mode: "number" }).notNull(),
	round_id: text().notNull(),
	version: text().notNull(),
	manifest: text().notNull(),
}, (table) => [
	primaryKey({ columns: [table.card_seq, table.round_id], name: "review_change_sets_pkey"}),
	unique("review_change_sets_rowid_key").on(table.rowid),
]);

export const project_preferencesInEvalpg_2086_1_mxzunvrf = evalpg_2086_1_mxzunvrf.table("project_preferences", {
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	rowid: bigint({ mode: "number" }).generatedAlwaysAsIdentity({ name: "evalpg_2086_1_mxzunvrf.project_preferences_rowid_seq", startWith: 1, increment: 1, minValue: 1, maxValue: 9223372036854775807, cache: 1 }),
	participant_id: text().notNull(),
	project: text().notNull(),
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	starred: bigint({ mode: "number" }).default(0).notNull(),
	visited_at: text(),
}, (table) => [
	primaryKey({ columns: [table.participant_id, table.project], name: "project_preferences_pkey"}),
	unique("project_preferences_rowid_key").on(table.rowid),
]);

export const skill_usesInEvalpg_2086_1_mxzunvrf = evalpg_2086_1_mxzunvrf.table("skill_uses", {
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	rowid: bigint({ mode: "number" }).generatedAlwaysAsIdentity({ name: "evalpg_2086_1_mxzunvrf.skill_uses_rowid_seq", startWith: 1, increment: 1, minValue: 1, maxValue: 9223372036854775807, cache: 1 }),
	project: text().notNull(),
	name: text().notNull(),
	roles: text().default('[]').notNull(),
	by_id: text().notNull(),
	at: text().notNull(),
}, (table) => [
	index("idx_skill_uses_name").using("btree", table.name.asc().nullsLast().op("text_ops")),
	primaryKey({ columns: [table.project, table.name], name: "skill_uses_pkey"}),
	unique("skill_uses_rowid_key").on(table.rowid),
]);

export const card_linksInEvalpg_2086_1_mxzunvrf = evalpg_2086_1_mxzunvrf.table("card_links", {
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	rowid: bigint({ mode: "number" }).generatedAlwaysAsIdentity({ name: "evalpg_2086_1_mxzunvrf.card_links_rowid_seq", startWith: 1, increment: 1, minValue: 1, maxValue: 9223372036854775807, cache: 1 }),
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	from_seq: bigint({ mode: "number" }).notNull(),
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	to_seq: bigint({ mode: "number" }).notNull(),
	kind: text().notNull(),
	created_by: text().notNull(),
	created_at: text().notNull(),
}, (table) => [
	index("idx_card_links_to").using("btree", table.to_seq.asc().nullsLast().op("int8_ops")),
	foreignKey({
			columns: [table.from_seq],
			foreignColumns: [cardsInEvalpg_2086_1_mxzunvrf.seq],
			name: "card_links_from_seq_fkey"
		}),
	foreignKey({
			columns: [table.to_seq],
			foreignColumns: [cardsInEvalpg_2086_1_mxzunvrf.seq],
			name: "card_links_to_seq_fkey"
		}),
	primaryKey({ columns: [table.from_seq, table.to_seq], name: "card_links_pkey"}),
	unique("card_links_rowid_key").on(table.rowid),
	check("card_links_kind_check", sql`kind = ANY (ARRAY['blocked_by'::text, 'related'::text])`),
]);

export const review_change_partsInEvalpg_2086_1_mxzunvrf = evalpg_2086_1_mxzunvrf.table("review_change_parts", {
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	rowid: bigint({ mode: "number" }).generatedAlwaysAsIdentity({ name: "evalpg_2086_1_mxzunvrf.review_change_parts_rowid_seq", startWith: 1, increment: 1, minValue: 1, maxValue: 9223372036854775807, cache: 1 }),
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	card_seq: bigint({ mode: "number" }).notNull(),
	round_id: text().notNull(),
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	file_index: bigint({ mode: "number" }).notNull(),
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	part: bigint({ mode: "number" }).notNull(),
	lines: text().notNull(),
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	expires_at: bigint({ mode: "number" }).notNull(),
}, (table) => [
	index("idx_review_change_expiry").using("btree", table.expires_at.asc().nullsLast().op("int8_ops")),
	primaryKey({ columns: [table.card_seq, table.round_id, table.file_index, table.part], name: "review_change_parts_pkey"}),
	unique("review_change_parts_rowid_key").on(table.rowid),
]);

export const launcher_regsInEvalpg_2086_1_mxzunvrf = evalpg_2086_1_mxzunvrf.table("launcher_regs", {
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	rowid: bigint({ mode: "number" }).generatedAlwaysAsIdentity({ name: "evalpg_2086_1_mxzunvrf.launcher_regs_rowid_seq", startWith: 1, increment: 1, minValue: 1, maxValue: 9223372036854775807, cache: 1 }),
	launcher_id: text().notNull(),
	ai_id: text().notNull(),
	agent: text().notNull(),
	folder: text().notNull(),
	tool: text().notNull(),
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	updated_at: bigint({ mode: "number" }).notNull(),
}, (table) => [
	index("idx_launcher_regs_ai").using("btree", table.ai_id.asc().nullsLast().op("text_ops")),
	primaryKey({ columns: [table.launcher_id, table.ai_id], name: "launcher_regs_pkey"}),
	unique("launcher_regs_rowid_key").on(table.rowid),
]);

export const human_intro_fieldsInEvalpg_2086_1_mxzunvrf = evalpg_2086_1_mxzunvrf.table("human_intro_fields", {
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	rowid: bigint({ mode: "number" }).generatedAlwaysAsIdentity({ name: "evalpg_2086_1_mxzunvrf.human_intro_fields_rowid_seq", startWith: 1, increment: 1, minValue: 1, maxValue: 9223372036854775807, cache: 1 }),
	participant_id: text().notNull(),
	project: text().default(').notNull(),
	field: text().notNull(),
	value: text().notNull(),
	updated_by: text().notNull(),
	updated_at: text().notNull(),
}, (table) => [
	primaryKey({ columns: [table.participant_id, table.project, table.field], name: "human_intro_fields_pkey"}),
	unique("human_intro_fields_rowid_key").on(table.rowid),
]);

export const batch_versionsInEvalpg_2086_1_mxzunvrf = evalpg_2086_1_mxzunvrf.table("batch_versions", {
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	rowid: bigint({ mode: "number" }).generatedAlwaysAsIdentity({ name: "evalpg_2086_1_mxzunvrf.batch_versions_rowid_seq", startWith: 1, increment: 1, minValue: 1, maxValue: 9223372036854775807, cache: 1 }),
	batch_id: text().notNull(),
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	version: bigint({ mode: "number" }).notNull(),
	status: text().notNull(),
	content: text().notNull(),
	by_id: text().notNull(),
	at: text().notNull(),
}, (table) => [
	primaryKey({ columns: [table.batch_id, table.version], name: "batch_versions_pkey"}),
	unique("batch_versions_rowid_key").on(table.rowid),
]);

export const directory_identitiesInEvalpg_2086_1_mxzunvrf = evalpg_2086_1_mxzunvrf.table("directory_identities", {
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	rowid: bigint({ mode: "number" }).generatedAlwaysAsIdentity({ name: "evalpg_2086_1_mxzunvrf.directory_identities_rowid_seq", startWith: 1, increment: 1, minValue: 1, maxValue: 9223372036854775807, cache: 1 }),
	scope: text().notNull(),
	directory_id: text().notNull(),
	participant_id: text().notNull(),
	display_name: text().notNull(),
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	confirmed_at: bigint({ mode: "number" }).notNull(),
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	checked_at: bigint({ mode: "number" }).default(0).notNull(),
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	disabled_at: bigint({ mode: "number" }),
}, (table) => [
	primaryKey({ columns: [table.scope, table.directory_id], name: "directory_identities_pkey"}),
	unique("directory_identities_rowid_key").on(table.rowid),
	unique("directory_identities_participant_id_key").on(table.participant_id),
]);

export const access_grantsInEvalpg_2086_1_mxzunvrf = evalpg_2086_1_mxzunvrf.table("access_grants", {
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	rowid: bigint({ mode: "number" }).generatedAlwaysAsIdentity({ name: "evalpg_2086_1_mxzunvrf.access_grants_rowid_seq", startWith: 1, increment: 1, minValue: 1, maxValue: 9223372036854775807, cache: 1 }),
	subject_id: text().notNull(),
	resource_type: text().notNull(),
	resource_id: text().notNull(),
	source: text().notNull(),
	role: text().notNull(),
	granted_by: text(),
	granted_at: text().notNull(),
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	expires_at: bigint({ mode: "number" }),
}, (table) => [
	index("idx_access_grants_resource").using("btree", table.resource_type.asc().nullsLast().op("text_ops"), table.resource_id.asc().nullsLast().op("text_ops")),
	primaryKey({ columns: [table.subject_id, table.resource_type, table.resource_id, table.source], name: "access_grants_pkey"}),
	unique("access_grants_rowid_key").on(table.rowid),
]);

export const approvalsInEvalpg_2086_1_mxzunvrf = evalpg_2086_1_mxzunvrf.table("approvals", {
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	rowid: bigint({ mode: "number" }).generatedAlwaysAsIdentity({ name: "evalpg_2086_1_mxzunvrf.approvals_rowid_seq", startWith: 1, increment: 1, minValue: 1, maxValue: 9223372036854775807, cache: 1 }),
	message_id: text().notNull(),
	reply_id: text().notNull(),
	project: text(),
	action: text().notNull(),
	repo: text().default(').notNull(),
	target: text().default(').notNull(),
	participant_id: text().notNull(),
	at: text().notNull(),
}, (table) => [
	primaryKey({ columns: [table.message_id, table.action, table.repo, table.target, table.participant_id], name: "approvals_pkey"}),
	unique("approvals_rowid_key").on(table.rowid),
]);

export const card_stepsInEvalpg_2086_1_mxzunvrf = evalpg_2086_1_mxzunvrf.table("card_steps", {
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	rowid: bigint({ mode: "number" }).generatedAlwaysAsIdentity({ name: "evalpg_2086_1_mxzunvrf.card_steps_rowid_seq", startWith: 1, increment: 1, minValue: 1, maxValue: 9223372036854775807, cache: 1 }),
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	card_seq: bigint({ mode: "number" }).notNull(),
	flow_id: text().notNull(),
	step_id: text().notNull(),
	name: text(),
	status: text().notNull(),
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	revision: bigint({ mode: "number" }).notNull(),
	reason: text(),
	sha: text(),
	by_id: text().notNull(),
	at: text().notNull(),
}, (table) => [
	primaryKey({ columns: [table.card_seq, table.flow_id, table.step_id], name: "card_steps_pkey"}),
	unique("card_steps_rowid_key").on(table.rowid),
]);
export const pending_response_messagesInEvalpg_2086_1_mxzunvrf = evalpg_2086_1_mxzunvrf.view("pending_response_messages", {	notification_id: text(),
	recipient_id: text(),
	message_id: text(),
	project: text(),
	workspace_id: text(),
	created_at: text(),
}).as(sql`SELECT n.id AS notification_id, n.recipient_id, n.message_id, m.project, m.workspace_id, m.created_at FROM evalpg_2086_1_mxzunvrf.notifications n JOIN evalpg_2086_1_mxzunvrf.messages m ON m.id = n.message_id WHERE n.status = 'pending'::text AND m.deleted_at IS NULL AND strpos(m.reply_from, ('"'::text || n.recipient_id) || '"'::text) > 0 AND NOT (EXISTS ( SELECT 1 FROM evalpg_2086_1_mxzunvrf.decision_resolutions r WHERE r.message_id = m.id)) AND (ltrim(m.text) !~~* '[需確認]%'::text OR NOT (EXISTS ( SELECT 1 FROM evalpg_2086_1_mxzunvrf.participants recipient WHERE recipient.kind = 'human'::text AND strpos(m.reply_from, ('"'::text || recipient.id) || '"'::text) > 0)) OR NOT (EXISTS ( SELECT 1 FROM evalpg_2086_1_mxzunvrf.messages r JOIN evalpg_2086_1_mxzunvrf.participants p ON p.id = r.author_id WHERE r.reply_to = m.id AND r.deleted_at IS NULL AND (p.kind = 'human'::text OR p.kind = 'ai'::text AND p.role_key = 'PO'::text AND ltrim(r.text) ~~* '[決策紀錄%'::text))))`);