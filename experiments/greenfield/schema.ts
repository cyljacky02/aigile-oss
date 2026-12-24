// Drizzle schema of src/schema.sql (from the earlier evaluation, without the internal rowid where nothing reads it)
import { pgTable, pgView, unique, bigint, index, uniqueIndex, foreignKey, check, primaryKey, customType } from "drizzle-orm/pg-core"
import { sql } from "drizzle-orm";

// Drizzle has no collation API: https://github.com/drizzle-team/drizzle-orm/issues/638
const text = customType<{ data: string }>({ dataType: () => 'text COLLATE "C"' });
const nocase = customType<{ data: string }>({ dataType: () => 'text COLLATE nocase' });
const bytea = customType<{ data: Uint8Array }>({ dataType: () => 'bytea' });

export const schema_migrations = pgTable("schema_migrations", {
	name: text().primaryKey().notNull(),
	applied_at: text().notNull(),
}, (table) => [
]);

export const dms = pgTable("dms", {
	seq: bigint({ mode: "number" }).primaryKey().generatedByDefaultAsIdentity(),
	id: text().notNull(),
	human_id: text().notNull(),
	ai_id: text().notNull(),
	from_id: text().notNull(),
	text: text().notNull(),
	project: text(),
	request_id: text().notNull(),
	created_at: text().notNull(),
}, (table) => [
	index("idx_dms_pair").on(table.human_id, table.ai_id, table.seq),
	unique("dms_id_key").on(table.id),
	unique("dms_from_id_request_id_key").on(table.from_id, table.request_id),
]);

export const files = pgTable("files", {
	rowid: bigint({ mode: "number" }).generatedAlwaysAsIdentity(),
	id: text().primaryKey().notNull(),
	uploader_id: text().notNull(),
	workspace_id: text().default('default').notNull(),
	name: text().notNull(),
	ext: text().notNull(),
	mime: text().notNull(),
	size: bigint({ mode: "number" }).notNull(),
	sha256: text().notNull(),
	declared: bigint({ mode: "number" }).notNull(),
	message_id: text(),
	created_at: text().notNull(),
	expires_at: bigint({ mode: "number" }).notNull(),
	deleted_at: text(),
	deleted_by: text(),
}, (table) => [
	index("idx_files_active").on(table.deleted_at, table.expires_at),
	index("idx_files_message").on(table.message_id),
	unique("files_rowid_key").on(table.rowid),
]);

export const file_audit = pgTable("file_audit", {
	id: text().primaryKey().notNull(),
	file_id: text(),
	workspace_id: text().default('default').notNull(),
	action: text().notNull(),
	actor_id: text(),
	actor_kind: text(),
	at: text().notNull(),
	name: text(),
	size: bigint({ mode: "number" }),
	sha256: text(),
	declared: bigint({ mode: "number" }),
	detail: text(),
}, (table) => [
	index("idx_file_audit_at").on(table.at),
	index("idx_file_audit_workspace_at").on(table.workspace_id, table.at),
]);

export const avatar_proposals = pgTable("avatar_proposals", {
	id: text().primaryKey().notNull(),
	human_id: text().notNull(),
	ai_id: text().notNull(),
	dm_id: text(),
	mime: text(),
	data: bytea(),
	status: text().default('pending').notNull(),
	created_at: bigint({ mode: "number" }).notNull(),
	decided_at: bigint({ mode: "number" }),
}, (table) => [
	index("idx_avprop_status").on(table.status, table.created_at),
]);

export const avatars = pgTable("avatars", {
	participant_id: text().primaryKey().notNull(),
	mime: text().notNull(),
	data: bytea().notNull(),
	updated_at: text().notNull(),
}, (table) => [
]);

export const decision_resolutions = pgTable("decision_resolutions", {
	message_id: text().primaryKey().notNull(),
	resolved_by: text().notNull(),
	resolved_at: text().notNull(),
}, (table) => [
]);

export const cards = pgTable("cards", {
	seq: bigint({ mode: "number" }).primaryKey().generatedByDefaultAsIdentity(),
	uid: text().notNull(),
	type: text().default('工作').notNull(),
	title: text().notNull(),
	reason: text().default('').notNull(),
	owner_id: text(),
	status: text().default('待整理').notNull(),
	next: text().default('').notNull(),
	blocker: text().default('').notNull(),
	wait_for_id: text(),
	criteria: text().default('').notNull(),
	created_by: text().notNull(),
	request_id: text(),
	done_by: text(),
	done_at: text(),
	verified_by: text(),
	verified_at: text(),
	decider_id: text(),
	proposer_id: text(),
	question: text().default('').notNull(),
	recommendation: text().default('').notNull(),
	options: text().default('').notNull(),
	impact: text().default('').notNull(),
	after_next: text().default('').notNull(),
	decision_result: text(),
	decision_by: text(),
	decision_at: text(),
	decision_note: text().default('').notNull(),
	project: text().default('').notNull(),
	proj_no: bigint({ mode: "number" }),
	parent_seq: bigint({ mode: "number" }),
	is_release: bigint({ mode: "number" }).default(0).notNull(),
	release_card_seq: bigint({ mode: "number" }),
	status_id: bigint({ mode: "number" }),
	version: bigint({ mode: "number" }).default(1).notNull(),
	created_at: text().notNull(),
	updated_at: text().notNull(),
}, (table) => [
	index("idx_cards_parent").on(table.parent_seq),
	uniqueIndex("idx_cards_proj_no").on(table.project, table.proj_no),
	index("idx_cards_release").on(table.release_card_seq),
	index("idx_cards_release_project").on(table.project, table.is_release),
	uniqueIndex("idx_cards_request").on(table.created_by, table.request_id),
	index("idx_cards_status").on(table.status),
	index("idx_cards_updated").on(table.updated_at),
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
	unique("cards_uid_key").on(table.uid),
]);

export const suggestions = pgTable("suggestions", {
	id: bigint({ mode: "number" }).primaryKey().generatedByDefaultAsIdentity(),
	kind: text().notNull(),
	from_id: text().notNull(),
	card_seq: bigint({ mode: "number" }),
	payload: text().notNull(),
	basis_message_id: text(),
	why: text().default('').notNull(),
	request_id: text(),
	state: text().default('pending').notNull(),
	created_at: text().notNull(),
	resolved_by: text(),
	resolved_at: text(),
	result_card_seq: bigint({ mode: "number" }),
}, (table) => [
	uniqueIndex("idx_suggestions_request").on(table.from_id, table.request_id),
	index("idx_suggestions_state").on(table.state, table.id),
]);

export const ai_state = pgTable("ai_state", {
	participant_id: text().primaryKey().notNull(),
	state: text().notNull(),
	updated_at: text().notNull(),
}, (table) => [
]);

export const projects = pgTable("projects", {
	id: text().primaryKey().notNull(),
	name: text().notNull(),
	archived: bigint({ mode: "number" }).default(0).notNull(),
	created_by: text(),
	created_at: text().notNull(),
	workspace_id: text().default('default').notNull(),
	visibility: text().default('review').notNull(),
	board_revision: bigint({ mode: "number" }).default(0).notNull(),
	deleted_at: text(),
	deleted_by: text(),
	purge_at: text(),
	paused_ais: text(),
	purged_at: text(),
}, (table) => [
	index("idx_projects_purge_due").on(table.purge_at, table.id).where(sql`((deleted_at IS NOT NULL) AND (purged_at IS NULL))`),
	index("idx_projects_recovery").on(table.workspace_id, table.purge_at),
]);

export const project_statuses = pgTable("project_statuses", {
	id: bigint({ mode: "number" }).primaryKey().generatedByDefaultAsIdentity(),
	project: text().notNull(),
	name: text().notNull(),
	category: text().notNull(),
	position: bigint({ mode: "number" }).notNull(),
	color: text().notNull(),
}, (table) => [
	index("idx_project_statuses_order").on(table.project, table.position, table.id),
	unique("project_statuses_project_name_key").on(table.project, table.name),
]);

export const workspaces = pgTable("workspaces", {
	id: text().primaryKey().notNull(),
	name: text().default('').notNull(),
	create_projects: text().default('admins').notNull(),
	revision: bigint({ mode: "number" }).default(0).notNull(),
	delete_own_messages: text().default('members').notNull(),
	recovery_days: bigint({ mode: "number" }).default(30).notNull(),
	recovery_days_override: bigint({ mode: "number" }),
}, (table) => [
]);

export const audit_log = pgTable("audit_log", {
	seq: bigint({ mode: "number" }).primaryKey().generatedByDefaultAsIdentity(),
	workspace_id: text().notNull(),
	project: text(),
	actor_id: text(),
	actor_account_id: text(),
	action: text().notNull(),
	target_id: text(),
	detail: text().default('{}').notNull(),
	at: text().notNull(),
}, (table) => [
	index("idx_audit_project").on(table.project, table.seq),
	index("idx_audit_workspace").on(table.workspace_id, table.seq),
]);

export const project_creation_requests = pgTable("project_creation_requests", {
	id: text().primaryKey().notNull(),
	workspace_id: text().notNull(),
	requester_id: text().notNull(),
	request_id: text().notNull(),
	name: text().notNull(),
	reason: text().default('').notNull(),
	spec: text().notNull(),
	status: text().default('pending').notNull(),
	project_id: text(),
	decided_by: text(),
	decided_account_id: text(),
	decided_reason: text(),
	decided_at: text(),
	created_at: text().notNull(),
}, (table) => [
	index("idx_project_creation_inbox").on(table.workspace_id, table.status, table.created_at),
	uniqueIndex("idx_project_creation_open").on(table.workspace_id, table.requester_id, table.name).where(sql`(status = 'pending'::text)`),
	unique("project_creation_requests_workspace_id_requester_id_request_key").on(table.workspace_id, table.requester_id, table.request_id),
]);

export const project_templates = pgTable("project_templates", {
	id: text().primaryKey().notNull(),
	workspace_id: text().notNull(),
	name: text().notNull(),
	visibility: text().notNull(),
	statuses_json: text().notNull(),
	retired_at: text(),
}, (table) => [
	index("idx_project_templates_active").on(table.workspace_id, table.name, table.id).where(sql`(retired_at IS NULL)`),
]);

export const project_events = pgTable("project_events", {
	id: bigint({ mode: "number" }).primaryKey().generatedByDefaultAsIdentity(),
	project_id: text().notNull(),
	at: text().notNull(),
	actor_id: text(),
	text: text().notNull(),
}, (table) => [
	index("idx_project_events").on(table.project_id, table.id),
]);

export const app_settings = pgTable("app_settings", {
	key: text().primaryKey().notNull(),
	value: text().notNull(),
}, (table) => [
]);

export const devices = pgTable("devices", {
	reauth_at: bigint({ mode: "number" }),
	login_provider: text().default('local').notNull(),
	id: text().primaryKey().notNull(),
	participant_id: text().notNull(),
	token_hash: text().notNull(),
	label: text().default('').notNull(),
	created_at: bigint({ mode: "number" }).notNull(),
	last_used_at: bigint({ mode: "number" }).default(0).notNull(),
	expires_at: bigint({ mode: "number" }).notNull(),
	revoked_at: bigint({ mode: "number" }),
}, (table) => [
	index("idx_devices_participant").on(table.participant_id),
	unique("devices_token_hash_key").on(table.token_hash),
]);

export const invites = pgTable("invites", {
	id: text().primaryKey().notNull(),
	token_hash: text().notNull(),
	name: text().notNull(),
	role: text().default('').notNull(),
	projects: text().default('').notNull(),
	participant_id: text(),
	created_by: text().notNull(),
	created_at: bigint({ mode: "number" }).notNull(),
	expires_at: bigint({ mode: "number" }).notNull(),
	used_at: bigint({ mode: "number" }),
	used_by: text(),
	revoked_at: bigint({ mode: "number" }),
	workspace_id: text().default('default').notNull(),
	admission: text(),
}, (table) => [
	index("idx_invites_created").on(table.created_at),
	index("idx_invites_workspace_created").on(table.workspace_id, table.created_at),
	unique("invites_token_hash_key").on(table.token_hash),
]);

export const pair_codes = pgTable("pair_codes", {
	code: text().primaryKey().notNull(),
	participant_id: text().notNull(),
	created_at: bigint({ mode: "number" }).notNull(),
	expires_at: bigint({ mode: "number" }).notNull(),
	used_at: bigint({ mode: "number" }),
}, (table) => [
]);

export const credentials = pgTable("credentials", {
	participant_id: text().primaryKey().notNull(),
	username: text().notNull(),
	pwd_hash: text().notNull(),
	updated_at: bigint({ mode: "number" }).notNull(),
}, (table) => [
	unique("credentials_username_key").on(table.username),
]);

export const login_fails = pgTable("login_fails", {
	username: text().primaryKey().notNull(),
	count: bigint({ mode: "number" }).default(0).notNull(),
	last_at: bigint({ mode: "number" }).notNull(),
	locked_until: bigint({ mode: "number" }).default(0).notNull(),
}, (table) => [
]);

export const rescue_links = pgTable("rescue_links", {
	id: text().primaryKey().notNull(),
	token_hash: text().notNull(),
	participant_id: text().notNull(),
	created_by: text().default('').notNull(),
	created_at: bigint({ mode: "number" }).notNull(),
	expires_at: bigint({ mode: "number" }).notNull(),
	used_at: bigint({ mode: "number" }),
	used_device: text(),
}, (table) => [
	unique("rescue_links_token_hash_key").on(table.token_hash),
]);

export const account_notices = pgTable("account_notices", {
	id: text().primaryKey().notNull(),
	participant_id: text().notNull(),
	kind: text().notNull(),
	detail: text().default('').notNull(),
	created_at: bigint({ mode: "number" }).notNull(),
	read_at: bigint({ mode: "number" }),
}, (table) => [
	index("idx_account_notices").on(table.participant_id, table.created_at),
]);

export const skills = pgTable("skills", {
	id: text().primaryKey().notNull(),
	project: text().notNull(),
	name: text().notNull(),
	version: bigint({ mode: "number" }).notNull(),
	description: text().default('').notNull(),
	files: text().notNull(),
	sha256: text().notNull(),
	size: bigint({ mode: "number" }).notNull(),
	has_scripts: bigint({ mode: "number" }).default(0).notNull(),
	roles: text().default('[]').notNull(),
	status: text().notNull(),
	uploaded_by: text().notNull(),
	uploaded_at: text().notNull(),
	reviewed_by: text(),
	reviewed_at: text(),
	review_note: text(),
}, (table) => [
	index("idx_skills_status").on(table.status, table.project),
	uniqueIndex("idx_skills_version").on(table.project, table.name, table.version),
]);

export const skill_syncs = pgTable("skill_syncs", {
	ai_id: text().primaryKey().notNull(),
	requested_at: text(),
	requested_by: text(),
	started_at: text(),
	finished_at: text(),
	ok: bigint({ mode: "number" }),
	last_line: text(),
	tool: text(),
	setup_sha: text(),
}, (table) => [
]);

export const join_requests = pgTable("join_requests", {
	id: text().primaryKey().notNull(),
	project: text().notNull(),
	participant_id: text().notNull(),
	note: text().default('').notNull(),
	status: text().default('pending').notNull(),
	reason: text().default('').notNull(),
	role: text().default('').notNull(),
	read_only: bigint({ mode: "number" }).default(0).notNull(),
	decided_by: text(),
	decided_at: text(),
	created_at: text().notNull(),
}, (table) => [
	uniqueIndex("idx_join_pending").on(table.project, table.participant_id).where(sql`(status = 'pending'::text)`),
	index("idx_join_person").on(table.participant_id, table.created_at),
	index("idx_join_status").on(table.status, table.project),
]);

export const doc_folders = pgTable("doc_folders", {
	id: text().primaryKey().notNull(),
	project: text().notNull(),
	parent_id: text(),
	name: text().notNull(),
	created_by: text(),
	created_at: text().notNull(),
	deleted_at: text(),
	deleted_by: text(),
}, (table) => [
	index("idx_doc_folders").on(table.project, table.deleted_at),
]);

export const kb_chunks = pgTable("kb_chunks", {
	id: text().primaryKey().notNull(),
	project: text().notNull(),
	doc_id: text().notNull(),
	idx: bigint({ mode: "number" }).notNull(),
	section: text().default('').notNull(),
	content: text().notNull(),
	doc_sha256: text().notNull(),
	created_at: text().notNull(),
}, (table) => [
	index("idx_kb_chunks").on(table.project, table.doc_id, table.idx),
]);

export const kb_pages = pgTable("kb_pages", {
	id: text().primaryKey().notNull(),
	project: text().notNull(),
	kind: text().notNull(),
	title: text().notNull(),
	summary: text().default('').notNull(),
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
	update_card: bigint({ mode: "number" }),
	created_at: text().notNull(),
	updated_at: text().notNull(),
	deleted_at: text(),
	deleted_by: text(),
}, (table) => [
	index("idx_kb_pages").on(table.project, table.status, table.deleted_at),
]);

export const ai_models = pgTable("ai_models", {
	ai_id: text().primaryKey().notNull(),
	model: text().notNull(),
	via: text().notNull(),
	at: text().notNull(),
}, (table) => [
]);

export const project_descriptions = pgTable("project_descriptions", {
	project: text().primaryKey().notNull(),
	description: text().default('').notNull(),
}, (table) => [
]);

export const docs = pgTable("docs", {
	id: text().primaryKey().notNull(),
	project: text().notNull(),
	folder_id: text(),
	name: text().notNull(),
	ext: text().notNull(),
	mime: text().notNull(),
	size: bigint({ mode: "number" }).notNull(),
	sha256: text().notNull(),
	uploader_id: text().notNull(),
	created_at: text().notNull(),
	updated_at: text().notNull(),
	deleted_at: text(),
	deleted_by: text(),
	kb_status: text(),
	kb_chunks: bigint({ mode: "number" }).default(0).notNull(),
	kb_chars: bigint({ mode: "number" }).default(0).notNull(),
	kb_truncated: bigint({ mode: "number" }).default(0).notNull(),
	kb_at: text(),
	kb_org: text(),
	kb_card: bigint({ mode: "number" }),
	in_kb: bigint({ mode: "number" }).default(0).notNull(),
}, (table) => [
	index("idx_docs").on(table.project, table.deleted_at),
	index("idx_docs_name").on(table.project, table.name),
]);

export const card_attachments = pgTable("card_attachments", {
	doc_id: text().primaryKey().notNull(),
	card_seq: bigint({ mode: "number" }).notNull(),
	note_id: bigint({ mode: "number" }),
	human_only: bigint({ mode: "number" }).default(0).notNull(),
}, (table) => [
	index("idx_card_attachments_card").on(table.card_seq),
	foreignKey({
			columns: [table.doc_id],
			foreignColumns: [docs.id],
			name: "card_attachments_doc_id_fkey"
		}),
	foreignKey({
			columns: [table.card_seq],
			foreignColumns: [cards.seq],
			name: "card_attachments_card_seq_fkey"
		}),
	foreignKey({
			columns: [table.note_id],
			foreignColumns: [card_log.id],
			name: "card_attachments_note_id_fkey"
		}),
	check("card_attachments_human_only_check", sql`human_only = ANY (ARRAY[(0)::bigint, (1)::bigint])`),
]);

export const card_log = pgTable("card_log", {
	id: bigint({ mode: "number" }).primaryKey().generatedByDefaultAsIdentity(),
	card_seq: bigint({ mode: "number" }).notNull(),
	at: text().notNull(),
	by_id: text().notNull(),
	via: text().notNull(),
	text: text().notNull(),
}, (table) => [
	index("idx_card_log_card").on(table.card_seq, table.id),
	index("idx_card_log_claims").on(table.card_seq, table.at, table.by_id, table.via).where(sql`(via = ANY (ARRAY['認領'::text, '交接'::text]))`),
	index("idx_card_log_merged").on(table.text).where(sql`(text ~~ '已整理到 %'::text)`),
]);

export const model_connections = pgTable("model_connections", {
	id: text().primaryKey().notNull(),
	project: text().default('').notNull(),
	name: text().notNull(),
	kind: text().notNull(),
	url: text().notNull(),
	key_enc: text().default('').notNull(),
	key_last4: text().default('').notNull(),
	models: text().default('[]').notNull(),
	status: text().default('untested').notNull(),
	last_test: text().default('').notNull(),
	last_test_at: bigint({ mode: "number" }).default(0).notNull(),
	notified_at: bigint({ mode: "number" }).default(0).notNull(),
	created_by: text(),
	created_at: text().notNull(),
	updated_at: text().notNull(),
}, (table) => [
]);

export const cloud_agents = pgTable("cloud_agents", {
	ai_id: text().primaryKey().notNull(),
	connection_id: text().notNull(),
	model: text().notNull(),
	max_tools: bigint({ mode: "number" }).default(20).notNull(),
	max_tokens: bigint({ mode: "number" }).default(50000).notNull(),
	state: text().default('ready').notNull(),
	state_note: text().default('').notNull(),
	pending: bigint({ mode: "number" }).default(0).notNull(),
	updated_at: bigint({ mode: "number" }).default(0).notNull(),
	token_enc: text().default('').notNull(),
}, (table) => [
	index("idx_cloud_agents_conn").on(table.connection_id),
]);

export const cloud_runs = pgTable("cloud_runs", {
	id: text().primaryKey().notNull(),
	ai_id: text().notNull(),
	started_at: bigint({ mode: "number" }).notNull(),
	ended_at: bigint({ mode: "number" }).default(0).notNull(),
	reason: text().default('').notNull(),
	tools: bigint({ mode: "number" }).default(0).notNull(),
	tokens: bigint({ mode: "number" }).default(0).notNull(),
	result: text().default('running').notNull(),
	note: text().default('').notNull(),
	state: text().default('').notNull(),
	lease_until: bigint({ mode: "number" }).default(0).notNull(),
	retry_at: bigint({ mode: "number" }).default(0).notNull(),
	retries: bigint({ mode: "number" }).default(0).notNull(),
}, (table) => [
	index("idx_cloud_runs_ai").on(table.ai_id, table.started_at),
	index("idx_cloud_runs_result").on(table.result, table.lease_until),
]);

export const launchers = pgTable("launchers", {
	id: text().primaryKey().notNull(),
	owner_id: text().notNull(),
	name: text().default('').notNull(),
	platform: text().default('').notNull(),
	token_hash: text().notNull(),
	created_at: bigint({ mode: "number" }).notNull(),
	last_seen_at: bigint({ mode: "number" }).default(0).notNull(),
	machine_hash: text(),
	revoked_at: bigint({ mode: "number" }),
}, (table) => [
	index("idx_launchers_owner").on(table.owner_id, table.revoked_at),
	unique("launchers_token_hash_key").on(table.token_hash),
]);

export const launcher_pair_codes = pgTable("launcher_pair_codes", {
	code: text().primaryKey().notNull(),
	owner_id: text().notNull(),
	created_at: bigint({ mode: "number" }).notNull(),
	expires_at: bigint({ mode: "number" }).notNull(),
	ai_id: text(),
	tool: text(),
	browser_hash: text(),
	used_at: bigint({ mode: "number" }),
}, (table) => [
	uniqueIndex("idx_launcher_browser_hash").on(table.browser_hash).where(sql`(browser_hash IS NOT NULL)`),
]);

export const launcher_jobs = pgTable("launcher_jobs", {
	id: text().primaryKey().notNull(),
	owner_id: text().notNull(),
	ai_id: text().notNull(),
	launcher_id: text().notNull(),
	agent: text().notNull(),
	folder: text().default('').notNull(),
	tool: text().default('').notNull(),
	status: text().notNull(),
	detail: text().default('').notNull(),
	created_at: bigint({ mode: "number" }).notNull(),
	updated_at: bigint({ mode: "number" }).notNull(),
	window_closed_at: bigint({ mode: "number" }),
	stop_hash: text(),
	stop_requested_at: bigint({ mode: "number" }),
	wrap_requested_at: bigint({ mode: "number" }),
	wrap_started_at: bigint({ mode: "number" }),
	wrap_until: bigint({ mode: "number" }),
	wrap_done_at: bigint({ mode: "number" }),
	wrap_saved: bigint({ mode: "number" }),
	setup_claimed_at: bigint({ mode: "number" }),
	finished_at: bigint({ mode: "number" }),
}, (table) => [
	index("idx_launcher_jobs_launcher").on(table.launcher_id, table.status, table.created_at),
	index("idx_launcher_jobs_owner").on(table.owner_id, table.created_at.desc().nullsFirst()),
]);

export const launcher_pair_failures = pgTable("launcher_pair_failures", {
	ip_key: text().notNull(),
	failed_at: bigint({ mode: "number" }).notNull(),
}, (table) => [
	index("idx_launcher_pair_failure_ip").on(table.ip_key, table.failed_at),
	index("idx_launcher_pair_failure_time").on(table.failed_at),
]);

export const launcher_browser_requests = pgTable("launcher_browser_requests", {
	code_hash: text().primaryKey().notNull(),
	secret_hash: text().notNull(),
	name: text().notNull(),
	platform: text().notNull(),
	ip: text().notNull(),
	created_at: bigint({ mode: "number" }).notNull(),
}, (table) => [
	index("idx_launcher_browser_created").on(table.created_at),
	unique("launcher_browser_requests_secret_hash_key").on(table.secret_hash),
]);

export const launcher_folder_removals = pgTable("launcher_folder_removals", {
	id: text().primaryKey().notNull(),
	launcher_id: text().notNull(),
	folder: text().notNull(),
	generation: text().notNull(),
	requested_at: bigint({ mode: "number" }).notNull(),
	confirmed_ais: text().notNull(),
	completed_at: bigint({ mode: "number" }),
	synced_at: bigint({ mode: "number" }),
}, (table) => [
	index("idx_launcher_folder_sync").on(table.launcher_id, table.synced_at),
	unique("launcher_folder_removals_launcher_id_folder_generation_key").on(table.launcher_id, table.folder, table.generation),
]);

export const launcher_pair_workspaces = pgTable("launcher_pair_workspaces", {
	secret_hash: text().primaryKey().notNull(),
	returning_id: text(),
	folder: text().notNull(),
	expires_at: bigint({ mode: "number" }).notNull(),
}, (table) => [
]);

export const human_intro_suggestions = pgTable("human_intro_suggestions", {
	id: text().primaryKey().notNull(),
	participant_id: text().notNull(),
	proposed_by: text().notNull(),
	reason: text().default('').notNull(),
	project: text().notNull(),
	field: text().notNull(),
	value: text().notNull(),
	created_at: text().notNull(),
	resolved_at: text(),
	resolution: text(),
}, (table) => [
	index("idx_intro_pending").on(table.participant_id, table.resolved_at),
]);

export const notifications = pgTable("notifications", {
	rowid: bigint({ mode: "number" }).generatedAlwaysAsIdentity(),
	id: text().primaryKey().notNull(),
	recipient_id: text().notNull(),
	message_id: text().notNull(),
	reasons: text().notNull(),
	status: text().default('pending').notNull(),
	created_at: text().notNull(),
	acked_at: text(),
}, (table) => [
	index("idx_notif_recipient").on(table.recipient_id, table.status, table.created_at),
	index("idx_notif_status_created").on(table.status, table.created_at),
	unique("notifications_rowid_key").on(table.rowid),
	unique("notifications_recipient_id_message_id_key").on(table.recipient_id, table.message_id),
]);

export const human_intro_profile_notices = pgTable("human_intro_profile_notices", {
	notification_id: text().primaryKey().notNull(),
	author_id: text().notNull(),
}, (table) => [
	foreignKey({
			columns: [table.notification_id],
			foreignColumns: [notifications.id],
			name: "human_intro_profile_notices_notification_id_fkey"
		}).onDelete("cascade"),
	foreignKey({
			columns: [table.author_id],
			foreignColumns: [participants.id],
			name: "human_intro_profile_notices_author_id_fkey"
		}),
]);

export const participants = pgTable("participants", {
	rowid: bigint({ mode: "number" }).generatedAlwaysAsIdentity(),
	id: text().primaryKey().notNull(),
	kind: text().notNull(),
	name: nocase().notNull(),
	role: text().default('').notNull(),
	role_key: text().default('').notNull(),
	code: text().notNull(),
	owner_id: text(),
	duties: text().default('').notNull(),
	style: text().default('').notNull(),
	autonomy: text().default('').notNull(),
	must_confirm: text().default('').notNull(),
	handoff: text().default('').notNull(),
	avatar: text().default('').notNull(),
	avatar_v: bigint({ mode: "number" }).default(0).notNull(),
	token: text().notNull(),
	token_expires_at: bigint({ mode: "number" }).default(0).notNull(),
	status: text().default('active').notNull(),
	is_admin: bigint({ mode: "number" }).default(0).notNull(),
	workspace_id: text().default('default').notNull(),
	platform_role: text().default('none').notNull(),
	workspace_removed_at: text(),
	version: bigint({ mode: "number" }).default(1).notNull(),
	created_at: text().notNull(),
	updated_at: text().notNull(),
	last_seen_at: bigint({ mode: "number" }).default(0).notNull(),
	standby_at: bigint({ mode: "number" }).default(0).notNull(),
	wake_day: text().default('').notNull(),
	wake_count: bigint({ mode: "number" }).default(0).notNull(),
	wake_at: bigint({ mode: "number" }).default(0).notNull(),
	projects: text().default('').notNull(),
}, (table) => [
	index("idx_participants_name").on(table.name),
	index("idx_participants_owner").on(table.owner_id),
	index("idx_participants_seen").on(table.last_seen_at),
	unique("participants_rowid_key").on(table.rowid),
	unique("participants_code_key").on(table.code),
	unique("participants_token_key").on(table.token),
]);

export const messages = pgTable("messages", {
	seq: bigint({ mode: "number" }).primaryKey().generatedByDefaultAsIdentity(),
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
	index("idx_messages_clear").on(table.clear_id),
	index("idx_messages_project_seq").on(table.project, table.seq),
	index("idx_messages_purge").on(table.purge_at).where(sql`(purged_at IS NULL)`),
	index("idx_messages_reply_to").on(table.reply_to),
	unique("messages_id_key").on(table.id),
	unique("messages_author_id_request_id_key").on(table.author_id, table.request_id),
]);

export const human_intro_notices = pgTable("human_intro_notices", {
	message_id: text().primaryKey().notNull(),
	new_role: text(),
	new_responsibility: text(),
}, (table) => [
	foreignKey({
			columns: [table.message_id],
			foreignColumns: [messages.id],
			name: "human_intro_notices_message_id_fkey"
		}).onDelete("cascade"),
]);

export const batches = pgTable("batches", {
	id: text().primaryKey().notNull(),
	project: text().notNull(),
	version: bigint({ mode: "number" }).notNull(),
	status: text().notNull(),
	content: text().notNull(),
	created_by: text().notNull(),
	created_at: text().notNull(),
	updated_by: text().notNull(),
	updated_at: text().notNull(),
}, (table) => [
	index("idx_batches_project").on(table.project, table.updated_at),
]);

export const card_exceptions = pgTable("card_exceptions", {
	seq: bigint({ mode: "number" }).primaryKey().generatedByDefaultAsIdentity(),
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
	index("idx_card_exceptions_card").on(table.card_seq, table.seq),
]);

export const card_flows = pgTable("card_flows", {
	card_seq: bigint({ mode: "number" }).primaryKey().notNull(),
	flow_id: text().notNull(),
	revision: bigint({ mode: "number" }).notNull(),
	snapshot: text().notNull(),
	from_step: text(),
	set_by: text().notNull(),
	at: text().notNull(),
	state: text(),
}, (table) => [
]);

export const card_step_events = pgTable("card_step_events", {
	seq: bigint({ mode: "number" }).primaryKey().generatedByDefaultAsIdentity(),
	card_seq: bigint({ mode: "number" }).notNull(),
	step_id: text().notNull(),
	condition_id: text(),
	ev: text().notNull(),
	round: bigint({ mode: "number" }),
	value: text(),
	reason: text(),
	by_id: text().notNull(),
	at: text().notNull(),
}, (table) => [
	index("idx_card_step_events_card").on(table.card_seq, table.seq),
]);

export const card_sizes = pgTable("card_sizes", {
	seq: bigint({ mode: "number" }).primaryKey().generatedByDefaultAsIdentity(),
	card_seq: bigint({ mode: "number" }).notNull(),
	size: text().notNull(),
	touches_db: bigint({ mode: "number" }).notNull(),
	reason: text(),
	by_id: text().notNull(),
	at: text().notNull(),
}, (table) => [
	index("idx_card_sizes_card").on(table.card_seq, table.seq),
]);

export const flow_runs = pgTable("flow_runs", {
	id: text().primaryKey().notNull(),
	project: text().notNull(),
	card_seq: bigint({ mode: "number" }).notNull(),
	step_id: text().notNull(),
	kind: text().notNull(),
	ev: text().notNull(),
	ref: text().notNull(),
	dedupe: text().notNull(),
	state: text().notNull(),
	tries: bigint({ mode: "number" }).default(0).notNull(),
	max_tries: bigint({ mode: "number" }).default(1).notNull(),
	next_at: bigint({ mode: "number" }),
	launcher_id: text(),
	claim_hash: text(),
	result: text(),
	created_at: bigint({ mode: "number" }).notNull(),
	updated_at: bigint({ mode: "number" }).notNull(),
}, (table) => [
	index("idx_flow_runs_card").on(table.card_seq),
	index("idx_flow_runs_open").on(table.next_at).where(sql`(state = ANY (ARRAY['queued'::text, 'sending'::text, 'waiting'::text]))`),
	unique("flow_runs_dedupe_key").on(table.dedupe),
]);

export const flow_deliveries = pgTable("flow_deliveries", {
	id: text().primaryKey().notNull(),
	project: text().notNull(),
	conn_id: text(),
	conn_name: text(),
	kind: text().notNull(),
	event: text().notNull(),
	card_seq: bigint({ mode: "number" }),
	card_key: text(),
	input: text(),
	state: text().notNull(),
	tries: bigint({ mode: "number" }).default(0).notNull(),
	max_tries: bigint({ mode: "number" }).default(1).notNull(),
	next_at: bigint({ mode: "number" }),
	created_at: bigint({ mode: "number" }).notNull(),
	updated_at: bigint({ mode: "number" }).notNull(),
	target_hash: text(),
	request: text(),
	response: text(),
	status: bigint({ mode: "number" }),
	ms: bigint({ mode: "number" }),
	error: text(),
	replayable: bigint({ mode: "number" }).default(0).notNull(),
}, (table) => [
	index("idx_flow_deliveries_conn").on(table.project, table.conn_id, table.created_at.desc().nullsFirst(), table.id.desc().nullsFirst()),
	index("idx_flow_deliveries_due").on(table.next_at).where(sql`(next_at IS NOT NULL)`),
	index("idx_flow_deliveries_expiry").on(table.created_at),
	index("idx_flow_deliveries_history").on(table.project, table.created_at.desc().nullsFirst(), table.id.desc().nullsFirst()),
]);

export const push_subscriptions = pgTable("push_subscriptions", {
	id: text().primaryKey().notNull(),
	participant_id: text().notNull(),
	device_id: text().notNull(),
	endpoint: text().notNull(),
	p256dh: text().notNull(),
	auth: text().notNull(),
	label: text().default('').notNull(),
	created_at: text().notNull(),
}, (table) => [
	index("idx_push_subscriptions_person").on(table.participant_id),
	unique("push_subscriptions_endpoint_key").on(table.endpoint),
]);

export const card_reviews = pgTable("card_reviews", {
	id: text().primaryKey().notNull(),
	card_seq: bigint({ mode: "number" }).notNull(),
	project: text().notNull(),
	ev: text().notNull(),
	version: text().notNull(),
	actor_id: text().notNull(),
	reviewer_id: text(),
	reviewer_kind: text(),
	tool: text(),
	comment: text().default('').notNull(),
	diff_file: text(),
	is_code: bigint({ mode: "number" }),
	message_id: text(),
	at: text().notNull(),
	model: text(),
}, (table) => [
	index("idx_card_reviews_card").on(table.card_seq, table.at),
	index("idx_card_reviews_reviewer").on(table.reviewer_id, table.ev),
	uniqueIndex("idx_card_reviews_vote").on(table.card_seq, table.message_id, table.actor_id).where(sql`(ev = ANY (ARRAY['pass'::text, 'changes'::text]))`),
]);

export const message_recipients = pgTable("message_recipients", {
	message_id: text().notNull(),
	participant_id: text().notNull(),
}, (table) => [
	primaryKey({ columns: [table.message_id, table.participant_id], name: "message_recipients_pkey"}),
]);

export const card_msgs = pgTable("card_msgs", {
	rowid: bigint({ mode: "number" }).generatedAlwaysAsIdentity(),
	card_seq: bigint({ mode: "number" }).notNull(),
	message_id: text().notNull(),
}, (table) => [
	index("idx_card_msgs_card").on(table.card_seq),
	index("idx_card_msgs_msg").on(table.message_id),
	primaryKey({ columns: [table.card_seq, table.message_id], name: "card_msgs_pkey"}),
	unique("card_msgs_rowid_key").on(table.rowid),
]);

export const file_chunks = pgTable("file_chunks", {
	file_id: text().notNull(),
	idx: bigint({ mode: "number" }).notNull(),
	data: bytea().notNull(),
}, (table) => [
	primaryKey({ columns: [table.file_id, table.idx], name: "file_chunks_pkey"}),
]);

export const project_identity_claims = pgTable("project_identity_claims", {
	kind: text().notNull(),
	value: text().notNull(),
	project_id: text().notNull(),
}, (table) => [
	index("idx_project_claims_project").on(table.project_id, table.kind),
	primaryKey({ columns: [table.kind, table.value], name: "project_identity_claims_pkey"}),
]);

export const launcher_folders = pgTable("launcher_folders", {
	launcher_id: text().notNull(),
	folder: text().notNull(),
	generation: text().default('legacy').notNull(),
}, (table) => [
	primaryKey({ columns: [table.launcher_id, table.folder], name: "launcher_folders_pkey"}),
]);

export const workspace_members = pgTable("workspace_members", {
	workspace_id: text().notNull(),
	participant_id: text().notNull(),
	role: text().default('member').notNull(),
	display_name: text(),
}, (table) => [
	index("idx_workspace_members_actor").on(table.participant_id, table.workspace_id),
	primaryKey({ columns: [table.workspace_id, table.participant_id], name: "workspace_members_pkey"}),
]);

export const skill_allows = pgTable("skill_allows", {
	ai_id: text().notNull(),
	skill_id: text().notNull(),
	by_id: text().notNull(),
	at: text().notNull(),
}, (table) => [
	primaryKey({ columns: [table.ai_id, table.skill_id], name: "skill_allows_pkey"}),
]);

export const skill_installs = pgTable("skill_installs", {
	ai_id: text().notNull(),
	skill_id: text().notNull(),
	at: text().notNull(),
	place: text(),
}, (table) => [
	index("idx_skill_installs_skill").on(table.skill_id),
	primaryKey({ columns: [table.ai_id, table.skill_id], name: "skill_installs_pkey"}),
]);

export const review_change_sets = pgTable("review_change_sets", {
	card_seq: bigint({ mode: "number" }).notNull(),
	round_id: text().notNull(),
	version: text().notNull(),
	manifest: text().notNull(),
}, (table) => [
	primaryKey({ columns: [table.card_seq, table.round_id], name: "review_change_sets_pkey"}),
]);

export const project_preferences = pgTable("project_preferences", {
	participant_id: text().notNull(),
	project: text().notNull(),
	starred: bigint({ mode: "number" }).default(0).notNull(),
	visited_at: text(),
}, (table) => [
	primaryKey({ columns: [table.participant_id, table.project], name: "project_preferences_pkey"}),
]);

export const skill_uses = pgTable("skill_uses", {
	project: text().notNull(),
	name: text().notNull(),
	roles: text().default('[]').notNull(),
	by_id: text().notNull(),
	at: text().notNull(),
}, (table) => [
	index("idx_skill_uses_name").on(table.name),
	primaryKey({ columns: [table.project, table.name], name: "skill_uses_pkey"}),
]);

export const card_links = pgTable("card_links", {
	from_seq: bigint({ mode: "number" }).notNull(),
	to_seq: bigint({ mode: "number" }).notNull(),
	kind: text().notNull(),
	created_by: text().notNull(),
	created_at: text().notNull(),
}, (table) => [
	index("idx_card_links_to").on(table.to_seq),
	foreignKey({
			columns: [table.from_seq],
			foreignColumns: [cards.seq],
			name: "card_links_from_seq_fkey"
		}),
	foreignKey({
			columns: [table.to_seq],
			foreignColumns: [cards.seq],
			name: "card_links_to_seq_fkey"
		}),
	primaryKey({ columns: [table.from_seq, table.to_seq], name: "card_links_pkey"}),
	check("card_links_kind_check", sql`kind = ANY (ARRAY['blocked_by'::text, 'related'::text])`),
]);

export const review_change_parts = pgTable("review_change_parts", {
	card_seq: bigint({ mode: "number" }).notNull(),
	round_id: text().notNull(),
	file_index: bigint({ mode: "number" }).notNull(),
	part: bigint({ mode: "number" }).notNull(),
	lines: text().notNull(),
	expires_at: bigint({ mode: "number" }).notNull(),
}, (table) => [
	index("idx_review_change_expiry").on(table.expires_at),
	primaryKey({ columns: [table.card_seq, table.round_id, table.file_index, table.part], name: "review_change_parts_pkey"}),
]);

export const launcher_regs = pgTable("launcher_regs", {
	launcher_id: text().notNull(),
	ai_id: text().notNull(),
	agent: text().notNull(),
	folder: text().notNull(),
	tool: text().notNull(),
	updated_at: bigint({ mode: "number" }).notNull(),
}, (table) => [
	index("idx_launcher_regs_ai").on(table.ai_id),
	primaryKey({ columns: [table.launcher_id, table.ai_id], name: "launcher_regs_pkey"}),
]);

export const human_intro_fields = pgTable("human_intro_fields", {
	participant_id: text().notNull(),
	project: text().default('').notNull(),
	field: text().notNull(),
	value: text().notNull(),
	updated_by: text().notNull(),
	updated_at: text().notNull(),
}, (table) => [
	primaryKey({ columns: [table.participant_id, table.project, table.field], name: "human_intro_fields_pkey"}),
]);

export const batch_versions = pgTable("batch_versions", {
	batch_id: text().notNull(),
	version: bigint({ mode: "number" }).notNull(),
	status: text().notNull(),
	content: text().notNull(),
	by_id: text().notNull(),
	at: text().notNull(),
}, (table) => [
	primaryKey({ columns: [table.batch_id, table.version], name: "batch_versions_pkey"}),
]);

export const directory_identities = pgTable("directory_identities", {
	scope: text().notNull(),
	directory_id: text().notNull(),
	participant_id: text().notNull(),
	display_name: text().notNull(),
	confirmed_at: bigint({ mode: "number" }).notNull(),
	checked_at: bigint({ mode: "number" }).default(0).notNull(),
	disabled_at: bigint({ mode: "number" }),
}, (table) => [
	primaryKey({ columns: [table.scope, table.directory_id], name: "directory_identities_pkey"}),
	unique("directory_identities_participant_id_key").on(table.participant_id),
]);

export const access_grants = pgTable("access_grants", {
	subject_id: text().notNull(),
	resource_type: text().notNull(),
	resource_id: text().notNull(),
	source: text().notNull(),
	role: text().notNull(),
	granted_by: text(),
	granted_at: text().notNull(),
	expires_at: bigint({ mode: "number" }),
}, (table) => [
	index("idx_access_grants_resource").on(table.resource_type, table.resource_id),
	primaryKey({ columns: [table.subject_id, table.resource_type, table.resource_id, table.source], name: "access_grants_pkey"}),
]);

export const approvals = pgTable("approvals", {
	message_id: text().notNull(),
	reply_id: text().notNull(),
	project: text(),
	action: text().notNull(),
	repo: text().default('').notNull(),
	target: text().default('').notNull(),
	participant_id: text().notNull(),
	at: text().notNull(),
}, (table) => [
	primaryKey({ columns: [table.message_id, table.action, table.repo, table.target, table.participant_id], name: "approvals_pkey"}),
]);

export const card_steps = pgTable("card_steps", {
	card_seq: bigint({ mode: "number" }).notNull(),
	flow_id: text().notNull(),
	step_id: text().notNull(),
	name: text(),
	status: text().notNull(),
	revision: bigint({ mode: "number" }).notNull(),
	reason: text(),
	sha: text(),
	by_id: text().notNull(),
	at: text().notNull(),
}, (table) => [
	primaryKey({ columns: [table.card_seq, table.flow_id, table.step_id], name: "card_steps_pkey"}),
]);

export const pending_response_messages = pgView("pending_response_messages", {	notification_id: text(),
	recipient_id: text(),
	message_id: text(),
	project: text(),
	workspace_id: text(),
	created_at: text(),
}).as(sql`SELECT n.id AS notification_id, n.recipient_id, n.message_id, m.project, m.workspace_id, m.created_at FROM notifications n JOIN messages m ON m.id = n.message_id WHERE n.status = 'pending'::text AND m.deleted_at IS NULL AND strpos(m.reply_from, ('"'::text || n.recipient_id) || '"'::text) > 0 AND NOT (EXISTS ( SELECT 1 FROM decision_resolutions r WHERE r.message_id = m.id)) AND (ltrim(m.text) !~~* '[需確認]%'::text OR NOT (EXISTS ( SELECT 1 FROM participants recipient WHERE recipient.kind = 'human'::text AND strpos(m.reply_from, ('"'::text || recipient.id) || '"'::text) > 0)) OR NOT (EXISTS ( SELECT 1 FROM messages r JOIN participants p ON p.id = r.author_id WHERE r.reply_to = m.id AND r.deleted_at IS NULL AND (p.kind = 'human'::text OR p.kind = 'ai'::text AND p.role_key = 'PO'::text AND ltrim(r.text) ~~* '[決策紀錄%'::text))))`);