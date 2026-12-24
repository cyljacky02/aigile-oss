// What a Drizzle column can carry beyond its SQL type: allowed values, JSON content, camelCase names, 0/1 as boolean
import { bigint, customType, pgTable, text } from "drizzle-orm/pg-core";

const flag = customType<{ data: boolean; driverData: number }>({
  dataType: () => "bigint",
  fromDriver: (value) => Number(value) === 1,
  toDriver: (value) => (value ? 1 : 0),
});
const json = <Content>() =>
  customType<{ data: Content; driverData: string }>({
    dataType: () => 'text COLLATE "C"',
    fromDriver: (value) => JSON.parse(value) as Content,
    toDriver: (value) => JSON.stringify(value),
  })();

export interface BatchContent {
  cards: string[];
  actions: ("pushMain" | "migrate" | "deploy")[];
}
export const batches = pgTable("batches", {
  id: text("id").primaryKey(),
  project: text("project").notNull(),
  version: bigint("version", { mode: "number" }).notNull(),
  status: text("status", { enum: ["open", "released", "cancelled"] }).notNull(),
  content: json<BatchContent>().notNull(),
  createdBy: text("created_by").notNull(),
  createdAt: text("created_at").notNull(),
  updatedBy: text("updated_by").notNull(),
  updatedAt: text("updated_at").notNull(),
});
export const projects = pgTable("projects", {
  id: text("id").primaryKey(),
  archived: flag("archived").notNull(),
});
