// The five slices every alternative implements. Row shapes are the ones the production modules read today.
import type { Tables } from "./tables.ts";

export type Statement = [sql: string, args: unknown[]];
export type Dialect = "sqlite" | "pg";

/** How a prototype reaches a database. write() is one transaction and passes the restore lock. */
export interface Exec {
  dialect: Dialect;
  all<Row>(statement: Statement): Promise<Row[]>;
  /** Rows as arrays, for libraries that map columns by position */
  values(statement: Statement): Promise<unknown[][]>;
  write(statements: Statement[]): Promise<{ changes: number; rows: Record<string, unknown>[] }[]>;
}

export interface AuditFilter {
  workspace: string;
  allowed: string[];
  project?: string;
  action?: string;
  actorId?: string;
  from?: string;
  until?: string;
  before?: number;
  limit: number;
}
export type AuditRow = Pick<Tables["audit_log"], "seq" | "action" | "actor_id" | "project" | "target_id" | "at" | "detail">;
export type CardRow = Pick<
  Tables["cards"],
  "seq" | "project" | "proj_no" | "title" | "type" | "status" | "created_at" | "done_at" | "verified_at" | "updated_at"
> & { flow_id: string | null; snapshot: string | null; state: string | null };
export type LogRow = Pick<Tables["card_log"], "card_seq" | "at" | "by_id" | "via" | "text">;
export type StepRow = Pick<Tables["card_steps"], "card_seq" | "flow_id" | "step_id" | "status" | "at">;
export type TemplateRow = Pick<Tables["project_templates"], "id" | "name" | "visibility" | "statuses_json">;
export type DeliveryRow = Tables["flow_deliveries"];
export interface NewDelivery {
  id: string;
  project: string;
  conn_id: string | null;
  conn_name: string | null;
  kind: string;
  event: string;
  card_seq?: number | null;
  card_key?: string | null;
  input: unknown;
  max_tries: number;
  created_at: number;
}
export interface Outcome {
  ok?: boolean;
  targetHash?: string | null;
  request?: unknown;
  response?: string | null;
  status?: number | null;
  ms?: number | null;
  error?: string | null;
  replayable?: boolean;
}
export type DeliveryMeta = Omit<NewDelivery, "input" | "max_tries"> & { tries: number };

export type NewMessage = Pick<Tables["messages"], "id" | "author_id" | "text" | "project" | "request_id" | "created_at">;

export interface Queries {
  projectIds(workspace: string): Promise<{ id: string }[]>;
  auditRows(filter: AuditFilter): Promise<AuditRow[]>;
  timingCohort(project: string, since: string, only: { actor?: string; flow?: string; type?: string }): Promise<CardRow[]>;
  timingLogs(cards: number[]): Promise<LogRow[]>;
  timingSteps(cards: number[]): Promise<StepRow[]>;
  templateList(workspace: string): Promise<TemplateRow[]>;
  templateFind(workspace: string, id: string): Promise<TemplateRow | null>;
  templateInsert(workspace: string, row: TemplateRow): Promise<void>;
  /** Changes the row only while it still equals `row`; returns how many rows changed */
  templateUpdate(workspace: string, row: TemplateRow, set: Partial<Omit<TemplateRow, "id">> & { retired_at?: string }): Promise<number>;
  /** The message and its deliveries are saved together or not at all */
  messageWithDeliveries(message: NewMessage, deliveries: NewDelivery[]): Promise<void>;
  /** The same INSERT, not executed, for production code that builds its own db.batch */
  deliveryStatement(row: NewDelivery): Statement;
  deliveryRecord(meta: DeliveryMeta, out: Outcome, state: string): Promise<number>;
  deliveryClaim(id: string, now: number, retryMs: number): Promise<number>;
  deliveryFinish(row: Pick<DeliveryRow, "id" | "tries">, out: Outcome, card: string | null, nextAt: number | null): Promise<number>;
  deliveryDue(now: number, count: number): Promise<{ id: string }[]>;
  deliveryGet(id: string): Promise<DeliveryRow | null>;
  deliveryExpire(before: number): Promise<number>;
  /** INSERT … RETURNING */
  addCardNote(card: number, at: string, by: string, text: string): Promise<number>;
}
export const json = (value: unknown) => (value ? JSON.stringify(value) : null);
