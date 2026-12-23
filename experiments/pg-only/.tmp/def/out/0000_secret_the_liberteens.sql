CREATE TABLE "t" (
	"id" integer PRIMARY KEY NOT NULL,
	"a" text COLLATE "C" DEFAULT '' NOT NULL,
	"b" text COLLATE "C" DEFAULT '{}',
	"c" text COLLATE "C" DEFAULT 'pending',
	"d" text COLLATE "C" DEFAULT '',
	"e" text COLLATE "C" DEFAULT 'x',
	"f" integer
);
--> statement-breakpoint
ALTER TABLE "t" ADD CONSTRAINT "t_f_t_id_fk" FOREIGN KEY ("f") REFERENCES "public"."t"("id") ON DELETE no action ON UPDATE no action;