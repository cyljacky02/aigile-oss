import { pgSchema, pgTable, bigint, text, customType, index, uniqueIndex, foreignKey, primaryKey, unique, check } from "drizzle-orm/pg-core"
import { sql } from "drizzle-orm"

export const evalpg_2086_2_mxzuo0jn = pgSchema("evalpg_2086_2_mxzuo0jn");


export const access_grantsInEvalpg_2086_2_mxzuo0jn = evalpg_2086_2_mxzuo0jn.table("access_grants", {
	rowid: bigint({ mode: 'number' }).generatedAlwaysAsIdentity(),
	subject_id: text().notNull(),
	resource_type: text().notNull(),
	resource_id: text().notNull(),
	source: text().notNull(),
	role: text().notNull(),
	granted_by: text(),
	granted_at: text().notNull(),
	expires_at: bigint({ mode: 'number' }),
}, (table) => [
	primaryKey({ columns: [table.subject_id, table.resource_type, table.resource_id, table.source], name: "access_grants_pkey"}),
	index("idx_access_grants_resource").using("btree", table.resource_type.asc().nullsLast(), table.resource_id.asc().nullsLast()),
	unique("access_grants_rowid_key").on(table.rowid),]);

export const account_noticesInEvalpg_2086_2_mxzuo0jn = evalpg_2086_2_mxzuo0jn.table("account_notices", {
	rowid: bigint({ mode: 'number' }).generatedAlwaysAsIdentity(),
	id: text().primaryKey(),
	participant_id: text().notNull(),
	kind: text().notNull(),
	detail: text().default("").notNull(),
	created_at: bigint({ mode: 'number' }).notNull(),
	read_at: bigint({ mode: 'number' }),
}, (table) => [
	index("idx_account_notices").using("btree", table.participant_id.asc().nullsLast(), table.created_at.asc().nullsLast()),
	unique("account_notices_rowid_key").on(table.rowid),]);

export const ai_modelsInEvalpg_2086_2_mxzuo0jn = evalpg_2086_2_mxzuo0jn.table("ai_models", {
	rowid: bigint({ mode: 'number' }).generatedAlwaysAsIdentity(),
	ai_id: text().primaryKey(),
	model: text().notNull(),
	via: text().notNull(),
	at: text().notNull(),
}, (table) => [
	unique("ai_models_rowid_key").on(table.rowid),]);

export const ai_stateInEvalpg_2086_2_mxzuo0jn = evalpg_2086_2_mxzuo0jn.table("ai_state", {
	rowid: bigint({ mode: 'number' }).generatedAlwaysAsIdentity(),
	participant_id: text().primaryKey(),
	state: text().notNull(),
	updated_at: text().notNull(),
}, (table) => [
	unique("ai_state_rowid_key").on(table.rowid),]);

export const app_settingsInEvalpg_2086_2_mxzuo0jn = evalpg_2086_2_mxzuo0jn.table("app_settings", {
	rowid: bigint({ mode: 'number' }).generatedAlwaysAsIdentity(),
	key: text().primaryKey(),
	value: text().notNull(),
}, (table) => [
	unique("app_settings_rowid_key").on(table.rowid),]);

export const approvalsInEvalpg_2086_2_mxzuo0jn = evalpg_2086_2_mxzuo0jn.table("approvals", {
	rowid: bigint({ mode: 'number' }).generatedAlwaysAsIdentity(),
	message_id: text().notNull(),
	reply_id: text().notNull(),
	project: text(),
	action: text().notNull(),
	repo: text().default("").notNull(),
	target: text().default("").notNull(),
	participant_id: text().notNull(),
	at: text().notNull(),
}, (table) => [
	primaryKey({ columns: [table.message_id, table.action, table.repo, table.target, table.participant_id], name: "approvals_pkey"}),
	unique("approvals_rowid_key").on(table.rowid),]);

export const audit_logInEvalpg_2086_2_mxzuo0jn = evalpg_2086_2_mxzuo0jn.table("audit_log", {
	rowid: bigint({ mode: 'number' }).generatedAlwaysAsIdentity(),
	seq: bigint({ mode: 'number' }).primaryKey().generatedByDefaultAsIdentity(),
	workspace_id: text().notNull(),
	project: text(),
	actor_id: text(),
	actor_account_id: text(),
	action: text().notNull(),
	target_id: text(),
	detail: text().default("{}").notNull(),
	at: text().notNull(),
}, (table) => [
	index("idx_audit_project").using("btree", table.project.asc().nullsLast(), table.seq.asc().nullsLast()),
	index("idx_audit_workspace").using("btree", table.workspace_id.asc().nullsLast(), table.seq.asc().nullsLast()),
	unique("audit_log_rowid_key").on(table.rowid),]);

export const avatar_proposalsInEvalpg_2086_2_mxzuo0jn = evalpg_2086_2_mxzuo0jn.table("avatar_proposals", {
	rowid: bigint({ mode: 'number' }).generatedAlwaysAsIdentity(),
	id: text().primaryKey(),
	human_id: text().notNull(),
	ai_id: text().notNull(),
	dm_id: text(),
	mime: text(),
	data: customType({ dataType: () => 'bytea' })(),
	status: text().default("pending").notNull(),
	created_at: bigint({ mode: 'number' }).notNull(),
	decided_at: bigint({ mode: 'number' }),
}, (table) => [
	index("idx_avprop_status").using("btree", table.status.asc().nullsLast(), table.created_at.asc().nullsLast()),
	unique("avatar_proposals_rowid_key").on(table.rowid),]);

export const avatarsInEvalpg_2086_2_mxzuo0jn = evalpg_2086_2_mxzuo0jn.table("avatars", {
	rowid: bigint({ mode: 'number' }).generatedAlwaysAsIdentity(),
	participant_id: text().primaryKey(),
	mime: text().notNull(),
	data: customType({ dataType: () => 'bytea' })().notNull(),
	updated_at: text().notNull(),
}, (table) => [
	unique("avatars_rowid_key").on(table.rowid),]);

export const batch_versionsInEvalpg_2086_2_mxzuo0jn = evalpg_2086_2_mxzuo0jn.table("batch_versions", {
	rowid: bigint({ mode: 'number' }).generatedAlwaysAsIdentity(),
	batch_id: text().notNull(),
	version: bigint({ mode: 'number' }).notNull(),
	status: text().notNull(),
	content: text().notNull(),
	by_id: text().notNull(),
	at: text().notNull(),
}, (table) => [
	primaryKey({ columns: [table.batch_id, table.version], name: "batch_versions_pkey"}),
	unique("batch_versions_rowid_key").on(table.rowid),]);

export const batchesInEvalpg_2086_2_mxzuo0jn = evalpg_2086_2_mxzuo0jn.table("batches", {
	rowid: bigint({ mode: 'number' }).generatedAlwaysAsIdentity(),
	id: text().primaryKey(),
	project: text().notNull(),
	version: bigint({ mode: 'number' }).notNull(),
	status: text().notNull(),
	content: text().notNull(),
	created_by: text().notNull(),
	created_at: text().notNull(),
	updated_by: text().notNull(),
	updated_at: text().notNull(),
}, (table) => [
	index("idx_batches_project").using("btree", table.project.asc().nullsLast(), table.updated_at.asc().nullsLast()),
	unique("batches_rowid_key").on(table.rowid),]);

export const card_attachmentsInEvalpg_2086_2_mxzuo0jn = evalpg_2086_2_mxzuo0jn.table("card_attachments", {
	rowid: bigint({ mode: 'number' }).generatedAlwaysAsIdentity(),
	doc_id: text().primaryKey(),
	card_seq: bigint({ mode: 'number' }).notNull(),
	note_id: bigint({ mode: 'number' }),
	human_only: bigint({ mode: 'number' }).default(0).notNull(),
}, (table) => [
	foreignKey({
		columns: [table.card_seq],
		foreignColumns: [cardsInEvalpg_2086_2_mxzuo0jn.seq],
		name: "card_attachments_card_seq_fkey"
	}),
	foreignKey({
		columns: [table.doc_id],
		foreignColumns: [docsInEvalpg_2086_2_mxzuo0jn.id],
		name: "card_attachments_doc_id_fkey"
	}),
	foreignKey({
		columns: [table.note_id],
		foreignColumns: [card_logInEvalpg_2086_2_mxzuo0jn.id],
		name: "card_attachments_note_id_fkey"
	}),
	index("idx_card_attachments_card").using("btree", table.card_seq.asc().nullsLast()),
	unique("card_attachments_rowid_key").on(table.rowid),check("card_attachments_human_only_check", sql`(human_only = ANY (ARRAY[(0)::bigint, (1)::bigint]))`),]);

export const card_exceptionsInEvalpg_2086_2_mxzuo0jn = evalpg_2086_2_mxzuo0jn.table("card_exceptions", {
	rowid: bigint({ mode: 'number' }).generatedAlwaysAsIdentity(),
	seq: bigint({ mode: 'number' }).primaryKey().generatedByDefaultAsIdentity(),
	card_seq: bigint({ mode: 'number' }).notNull(),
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
	index("idx_card_exceptions_card").using("btree", table.card_seq.asc().nullsLast(), table.seq.asc().nullsLast()),
	unique("card_exceptions_rowid_key").on(table.rowid),]);

export const card_flowsInEvalpg_2086_2_mxzuo0jn = evalpg_2086_2_mxzuo0jn.table("card_flows", {
	rowid: bigint({ mode: 'number' }).generatedAlwaysAsIdentity(),
	card_seq: bigint({ mode: 'number' }).primaryKey(),
	flow_id: text().notNull(),
	revision: bigint({ mode: 'number' }).notNull(),
	snapshot: text().notNull(),
	from_step: text(),
	set_by: text().notNull(),
	at: text().notNull(),
	state: text(),
}, (table) => [
	unique("card_flows_rowid_key").on(table.rowid),]);

export const card_linksInEvalpg_2086_2_mxzuo0jn = evalpg_2086_2_mxzuo0jn.table("card_links", {
	rowid: bigint({ mode: 'number' }).generatedAlwaysAsIdentity(),
	from_seq: bigint({ mode: 'number' }).notNull(),
	to_seq: bigint({ mode: 'number' }).notNull(),
	kind: text().notNull(),
	created_by: text().notNull(),
	created_at: text().notNull(),
}, (table) => [
	primaryKey({ columns: [table.from_seq, table.to_seq], name: "card_links_pkey"}),
	foreignKey({
		columns: [table.from_seq],
		foreignColumns: [cardsInEvalpg_2086_2_mxzuo0jn.seq],
		name: "card_links_from_seq_fkey"
	}),
	foreignKey({
		columns: [table.to_seq],
		foreignColumns: [cardsInEvalpg_2086_2_mxzuo0jn.seq],
		name: "card_links_to_seq_fkey"
	}),
	index("idx_card_links_to").using("btree", table.to_seq.asc().nullsLast()),
	unique("card_links_rowid_key").on(table.rowid),check("card_links_kind_check", sql`(kind = ANY (ARRAY['blocked_by'::text, 'related'::text]))`),]);

export const card_logInEvalpg_2086_2_mxzuo0jn = evalpg_2086_2_mxzuo0jn.table("card_log", {
	rowid: bigint({ mode: 'number' }).generatedAlwaysAsIdentity(),
	id: bigint({ mode: 'number' }).primaryKey().generatedByDefaultAsIdentity(),
	card_seq: bigint({ mode: 'number' }).notNull(),
	at: text().notNull(),
	by_id: text().notNull(),
	via: text().notNull(),
	text: text().notNull(),
}, (table) => [
	index("idx_card_log_card").using("btree", table.card_seq.asc().nullsLast(), table.id.asc().nullsLast()),
	index("idx_card_log_claims").using("btree", table.card_seq.asc().nullsLast(), table.at.asc().nullsLast(), table.by_id.asc().nullsLast(), table.via.asc().nullsLast()).where(sql`(via = ANY (ARRAY['認領'::text, '交接'::text]))`),
	index("idx_card_log_merged").using("btree", table.text.asc().nullsLast()).where(sql`(text ~~ '已整理到 %'::text)`),
	unique("card_log_rowid_key").on(table.rowid),]);

export const card_msgsInEvalpg_2086_2_mxzuo0jn = evalpg_2086_2_mxzuo0jn.table("card_msgs", {
	rowid: bigint({ mode: 'number' }).generatedAlwaysAsIdentity(),
	card_seq: bigint({ mode: 'number' }).notNull(),
	message_id: text().notNull(),
}, (table) => [
	primaryKey({ columns: [table.card_seq, table.message_id], name: "card_msgs_pkey"}),
	index("idx_card_msgs_card").using("btree", table.card_seq.asc().nullsLast()),
	index("idx_card_msgs_msg").using("btree", table.message_id.asc().nullsLast()),
	unique("card_msgs_rowid_key").on(table.rowid),]);

export const card_reviewsInEvalpg_2086_2_mxzuo0jn = evalpg_2086_2_mxzuo0jn.table("card_reviews", {
	rowid: bigint({ mode: 'number' }).generatedAlwaysAsIdentity(),
	id: text().primaryKey(),
	card_seq: bigint({ mode: 'number' }).notNull(),
	project: text().notNull(),
	ev: text().notNull(),
	version: text().notNull(),
	actor_id: text().notNull(),
	reviewer_id: text(),
	reviewer_kind: text(),
	tool: text(),
	comment: text().default("").notNull(),
	diff_file: text(),
	is_code: bigint({ mode: 'number' }),
	message_id: text(),
	at: text().notNull(),
	model: text(),
}, (table) => [
	index("idx_card_reviews_card").using("btree", table.card_seq.asc().nullsLast(), table.at.asc().nullsLast()),
	index("idx_card_reviews_reviewer").using("btree", table.reviewer_id.asc().nullsLast(), table.ev.asc().nullsLast()),
	uniqueIndex("idx_card_reviews_vote").using("btree", table.card_seq.asc().nullsLast(), table.message_id.asc().nullsLast(), table.actor_id.asc().nullsLast()).where(sql`(ev = ANY (ARRAY['pass'::text, 'changes'::text]))`),
	unique("card_reviews_rowid_key").on(table.rowid),]);

export const card_sizesInEvalpg_2086_2_mxzuo0jn = evalpg_2086_2_mxzuo0jn.table("card_sizes", {
	rowid: bigint({ mode: 'number' }).generatedAlwaysAsIdentity(),
	seq: bigint({ mode: 'number' }).primaryKey().generatedByDefaultAsIdentity(),
	card_seq: bigint({ mode: 'number' }).notNull(),
	size: text().notNull(),
	touches_db: bigint({ mode: 'number' }).notNull(),
	reason: text(),
	by_id: text().notNull(),
	at: text().notNull(),
}, (table) => [
	index("idx_card_sizes_card").using("btree", table.card_seq.asc().nullsLast(), table.seq.asc().nullsLast()),
	unique("card_sizes_rowid_key").on(table.rowid),]);

export const card_step_eventsInEvalpg_2086_2_mxzuo0jn = evalpg_2086_2_mxzuo0jn.table("card_step_events", {
	rowid: bigint({ mode: 'number' }).generatedAlwaysAsIdentity(),
	seq: bigint({ mode: 'number' }).primaryKey().generatedByDefaultAsIdentity(),
	card_seq: bigint({ mode: 'number' }).notNull(),
	step_id: text().notNull(),
	condition_id: text(),
	ev: text().notNull(),
	round: bigint({ mode: 'number' }),
	value: text(),
	reason: text(),
	by_id: text().notNull(),
	at: text().notNull(),
}, (table) => [
	index("idx_card_step_events_card").using("btree", table.card_seq.asc().nullsLast(), table.seq.asc().nullsLast()),
	unique("card_step_events_rowid_key").on(table.rowid),]);

export const card_stepsInEvalpg_2086_2_mxzuo0jn = evalpg_2086_2_mxzuo0jn.table("card_steps", {
	rowid: bigint({ mode: 'number' }).generatedAlwaysAsIdentity(),
	card_seq: bigint({ mode: 'number' }).notNull(),
	flow_id: text().notNull(),
	step_id: text().notNull(),
	name: text(),
	status: text().notNull(),
	revision: bigint({ mode: 'number' }).notNull(),
	reason: text(),
	sha: text(),
	by_id: text().notNull(),
	at: text().notNull(),
}, (table) => [
	primaryKey({ columns: [table.card_seq, table.flow_id, table.step_id], name: "card_steps_pkey"}),
	unique("card_steps_rowid_key").on(table.rowid),]);

export const cardsInEvalpg_2086_2_mxzuo0jn = evalpg_2086_2_mxzuo0jn.table("cards", {
	rowid: bigint({ mode: 'number' }).generatedAlwaysAsIdentity(),
	seq: bigint({ mode: 'number' }).primaryKey().generatedByDefaultAsIdentity(),
	uid: text().notNull(),
	type: text().default("工作").notNull(),
	title: text().notNull(),
	reason: text().default("").notNull(),
	owner_id: text(),
	status: text().default("待整理").notNull(),
	next: text().default("").notNull(),
	blocker: text().default("").notNull(),
	wait_for_id: text(),
	criteria: text().default("").notNull(),
	created_by: text().notNull(),
	request_id: text(),
	done_by: text(),
	done_at: text(),
	verified_by: text(),
	verified_at: text(),
	decider_id: text(),
	proposer_id: text(),
	question: text().default("").notNull(),
	recommendation: text().default("").notNull(),
	options: text().default("").notNull(),
	impact: text().default("").notNull(),
	after_next: text().default("").notNull(),
	decision_result: text(),
	decision_by: text(),
	decision_at: text(),
	decision_note: text().default("").notNull(),
	project: text().default("").notNull(),
	proj_no: bigint({ mode: 'number' }),
	parent_seq: bigint({ mode: 'number' }),
	is_release: bigint({ mode: 'number' }).default(0).notNull(),
	release_card_seq: bigint({ mode: 'number' }),
	status_id: bigint({ mode: 'number' }),
	version: bigint({ mode: 'number' }).default(1).notNull(),
	created_at: text().notNull(),
	updated_at: text().notNull(),
}, (table) => [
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
	index("idx_cards_parent").using("btree", table.parent_seq.asc().nullsLast()),
	uniqueIndex("idx_cards_proj_no").using("btree", table.project.asc().nullsLast(), table.proj_no.asc().nullsLast()),
	index("idx_cards_release").using("btree", table.release_card_seq.asc().nullsLast()),
	index("idx_cards_release_project").using("btree", table.project.asc().nullsLast(), table.is_release.asc().nullsLast()),
	uniqueIndex("idx_cards_request").using("btree", table.created_by.asc().nullsLast(), table.request_id.asc().nullsLast()),
	index("idx_cards_status").using("btree", table.status.asc().nullsLast()),
	index("idx_cards_updated").using("btree", table.updated_at.asc().nullsLast()),
	unique("cards_rowid_key").on(table.rowid),	unique("cards_uid_key").on(table.uid),]);

export const cloud_agentsInEvalpg_2086_2_mxzuo0jn = evalpg_2086_2_mxzuo0jn.table("cloud_agents", {
	rowid: bigint({ mode: 'number' }).generatedAlwaysAsIdentity(),
	ai_id: text().primaryKey(),
	connection_id: text().notNull(),
	model: text().notNull(),
	max_tools: bigint({ mode: 'number' }).default(20).notNull(),
	max_tokens: bigint({ mode: 'number' }).default(50000).notNull(),
	state: text().default("ready").notNull(),
	state_note: text().default("").notNull(),
	pending: bigint({ mode: 'number' }).default(0).notNull(),
	updated_at: bigint({ mode: 'number' }).default(0).notNull(),
	token_enc: text().default("").notNull(),
}, (table) => [
	index("idx_cloud_agents_conn").using("btree", table.connection_id.asc().nullsLast()),
	unique("cloud_agents_rowid_key").on(table.rowid),]);

export const cloud_runsInEvalpg_2086_2_mxzuo0jn = evalpg_2086_2_mxzuo0jn.table("cloud_runs", {
	rowid: bigint({ mode: 'number' }).generatedAlwaysAsIdentity(),
	id: text().primaryKey(),
	ai_id: text().notNull(),
	started_at: bigint({ mode: 'number' }).notNull(),
	ended_at: bigint({ mode: 'number' }).default(0).notNull(),
	reason: text().default("").notNull(),
	tools: bigint({ mode: 'number' }).default(0).notNull(),
	tokens: bigint({ mode: 'number' }).default(0).notNull(),
	result: text().default("running").notNull(),
	note: text().default("").notNull(),
	state: text().default("").notNull(),
	lease_until: bigint({ mode: 'number' }).default(0).notNull(),
	retry_at: bigint({ mode: 'number' }).default(0).notNull(),
	retries: bigint({ mode: 'number' }).default(0).notNull(),
}, (table) => [
	index("idx_cloud_runs_ai").using("btree", table.ai_id.asc().nullsLast(), table.started_at.asc().nullsLast()),
	index("idx_cloud_runs_result").using("btree", table.result.asc().nullsLast(), table.lease_until.asc().nullsLast()),
	unique("cloud_runs_rowid_key").on(table.rowid),]);

export const credentialsInEvalpg_2086_2_mxzuo0jn = evalpg_2086_2_mxzuo0jn.table("credentials", {
	rowid: bigint({ mode: 'number' }).generatedAlwaysAsIdentity(),
	participant_id: text().primaryKey(),
	username: text().notNull(),
	pwd_hash: text().notNull(),
	updated_at: bigint({ mode: 'number' }).notNull(),
}, (table) => [
	unique("credentials_rowid_key").on(table.rowid),	unique("credentials_username_key").on(table.username),]);

export const decision_resolutionsInEvalpg_2086_2_mxzuo0jn = evalpg_2086_2_mxzuo0jn.table("decision_resolutions", {
	rowid: bigint({ mode: 'number' }).generatedAlwaysAsIdentity(),
	message_id: text().primaryKey(),
	resolved_by: text().notNull(),
	resolved_at: text().notNull(),
}, (table) => [
	unique("decision_resolutions_rowid_key").on(table.rowid),]);

export const devicesInEvalpg_2086_2_mxzuo0jn = evalpg_2086_2_mxzuo0jn.table("devices", {
	rowid: bigint({ mode: 'number' }).generatedAlwaysAsIdentity(),
	reauth_at: bigint({ mode: 'number' }),
	login_provider: text().default("local").notNull(),
	id: text().primaryKey(),
	participant_id: text().notNull(),
	token_hash: text().notNull(),
	label: text().default("").notNull(),
	created_at: bigint({ mode: 'number' }).notNull(),
	last_used_at: bigint({ mode: 'number' }).default(0).notNull(),
	expires_at: bigint({ mode: 'number' }).notNull(),
	revoked_at: bigint({ mode: 'number' }),
}, (table) => [
	index("idx_devices_participant").using("btree", table.participant_id.asc().nullsLast()),
	unique("devices_rowid_key").on(table.rowid),	unique("devices_token_hash_key").on(table.token_hash),]);

export const directory_identitiesInEvalpg_2086_2_mxzuo0jn = evalpg_2086_2_mxzuo0jn.table("directory_identities", {
	rowid: bigint({ mode: 'number' }).generatedAlwaysAsIdentity(),
	scope: text().notNull(),
	directory_id: text().notNull(),
	participant_id: text().notNull(),
	display_name: text().notNull(),
	confirmed_at: bigint({ mode: 'number' }).notNull(),
	checked_at: bigint({ mode: 'number' }).default(0).notNull(),
	disabled_at: bigint({ mode: 'number' }),
}, (table) => [
	primaryKey({ columns: [table.scope, table.directory_id], name: "directory_identities_pkey"}),
	unique("directory_identities_participant_id_key").on(table.participant_id),	unique("directory_identities_rowid_key").on(table.rowid),]);

export const dmsInEvalpg_2086_2_mxzuo0jn = evalpg_2086_2_mxzuo0jn.table("dms", {
	rowid: bigint({ mode: 'number' }).generatedAlwaysAsIdentity(),
	seq: bigint({ mode: 'number' }).primaryKey().generatedByDefaultAsIdentity(),
	id: text().notNull(),
	human_id: text().notNull(),
	ai_id: text().notNull(),
	from_id: text().notNull(),
	text: text().notNull(),
	project: text(),
	request_id: text().notNull(),
	created_at: text().notNull(),
}, (table) => [
	index("idx_dms_pair").using("btree", table.human_id.asc().nullsLast(), table.ai_id.asc().nullsLast(), table.seq.asc().nullsLast()),
	unique("dms_from_id_request_id_key").on(table.from_id, table.request_id),	unique("dms_id_key").on(table.id),	unique("dms_rowid_key").on(table.rowid),]);

export const doc_foldersInEvalpg_2086_2_mxzuo0jn = evalpg_2086_2_mxzuo0jn.table("doc_folders", {
	rowid: bigint({ mode: 'number' }).generatedAlwaysAsIdentity(),
	id: text().primaryKey(),
	project: text().notNull(),
	parent_id: text(),
	name: text().notNull(),
	created_by: text(),
	created_at: text().notNull(),
	deleted_at: text(),
	deleted_by: text(),
}, (table) => [
	index("idx_doc_folders").using("btree", table.project.asc().nullsLast(), table.deleted_at.asc().nullsLast()),
	unique("doc_folders_rowid_key").on(table.rowid),]);

export const docsInEvalpg_2086_2_mxzuo0jn = evalpg_2086_2_mxzuo0jn.table("docs", {
	rowid: bigint({ mode: 'number' }).generatedAlwaysAsIdentity(),
	id: text().primaryKey(),
	project: text().notNull(),
	folder_id: text(),
	name: text().notNull(),
	ext: text().notNull(),
	mime: text().notNull(),
	size: bigint({ mode: 'number' }).notNull(),
	sha256: text().notNull(),
	uploader_id: text().notNull(),
	created_at: text().notNull(),
	updated_at: text().notNull(),
	deleted_at: text(),
	deleted_by: text(),
	kb_status: text(),
	kb_chunks: bigint({ mode: 'number' }).default(0).notNull(),
	kb_chars: bigint({ mode: 'number' }).default(0).notNull(),
	kb_truncated: bigint({ mode: 'number' }).default(0).notNull(),
	kb_at: text(),
	kb_org: text(),
	kb_card: bigint({ mode: 'number' }),
	in_kb: bigint({ mode: 'number' }).default(0).notNull(),
}, (table) => [
	index("idx_docs").using("btree", table.project.asc().nullsLast(), table.deleted_at.asc().nullsLast()),
	index("idx_docs_name").using("btree", table.project.asc().nullsLast(), table.name.asc().nullsLast()),
	unique("docs_rowid_key").on(table.rowid),]);

export const file_auditInEvalpg_2086_2_mxzuo0jn = evalpg_2086_2_mxzuo0jn.table("file_audit", {
	rowid: bigint({ mode: 'number' }).generatedAlwaysAsIdentity(),
	id: text().primaryKey(),
	file_id: text(),
	workspace_id: text().default("default").notNull(),
	action: text().notNull(),
	actor_id: text(),
	actor_kind: text(),
	at: text().notNull(),
	name: text(),
	size: bigint({ mode: 'number' }),
	sha256: text(),
	declared: bigint({ mode: 'number' }),
	detail: text(),
}, (table) => [
	index("idx_file_audit_at").using("btree", table.at.asc().nullsLast()),
	index("idx_file_audit_workspace_at").using("btree", table.workspace_id.asc().nullsLast(), table.at.asc().nullsLast()),
	unique("file_audit_rowid_key").on(table.rowid),]);

export const file_chunksInEvalpg_2086_2_mxzuo0jn = evalpg_2086_2_mxzuo0jn.table("file_chunks", {
	rowid: bigint({ mode: 'number' }).generatedAlwaysAsIdentity(),
	file_id: text().notNull(),
	idx: bigint({ mode: 'number' }).notNull(),
	data: customType({ dataType: () => 'bytea' })().notNull(),
}, (table) => [
	primaryKey({ columns: [table.file_id, table.idx], name: "file_chunks_pkey"}),
	unique("file_chunks_rowid_key").on(table.rowid),]);

export const filesInEvalpg_2086_2_mxzuo0jn = evalpg_2086_2_mxzuo0jn.table("files", {
	rowid: bigint({ mode: 'number' }).generatedAlwaysAsIdentity(),
	id: text().primaryKey(),
	uploader_id: text().notNull(),
	workspace_id: text().default("default").notNull(),
	name: text().notNull(),
	ext: text().notNull(),
	mime: text().notNull(),
	size: bigint({ mode: 'number' }).notNull(),
	sha256: text().notNull(),
	declared: bigint({ mode: 'number' }).notNull(),
	message_id: text(),
	created_at: text().notNull(),
	expires_at: bigint({ mode: 'number' }).notNull(),
	deleted_at: text(),
	deleted_by: text(),
}, (table) => [
	index("idx_files_active").using("btree", table.deleted_at.asc().nullsLast(), table.expires_at.asc().nullsLast()),
	index("idx_files_message").using("btree", table.message_id.asc().nullsLast()),
	unique("files_rowid_key").on(table.rowid),]);

export const flow_deliveriesInEvalpg_2086_2_mxzuo0jn = evalpg_2086_2_mxzuo0jn.table("flow_deliveries", {
	rowid: bigint({ mode: 'number' }).generatedAlwaysAsIdentity(),
	id: text().primaryKey(),
	project: text().notNull(),
	conn_id: text(),
	conn_name: text(),
	kind: text().notNull(),
	event: text().notNull(),
	card_seq: bigint({ mode: 'number' }),
	card_key: text(),
	input: text(),
	state: text().notNull(),
	tries: bigint({ mode: 'number' }).default(0).notNull(),
	max_tries: bigint({ mode: 'number' }).default(1).notNull(),
	next_at: bigint({ mode: 'number' }),
	created_at: bigint({ mode: 'number' }).notNull(),
	updated_at: bigint({ mode: 'number' }).notNull(),
	target_hash: text(),
	request: text(),
	response: text(),
	status: bigint({ mode: 'number' }),
	ms: bigint({ mode: 'number' }),
	error: text(),
	replayable: bigint({ mode: 'number' }).default(0).notNull(),
}, (table) => [
	index("idx_flow_deliveries_conn").using("btree", table.project.asc().nullsLast(), table.conn_id.asc().nullsLast(), table.created_at.desc().nullsFirst(), table.id.desc().nullsFirst()),
	index("idx_flow_deliveries_due").using("btree", table.next_at.asc().nullsLast()).where(sql`(next_at IS NOT NULL)`),
	index("idx_flow_deliveries_expiry").using("btree", table.created_at.asc().nullsLast()),
	index("idx_flow_deliveries_history").using("btree", table.project.asc().nullsLast(), table.created_at.desc().nullsFirst(), table.id.desc().nullsFirst()),
	unique("flow_deliveries_rowid_key").on(table.rowid),]);

export const flow_runsInEvalpg_2086_2_mxzuo0jn = evalpg_2086_2_mxzuo0jn.table("flow_runs", {
	rowid: bigint({ mode: 'number' }).generatedAlwaysAsIdentity(),
	id: text().primaryKey(),
	project: text().notNull(),
	card_seq: bigint({ mode: 'number' }).notNull(),
	step_id: text().notNull(),
	kind: text().notNull(),
	ev: text().notNull(),
	ref: text().notNull(),
	dedupe: text().notNull(),
	state: text().notNull(),
	tries: bigint({ mode: 'number' }).default(0).notNull(),
	max_tries: bigint({ mode: 'number' }).default(1).notNull(),
	next_at: bigint({ mode: 'number' }),
	launcher_id: text(),
	claim_hash: text(),
	result: text(),
	created_at: bigint({ mode: 'number' }).notNull(),
	updated_at: bigint({ mode: 'number' }).notNull(),
}, (table) => [
	index("idx_flow_runs_card").using("btree", table.card_seq.asc().nullsLast()),
	index("idx_flow_runs_open").using("btree", table.next_at.asc().nullsLast()).where(sql`(state = ANY (ARRAY['queued'::text, 'sending'::text, 'waiting'::text]))`),
	unique("flow_runs_dedupe_key").on(table.dedupe),	unique("flow_runs_rowid_key").on(table.rowid),]);

export const human_intro_fieldsInEvalpg_2086_2_mxzuo0jn = evalpg_2086_2_mxzuo0jn.table("human_intro_fields", {
	rowid: bigint({ mode: 'number' }).generatedAlwaysAsIdentity(),
	participant_id: text().notNull(),
	project: text().default("").notNull(),
	field: text().notNull(),
	value: text().notNull(),
	updated_by: text().notNull(),
	updated_at: text().notNull(),
}, (table) => [
	primaryKey({ columns: [table.participant_id, table.project, table.field], name: "human_intro_fields_pkey"}),
	unique("human_intro_fields_rowid_key").on(table.rowid),]);

export const human_intro_noticesInEvalpg_2086_2_mxzuo0jn = evalpg_2086_2_mxzuo0jn.table("human_intro_notices", {
	rowid: bigint({ mode: 'number' }).generatedAlwaysAsIdentity(),
	message_id: text().primaryKey(),
	new_role: text(),
	new_responsibility: text(),
}, (table) => [
	foreignKey({
		columns: [table.message_id],
		foreignColumns: [messagesInEvalpg_2086_2_mxzuo0jn.id],
		name: "human_intro_notices_message_id_fkey"
	}).onDelete("cascade"),
	unique("human_intro_notices_rowid_key").on(table.rowid),]);

export const human_intro_profile_noticesInEvalpg_2086_2_mxzuo0jn = evalpg_2086_2_mxzuo0jn.table("human_intro_profile_notices", {
	rowid: bigint({ mode: 'number' }).generatedAlwaysAsIdentity(),
	notification_id: text().primaryKey(),
	author_id: text().notNull(),
}, (table) => [
	foreignKey({
		columns: [table.author_id],
		foreignColumns: [participantsInEvalpg_2086_2_mxzuo0jn.id],
		name: "human_intro_profile_notices_author_id_fkey"
	}),
	foreignKey({
		columns: [table.notification_id],
		foreignColumns: [notificationsInEvalpg_2086_2_mxzuo0jn.id],
		name: "human_intro_profile_notices_notification_id_fkey"
	}).onDelete("cascade"),
	unique("human_intro_profile_notices_rowid_key").on(table.rowid),]);

export const human_intro_suggestionsInEvalpg_2086_2_mxzuo0jn = evalpg_2086_2_mxzuo0jn.table("human_intro_suggestions", {
	rowid: bigint({ mode: 'number' }).generatedAlwaysAsIdentity(),
	id: text().primaryKey(),
	participant_id: text().notNull(),
	proposed_by: text().notNull(),
	reason: text().default("").notNull(),
	project: text().notNull(),
	field: text().notNull(),
	value: text().notNull(),
	created_at: text().notNull(),
	resolved_at: text(),
	resolution: text(),
}, (table) => [
	index("idx_intro_pending").using("btree", table.participant_id.asc().nullsLast(), table.resolved_at.asc().nullsLast()),
	unique("human_intro_suggestions_rowid_key").on(table.rowid),]);

export const invitesInEvalpg_2086_2_mxzuo0jn = evalpg_2086_2_mxzuo0jn.table("invites", {
	rowid: bigint({ mode: 'number' }).generatedAlwaysAsIdentity(),
	id: text().primaryKey(),
	token_hash: text().notNull(),
	name: text().notNull(),
	role: text().default("").notNull(),
	projects: text().default("").notNull(),
	participant_id: text(),
	created_by: text().notNull(),
	created_at: bigint({ mode: 'number' }).notNull(),
	expires_at: bigint({ mode: 'number' }).notNull(),
	used_at: bigint({ mode: 'number' }),
	used_by: text(),
	revoked_at: bigint({ mode: 'number' }),
	workspace_id: text().default("default").notNull(),
	admission: text(),
}, (table) => [
	index("idx_invites_created").using("btree", table.created_at.asc().nullsLast()),
	index("idx_invites_workspace_created").using("btree", table.workspace_id.asc().nullsLast(), table.created_at.asc().nullsLast()),
	unique("invites_rowid_key").on(table.rowid),	unique("invites_token_hash_key").on(table.token_hash),]);

export const join_requestsInEvalpg_2086_2_mxzuo0jn = evalpg_2086_2_mxzuo0jn.table("join_requests", {
	rowid: bigint({ mode: 'number' }).generatedAlwaysAsIdentity(),
	id: text().primaryKey(),
	project: text().notNull(),
	participant_id: text().notNull(),
	note: text().default("").notNull(),
	status: text().default("pending").notNull(),
	reason: text().default("").notNull(),
	role: text().default("").notNull(),
	read_only: bigint({ mode: 'number' }).default(0).notNull(),
	decided_by: text(),
	decided_at: text(),
	created_at: text().notNull(),
}, (table) => [
	uniqueIndex("idx_join_pending").using("btree", table.project.asc().nullsLast(), table.participant_id.asc().nullsLast()).where(sql`(status = 'pending'::text)`),
	index("idx_join_person").using("btree", table.participant_id.asc().nullsLast(), table.created_at.asc().nullsLast()),
	index("idx_join_status").using("btree", table.status.asc().nullsLast(), table.project.asc().nullsLast()),
	unique("join_requests_rowid_key").on(table.rowid),]);

export const kb_chunksInEvalpg_2086_2_mxzuo0jn = evalpg_2086_2_mxzuo0jn.table("kb_chunks", {
	rowid: bigint({ mode: 'number' }).generatedAlwaysAsIdentity(),
	id: text().primaryKey(),
	project: text().notNull(),
	doc_id: text().notNull(),
	idx: bigint({ mode: 'number' }).notNull(),
	section: text().default("").notNull(),
	content: text().notNull(),
	doc_sha256: text().notNull(),
	created_at: text().notNull(),
}, (table) => [
	index("idx_kb_chunks").using("btree", table.project.asc().nullsLast(), table.doc_id.asc().nullsLast(), table.idx.asc().nullsLast()),
	unique("kb_chunks_rowid_key").on(table.rowid),]);

export const kb_pagesInEvalpg_2086_2_mxzuo0jn = evalpg_2086_2_mxzuo0jn.table("kb_pages", {
	rowid: bigint({ mode: 'number' }).generatedAlwaysAsIdentity(),
	id: text().primaryKey(),
	project: text().notNull(),
	kind: text().notNull(),
	title: text().notNull(),
	summary: text().default("").notNull(),
	body: text().notNull(),
	sources: text().default("[]").notNull(),
	status: text().notNull(),
	author_id: text().notNull(),
	reviewed_by: text(),
	reviewed_at: text(),
	card_id: text(),
	notices: text().default("[]").notNull(),
	stale_note: text(),
	stale_at: text(),
	update_card: bigint({ mode: 'number' }),
	created_at: text().notNull(),
	updated_at: text().notNull(),
	deleted_at: text(),
	deleted_by: text(),
}, (table) => [
	index("idx_kb_pages").using("btree", table.project.asc().nullsLast(), table.status.asc().nullsLast(), table.deleted_at.asc().nullsLast()),
	unique("kb_pages_rowid_key").on(table.rowid),]);

export const launcher_browser_requestsInEvalpg_2086_2_mxzuo0jn = evalpg_2086_2_mxzuo0jn.table("launcher_browser_requests", {
	rowid: bigint({ mode: 'number' }).generatedAlwaysAsIdentity(),
	code_hash: text().primaryKey(),
	secret_hash: text().notNull(),
	name: text().notNull(),
	platform: text().notNull(),
	ip: text().notNull(),
	created_at: bigint({ mode: 'number' }).notNull(),
}, (table) => [
	index("idx_launcher_browser_created").using("btree", table.created_at.asc().nullsLast()),
	unique("launcher_browser_requests_rowid_key").on(table.rowid),	unique("launcher_browser_requests_secret_hash_key").on(table.secret_hash),]);

export const launcher_folder_removalsInEvalpg_2086_2_mxzuo0jn = evalpg_2086_2_mxzuo0jn.table("launcher_folder_removals", {
	rowid: bigint({ mode: 'number' }).generatedAlwaysAsIdentity(),
	id: text().primaryKey(),
	launcher_id: text().notNull(),
	folder: text().notNull(),
	generation: text().notNull(),
	requested_at: bigint({ mode: 'number' }).notNull(),
	confirmed_ais: text().notNull(),
	completed_at: bigint({ mode: 'number' }),
	synced_at: bigint({ mode: 'number' }),
}, (table) => [
	index("idx_launcher_folder_sync").using("btree", table.launcher_id.asc().nullsLast(), table.synced_at.asc().nullsLast()),
	unique("launcher_folder_removals_launcher_id_folder_generation_key").on(table.launcher_id, table.folder, table.generation),	unique("launcher_folder_removals_rowid_key").on(table.rowid),]);

export const launcher_foldersInEvalpg_2086_2_mxzuo0jn = evalpg_2086_2_mxzuo0jn.table("launcher_folders", {
	rowid: bigint({ mode: 'number' }).generatedAlwaysAsIdentity(),
	launcher_id: text().notNull(),
	folder: text().notNull(),
	generation: text().default("legacy").notNull(),
}, (table) => [
	primaryKey({ columns: [table.launcher_id, table.folder], name: "launcher_folders_pkey"}),
	unique("launcher_folders_rowid_key").on(table.rowid),]);

export const launcher_jobsInEvalpg_2086_2_mxzuo0jn = evalpg_2086_2_mxzuo0jn.table("launcher_jobs", {
	rowid: bigint({ mode: 'number' }).generatedAlwaysAsIdentity(),
	id: text().primaryKey(),
	owner_id: text().notNull(),
	ai_id: text().notNull(),
	launcher_id: text().notNull(),
	agent: text().notNull(),
	folder: text().default("").notNull(),
	tool: text().default("").notNull(),
	status: text().notNull(),
	detail: text().default("").notNull(),
	created_at: bigint({ mode: 'number' }).notNull(),
	updated_at: bigint({ mode: 'number' }).notNull(),
	window_closed_at: bigint({ mode: 'number' }),
	stop_hash: text(),
	stop_requested_at: bigint({ mode: 'number' }),
	wrap_requested_at: bigint({ mode: 'number' }),
	wrap_started_at: bigint({ mode: 'number' }),
	wrap_until: bigint({ mode: 'number' }),
	wrap_done_at: bigint({ mode: 'number' }),
	wrap_saved: bigint({ mode: 'number' }),
	setup_claimed_at: bigint({ mode: 'number' }),
	finished_at: bigint({ mode: 'number' }),
}, (table) => [
	index("idx_launcher_jobs_launcher").using("btree", table.launcher_id.asc().nullsLast(), table.status.asc().nullsLast(), table.created_at.asc().nullsLast()),
	index("idx_launcher_jobs_owner").using("btree", table.owner_id.asc().nullsLast(), table.created_at.desc().nullsFirst()),
	unique("launcher_jobs_rowid_key").on(table.rowid),]);

export const launcher_pair_codesInEvalpg_2086_2_mxzuo0jn = evalpg_2086_2_mxzuo0jn.table("launcher_pair_codes", {
	rowid: bigint({ mode: 'number' }).generatedAlwaysAsIdentity(),
	code: text().primaryKey(),
	owner_id: text().notNull(),
	created_at: bigint({ mode: 'number' }).notNull(),
	expires_at: bigint({ mode: 'number' }).notNull(),
	ai_id: text(),
	tool: text(),
	browser_hash: text(),
	used_at: bigint({ mode: 'number' }),
}, (table) => [
	uniqueIndex("idx_launcher_browser_hash").using("btree", table.browser_hash.asc().nullsLast()).where(sql`(browser_hash IS NOT NULL)`),
	unique("launcher_pair_codes_rowid_key").on(table.rowid),]);

export const launcher_pair_failuresInEvalpg_2086_2_mxzuo0jn = evalpg_2086_2_mxzuo0jn.table("launcher_pair_failures", {
	rowid: bigint({ mode: 'number' }).generatedAlwaysAsIdentity(),
	ip_key: text().notNull(),
	failed_at: bigint({ mode: 'number' }).notNull(),
}, (table) => [
	index("idx_launcher_pair_failure_ip").using("btree", table.ip_key.asc().nullsLast(), table.failed_at.asc().nullsLast()),
	index("idx_launcher_pair_failure_time").using("btree", table.failed_at.asc().nullsLast()),
	unique("launcher_pair_failures_rowid_key").on(table.rowid),]);

export const launcher_pair_workspacesInEvalpg_2086_2_mxzuo0jn = evalpg_2086_2_mxzuo0jn.table("launcher_pair_workspaces", {
	rowid: bigint({ mode: 'number' }).generatedAlwaysAsIdentity(),
	secret_hash: text().primaryKey(),
	returning_id: text(),
	folder: text().notNull(),
	expires_at: bigint({ mode: 'number' }).notNull(),
}, (table) => [
	unique("launcher_pair_workspaces_rowid_key").on(table.rowid),]);

export const launcher_regsInEvalpg_2086_2_mxzuo0jn = evalpg_2086_2_mxzuo0jn.table("launcher_regs", {
	rowid: bigint({ mode: 'number' }).generatedAlwaysAsIdentity(),
	launcher_id: text().notNull(),
	ai_id: text().notNull(),
	agent: text().notNull(),
	folder: text().notNull(),
	tool: text().notNull(),
	updated_at: bigint({ mode: 'number' }).notNull(),
}, (table) => [
	primaryKey({ columns: [table.launcher_id, table.ai_id], name: "launcher_regs_pkey"}),
	index("idx_launcher_regs_ai").using("btree", table.ai_id.asc().nullsLast()),
	unique("launcher_regs_rowid_key").on(table.rowid),]);

export const launchersInEvalpg_2086_2_mxzuo0jn = evalpg_2086_2_mxzuo0jn.table("launchers", {
	rowid: bigint({ mode: 'number' }).generatedAlwaysAsIdentity(),
	id: text().primaryKey(),
	owner_id: text().notNull(),
	name: text().default("").notNull(),
	platform: text().default("").notNull(),
	token_hash: text().notNull(),
	created_at: bigint({ mode: 'number' }).notNull(),
	last_seen_at: bigint({ mode: 'number' }).default(0).notNull(),
	machine_hash: text(),
	revoked_at: bigint({ mode: 'number' }),
}, (table) => [
	index("idx_launchers_owner").using("btree", table.owner_id.asc().nullsLast(), table.revoked_at.asc().nullsLast()),
	unique("launchers_rowid_key").on(table.rowid),	unique("launchers_token_hash_key").on(table.token_hash),]);

export const login_failsInEvalpg_2086_2_mxzuo0jn = evalpg_2086_2_mxzuo0jn.table("login_fails", {
	rowid: bigint({ mode: 'number' }).generatedAlwaysAsIdentity(),
	username: text().primaryKey(),
	count: bigint({ mode: 'number' }).default(0).notNull(),
	last_at: bigint({ mode: 'number' }).notNull(),
	locked_until: bigint({ mode: 'number' }).default(0).notNull(),
}, (table) => [
	unique("login_fails_rowid_key").on(table.rowid),]);

export const message_recipientsInEvalpg_2086_2_mxzuo0jn = evalpg_2086_2_mxzuo0jn.table("message_recipients", {
	rowid: bigint({ mode: 'number' }).generatedAlwaysAsIdentity(),
	message_id: text().notNull(),
	participant_id: text().notNull(),
}, (table) => [
	primaryKey({ columns: [table.message_id, table.participant_id], name: "message_recipients_pkey"}),
	unique("message_recipients_rowid_key").on(table.rowid),]);

export const messagesInEvalpg_2086_2_mxzuo0jn = evalpg_2086_2_mxzuo0jn.table("messages", {
	rowid: bigint({ mode: 'number' }).generatedAlwaysAsIdentity(),
	seq: bigint({ mode: 'number' }).primaryKey().generatedByDefaultAsIdentity(),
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
	workspace_id: text().default("default").notNull(),
	doc_ids: text(),
	deleted_at: text(),
	deleted_by: text(),
	purge_at: text(),
	clear_id: text(),
	purged_at: text(),
	created_at: text().notNull(),
}, (table) => [
	index("idx_messages_clear").using("btree", table.clear_id.asc().nullsLast()),
	index("idx_messages_project_seq").using("btree", table.project.asc().nullsLast(), table.seq.asc().nullsLast()),
	index("idx_messages_purge").using("btree", table.purge_at.asc().nullsLast()).where(sql`(purged_at IS NULL)`),
	index("idx_messages_reply_to").using("btree", table.reply_to.asc().nullsLast()),
	unique("messages_author_id_request_id_key").on(table.author_id, table.request_id),	unique("messages_id_key").on(table.id),	unique("messages_rowid_key").on(table.rowid),]);

export const model_connectionsInEvalpg_2086_2_mxzuo0jn = evalpg_2086_2_mxzuo0jn.table("model_connections", {
	rowid: bigint({ mode: 'number' }).generatedAlwaysAsIdentity(),
	id: text().primaryKey(),
	project: text().default("").notNull(),
	name: text().notNull(),
	kind: text().notNull(),
	url: text().notNull(),
	key_enc: text().default("").notNull(),
	key_last4: text().default("").notNull(),
	models: text().default("[]").notNull(),
	status: text().default("untested").notNull(),
	last_test: text().default("").notNull(),
	last_test_at: bigint({ mode: 'number' }).default(0).notNull(),
	notified_at: bigint({ mode: 'number' }).default(0).notNull(),
	created_by: text(),
	created_at: text().notNull(),
	updated_at: text().notNull(),
}, (table) => [
	unique("model_connections_rowid_key").on(table.rowid),]);

export const notificationsInEvalpg_2086_2_mxzuo0jn = evalpg_2086_2_mxzuo0jn.table("notifications", {
	rowid: bigint({ mode: 'number' }).generatedAlwaysAsIdentity(),
	id: text().primaryKey(),
	recipient_id: text().notNull(),
	message_id: text().notNull(),
	reasons: text().notNull(),
	status: text().default("pending").notNull(),
	created_at: text().notNull(),
	acked_at: text(),
}, (table) => [
	index("idx_notif_recipient").using("btree", table.recipient_id.asc().nullsLast(), table.status.asc().nullsLast(), table.created_at.asc().nullsLast()),
	index("idx_notif_status_created").using("btree", table.status.asc().nullsLast(), table.created_at.asc().nullsLast()),
	unique("notifications_recipient_id_message_id_key").on(table.recipient_id, table.message_id),	unique("notifications_rowid_key").on(table.rowid),]);

export const pair_codesInEvalpg_2086_2_mxzuo0jn = evalpg_2086_2_mxzuo0jn.table("pair_codes", {
	rowid: bigint({ mode: 'number' }).generatedAlwaysAsIdentity(),
	code: text().primaryKey(),
	participant_id: text().notNull(),
	created_at: bigint({ mode: 'number' }).notNull(),
	expires_at: bigint({ mode: 'number' }).notNull(),
	used_at: bigint({ mode: 'number' }),
}, (table) => [
	unique("pair_codes_rowid_key").on(table.rowid),]);

export const participantsInEvalpg_2086_2_mxzuo0jn = evalpg_2086_2_mxzuo0jn.table("participants", {
	rowid: bigint({ mode: 'number' }).generatedAlwaysAsIdentity(),
	id: text().primaryKey(),
	kind: text().notNull(),
	name: text().notNull(),
	role: text().default("").notNull(),
	role_key: text().default("").notNull(),
	code: text().notNull(),
	owner_id: text(),
	duties: text().default("").notNull(),
	style: text().default("").notNull(),
	autonomy: text().default("").notNull(),
	must_confirm: text().default("").notNull(),
	handoff: text().default("").notNull(),
	avatar: text().default("").notNull(),
	avatar_v: bigint({ mode: 'number' }).default(0).notNull(),
	token: text().notNull(),
	token_expires_at: bigint({ mode: 'number' }).default(0).notNull(),
	status: text().default("active").notNull(),
	is_admin: bigint({ mode: 'number' }).default(0).notNull(),
	workspace_id: text().default("default").notNull(),
	platform_role: text().default("none").notNull(),
	workspace_removed_at: text(),
	version: bigint({ mode: 'number' }).default(1).notNull(),
	created_at: text().notNull(),
	updated_at: text().notNull(),
	last_seen_at: bigint({ mode: 'number' }).default(0).notNull(),
	standby_at: bigint({ mode: 'number' }).default(0).notNull(),
	wake_day: text().default("").notNull(),
	wake_count: bigint({ mode: 'number' }).default(0).notNull(),
	wake_at: bigint({ mode: 'number' }).default(0).notNull(),
	projects: text().default("").notNull(),
}, (table) => [
	index("idx_participants_name").using("btree", table.name.asc().nullsLast()),
	index("idx_participants_owner").using("btree", table.owner_id.asc().nullsLast()),
	index("idx_participants_seen").using("btree", table.last_seen_at.asc().nullsLast()),
	unique("participants_code_key").on(table.code),	unique("participants_rowid_key").on(table.rowid),	unique("participants_token_key").on(table.token),]);

export const project_creation_requestsInEvalpg_2086_2_mxzuo0jn = evalpg_2086_2_mxzuo0jn.table("project_creation_requests", {
	rowid: bigint({ mode: 'number' }).generatedAlwaysAsIdentity(),
	id: text().primaryKey(),
	workspace_id: text().notNull(),
	requester_id: text().notNull(),
	request_id: text().notNull(),
	name: text().notNull(),
	reason: text().default("").notNull(),
	spec: text().notNull(),
	status: text().default("pending").notNull(),
	project_id: text(),
	decided_by: text(),
	decided_account_id: text(),
	decided_reason: text(),
	decided_at: text(),
	created_at: text().notNull(),
}, (table) => [
	index("idx_project_creation_inbox").using("btree", table.workspace_id.asc().nullsLast(), table.status.asc().nullsLast(), table.created_at.asc().nullsLast()),
	uniqueIndex("idx_project_creation_open").using("btree", table.workspace_id.asc().nullsLast(), table.requester_id.asc().nullsLast(), table.name.asc().nullsLast()).where(sql`(status = 'pending'::text)`),
	unique("project_creation_requests_rowid_key").on(table.rowid),	unique("project_creation_requests_workspace_id_requester_id_request_key").on(table.workspace_id, table.requester_id, table.request_id),]);

export const project_descriptionsInEvalpg_2086_2_mxzuo0jn = evalpg_2086_2_mxzuo0jn.table("project_descriptions", {
	rowid: bigint({ mode: 'number' }).generatedAlwaysAsIdentity(),
	project: text().primaryKey(),
	description: text().default("").notNull(),
}, (table) => [
	unique("project_descriptions_rowid_key").on(table.rowid),]);

export const project_eventsInEvalpg_2086_2_mxzuo0jn = evalpg_2086_2_mxzuo0jn.table("project_events", {
	rowid: bigint({ mode: 'number' }).generatedAlwaysAsIdentity(),
	id: bigint({ mode: 'number' }).primaryKey().generatedByDefaultAsIdentity(),
	project_id: text().notNull(),
	at: text().notNull(),
	actor_id: text(),
	text: text().notNull(),
}, (table) => [
	index("idx_project_events").using("btree", table.project_id.asc().nullsLast(), table.id.asc().nullsLast()),
	unique("project_events_rowid_key").on(table.rowid),]);

export const project_identity_claimsInEvalpg_2086_2_mxzuo0jn = evalpg_2086_2_mxzuo0jn.table("project_identity_claims", {
	rowid: bigint({ mode: 'number' }).generatedAlwaysAsIdentity(),
	kind: text().notNull(),
	value: text().notNull(),
	project_id: text().notNull(),
}, (table) => [
	primaryKey({ columns: [table.kind, table.value], name: "project_identity_claims_pkey"}),
	index("idx_project_claims_project").using("btree", table.project_id.asc().nullsLast(), table.kind.asc().nullsLast()),
	unique("project_identity_claims_rowid_key").on(table.rowid),]);

export const project_preferencesInEvalpg_2086_2_mxzuo0jn = evalpg_2086_2_mxzuo0jn.table("project_preferences", {
	rowid: bigint({ mode: 'number' }).generatedAlwaysAsIdentity(),
	participant_id: text().notNull(),
	project: text().notNull(),
	starred: bigint({ mode: 'number' }).default(0).notNull(),
	visited_at: text(),
}, (table) => [
	primaryKey({ columns: [table.participant_id, table.project], name: "project_preferences_pkey"}),
	unique("project_preferences_rowid_key").on(table.rowid),]);

export const project_statusesInEvalpg_2086_2_mxzuo0jn = evalpg_2086_2_mxzuo0jn.table("project_statuses", {
	rowid: bigint({ mode: 'number' }).generatedAlwaysAsIdentity(),
	id: bigint({ mode: 'number' }).primaryKey().generatedByDefaultAsIdentity(),
	project: text().notNull(),
	name: text().notNull(),
	category: text().notNull(),
	position: bigint({ mode: 'number' }).notNull(),
	color: text().notNull(),
}, (table) => [
	index("idx_project_statuses_order").using("btree", table.project.asc().nullsLast(), table.position.asc().nullsLast(), table.id.asc().nullsLast()),
	unique("project_statuses_project_name_key").on(table.project, table.name),	unique("project_statuses_rowid_key").on(table.rowid),]);

export const project_templatesInEvalpg_2086_2_mxzuo0jn = evalpg_2086_2_mxzuo0jn.table("project_templates", {
	rowid: bigint({ mode: 'number' }).generatedAlwaysAsIdentity(),
	id: text().primaryKey(),
	workspace_id: text().notNull(),
	name: text().notNull(),
	visibility: text().notNull(),
	statuses_json: text().notNull(),
	retired_at: text(),
}, (table) => [
	index("idx_project_templates_active").using("btree", table.workspace_id.asc().nullsLast(), table.name.asc().nullsLast(), table.id.asc().nullsLast()).where(sql`(retired_at IS NULL)`),
	unique("project_templates_rowid_key").on(table.rowid),]);

export const projectsInEvalpg_2086_2_mxzuo0jn = evalpg_2086_2_mxzuo0jn.table("projects", {
	rowid: bigint({ mode: 'number' }).generatedAlwaysAsIdentity(),
	id: text().primaryKey(),
	name: text().notNull(),
	archived: bigint({ mode: 'number' }).default(0).notNull(),
	created_by: text(),
	created_at: text().notNull(),
	workspace_id: text().default("default").notNull(),
	visibility: text().default("review").notNull(),
	board_revision: bigint({ mode: 'number' }).default(0).notNull(),
	deleted_at: text(),
	deleted_by: text(),
	purge_at: text(),
	paused_ais: text(),
	purged_at: text(),
}, (table) => [
	index("idx_projects_purge_due").using("btree", table.purge_at.asc().nullsLast(), table.id.asc().nullsLast()).where(sql`((deleted_at IS NOT NULL) AND (purged_at IS NULL))`),
	index("idx_projects_recovery").using("btree", table.workspace_id.asc().nullsLast(), table.purge_at.asc().nullsLast()),
	unique("projects_rowid_key").on(table.rowid),]);

export const push_subscriptionsInEvalpg_2086_2_mxzuo0jn = evalpg_2086_2_mxzuo0jn.table("push_subscriptions", {
	rowid: bigint({ mode: 'number' }).generatedAlwaysAsIdentity(),
	id: text().primaryKey(),
	participant_id: text().notNull(),
	device_id: text().notNull(),
	endpoint: text().notNull(),
	p256dh: text().notNull(),
	auth: text().notNull(),
	label: text().default("").notNull(),
	created_at: text().notNull(),
}, (table) => [
	index("idx_push_subscriptions_person").using("btree", table.participant_id.asc().nullsLast()),
	unique("push_subscriptions_endpoint_key").on(table.endpoint),	unique("push_subscriptions_rowid_key").on(table.rowid),]);

export const rescue_linksInEvalpg_2086_2_mxzuo0jn = evalpg_2086_2_mxzuo0jn.table("rescue_links", {
	rowid: bigint({ mode: 'number' }).generatedAlwaysAsIdentity(),
	id: text().primaryKey(),
	token_hash: text().notNull(),
	participant_id: text().notNull(),
	created_by: text().default("").notNull(),
	created_at: bigint({ mode: 'number' }).notNull(),
	expires_at: bigint({ mode: 'number' }).notNull(),
	used_at: bigint({ mode: 'number' }),
	used_device: text(),
}, (table) => [
	unique("rescue_links_rowid_key").on(table.rowid),	unique("rescue_links_token_hash_key").on(table.token_hash),]);

export const review_change_partsInEvalpg_2086_2_mxzuo0jn = evalpg_2086_2_mxzuo0jn.table("review_change_parts", {
	rowid: bigint({ mode: 'number' }).generatedAlwaysAsIdentity(),
	card_seq: bigint({ mode: 'number' }).notNull(),
	round_id: text().notNull(),
	file_index: bigint({ mode: 'number' }).notNull(),
	part: bigint({ mode: 'number' }).notNull(),
	lines: text().notNull(),
	expires_at: bigint({ mode: 'number' }).notNull(),
}, (table) => [
	primaryKey({ columns: [table.card_seq, table.round_id, table.file_index, table.part], name: "review_change_parts_pkey"}),
	index("idx_review_change_expiry").using("btree", table.expires_at.asc().nullsLast()),
	unique("review_change_parts_rowid_key").on(table.rowid),]);

export const review_change_setsInEvalpg_2086_2_mxzuo0jn = evalpg_2086_2_mxzuo0jn.table("review_change_sets", {
	rowid: bigint({ mode: 'number' }).generatedAlwaysAsIdentity(),
	card_seq: bigint({ mode: 'number' }).notNull(),
	round_id: text().notNull(),
	version: text().notNull(),
	manifest: text().notNull(),
}, (table) => [
	primaryKey({ columns: [table.card_seq, table.round_id], name: "review_change_sets_pkey"}),
	unique("review_change_sets_rowid_key").on(table.rowid),]);

export const schema_migrationsInEvalpg_2086_2_mxzuo0jn = evalpg_2086_2_mxzuo0jn.table("schema_migrations", {
	rowid: bigint({ mode: 'number' }).generatedAlwaysAsIdentity(),
	name: text().primaryKey(),
	applied_at: text().notNull(),
}, (table) => [
	unique("schema_migrations_rowid_key").on(table.rowid),]);

export const skill_allowsInEvalpg_2086_2_mxzuo0jn = evalpg_2086_2_mxzuo0jn.table("skill_allows", {
	rowid: bigint({ mode: 'number' }).generatedAlwaysAsIdentity(),
	ai_id: text().notNull(),
	skill_id: text().notNull(),
	by_id: text().notNull(),
	at: text().notNull(),
}, (table) => [
	primaryKey({ columns: [table.ai_id, table.skill_id], name: "skill_allows_pkey"}),
	unique("skill_allows_rowid_key").on(table.rowid),]);

export const skill_installsInEvalpg_2086_2_mxzuo0jn = evalpg_2086_2_mxzuo0jn.table("skill_installs", {
	rowid: bigint({ mode: 'number' }).generatedAlwaysAsIdentity(),
	ai_id: text().notNull(),
	skill_id: text().notNull(),
	at: text().notNull(),
	place: text(),
}, (table) => [
	primaryKey({ columns: [table.ai_id, table.skill_id], name: "skill_installs_pkey"}),
	index("idx_skill_installs_skill").using("btree", table.skill_id.asc().nullsLast()),
	unique("skill_installs_rowid_key").on(table.rowid),]);

export const skill_syncsInEvalpg_2086_2_mxzuo0jn = evalpg_2086_2_mxzuo0jn.table("skill_syncs", {
	rowid: bigint({ mode: 'number' }).generatedAlwaysAsIdentity(),
	ai_id: text().primaryKey(),
	requested_at: text(),
	requested_by: text(),
	started_at: text(),
	finished_at: text(),
	ok: bigint({ mode: 'number' }),
	last_line: text(),
	tool: text(),
	setup_sha: text(),
}, (table) => [
	unique("skill_syncs_rowid_key").on(table.rowid),]);

export const skill_usesInEvalpg_2086_2_mxzuo0jn = evalpg_2086_2_mxzuo0jn.table("skill_uses", {
	rowid: bigint({ mode: 'number' }).generatedAlwaysAsIdentity(),
	project: text().notNull(),
	name: text().notNull(),
	roles: text().default("[]").notNull(),
	by_id: text().notNull(),
	at: text().notNull(),
}, (table) => [
	primaryKey({ columns: [table.project, table.name], name: "skill_uses_pkey"}),
	index("idx_skill_uses_name").using("btree", table.name.asc().nullsLast()),
	unique("skill_uses_rowid_key").on(table.rowid),]);

export const skillsInEvalpg_2086_2_mxzuo0jn = evalpg_2086_2_mxzuo0jn.table("skills", {
	rowid: bigint({ mode: 'number' }).generatedAlwaysAsIdentity(),
	id: text().primaryKey(),
	project: text().notNull(),
	name: text().notNull(),
	version: bigint({ mode: 'number' }).notNull(),
	description: text().default("").notNull(),
	files: text().notNull(),
	sha256: text().notNull(),
	size: bigint({ mode: 'number' }).notNull(),
	has_scripts: bigint({ mode: 'number' }).default(0).notNull(),
	roles: text().default("[]").notNull(),
	status: text().notNull(),
	uploaded_by: text().notNull(),
	uploaded_at: text().notNull(),
	reviewed_by: text(),
	reviewed_at: text(),
	review_note: text(),
}, (table) => [
	index("idx_skills_status").using("btree", table.status.asc().nullsLast(), table.project.asc().nullsLast()),
	uniqueIndex("idx_skills_version").using("btree", table.project.asc().nullsLast(), table.name.asc().nullsLast(), table.version.asc().nullsLast()),
	unique("skills_rowid_key").on(table.rowid),]);

export const suggestionsInEvalpg_2086_2_mxzuo0jn = evalpg_2086_2_mxzuo0jn.table("suggestions", {
	rowid: bigint({ mode: 'number' }).generatedAlwaysAsIdentity(),
	id: bigint({ mode: 'number' }).primaryKey().generatedByDefaultAsIdentity(),
	kind: text().notNull(),
	from_id: text().notNull(),
	card_seq: bigint({ mode: 'number' }),
	payload: text().notNull(),
	basis_message_id: text(),
	why: text().default("").notNull(),
	request_id: text(),
	state: text().default("pending").notNull(),
	created_at: text().notNull(),
	resolved_by: text(),
	resolved_at: text(),
	result_card_seq: bigint({ mode: 'number' }),
}, (table) => [
	uniqueIndex("idx_suggestions_request").using("btree", table.from_id.asc().nullsLast(), table.request_id.asc().nullsLast()),
	index("idx_suggestions_state").using("btree", table.state.asc().nullsLast(), table.id.asc().nullsLast()),
	unique("suggestions_rowid_key").on(table.rowid),]);

export const workspace_membersInEvalpg_2086_2_mxzuo0jn = evalpg_2086_2_mxzuo0jn.table("workspace_members", {
	rowid: bigint({ mode: 'number' }).generatedAlwaysAsIdentity(),
	workspace_id: text().notNull(),
	participant_id: text().notNull(),
	role: text().default("member").notNull(),
	display_name: text(),
}, (table) => [
	primaryKey({ columns: [table.workspace_id, table.participant_id], name: "workspace_members_pkey"}),
	index("idx_workspace_members_actor").using("btree", table.participant_id.asc().nullsLast(), table.workspace_id.asc().nullsLast()),
	unique("workspace_members_rowid_key").on(table.rowid),]);

export const workspacesInEvalpg_2086_2_mxzuo0jn = evalpg_2086_2_mxzuo0jn.table("workspaces", {
	rowid: bigint({ mode: 'number' }).generatedAlwaysAsIdentity(),
	id: text().primaryKey(),
	name: text().default("").notNull(),
	create_projects: text().default("admins").notNull(),
	revision: bigint({ mode: 'number' }).default(0).notNull(),
	delete_own_messages: text().default("members").notNull(),
	recovery_days: bigint({ mode: 'number' }).default(30).notNull(),
	recovery_days_override: bigint({ mode: 'number' }),
}, (table) => [
	unique("workspaces_rowid_key").on(table.rowid),]);
export const pending_response_messagesInEvalpg_2086_2_mxzuo0jn = evalpg_2086_2_mxzuo0jn.view("pending_response_messages", {	notification_id: text(),
	recipient_id: text(),
	message_id: text(),
	project: text(),
	workspace_id: text(),
	created_at: text(),
}).as(sql`SELECT n.id AS notification_id, n.recipient_id, n.message_id, m.project, m.workspace_id, m.created_at FROM evalpg_2086_2_mxzuo0jn.notifications n JOIN evalpg_2086_2_mxzuo0jn.messages m ON m.id = n.message_id WHERE n.status = 'pending'::text AND m.deleted_at IS NULL AND strpos(m.reply_from, ('"'::text || n.recipient_id) || '"'::text) > 0 AND NOT (EXISTS ( SELECT 1 FROM evalpg_2086_2_mxzuo0jn.decision_resolutions r WHERE r.message_id = m.id)) AND (ltrim(m.text) !~~* '[需確認]%'::text OR NOT (EXISTS ( SELECT 1 FROM evalpg_2086_2_mxzuo0jn.participants recipient WHERE recipient.kind = 'human'::text AND strpos(m.reply_from, ('"'::text || recipient.id) || '"'::text) > 0)) OR NOT (EXISTS ( SELECT 1 FROM evalpg_2086_2_mxzuo0jn.messages r JOIN evalpg_2086_2_mxzuo0jn.participants p ON p.id = r.author_id WHERE r.reply_to = m.id AND r.deleted_at IS NULL AND (p.kind = 'human'::text OR p.kind = 'ai'::text AND p.role_key = 'PO'::text AND ltrim(r.text) ~~* '[決策紀錄%'::text))))`);