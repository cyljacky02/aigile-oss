CREATE TABLE "t" (
	"id" integer PRIMARY KEY,
	"a" text COLLATE "C" NOT NULL,
	"b" text COLLATE "C" DEFAULT {},
	"c" text COLLATE "C" DEFAULT pending,
	"d" text COLLATE "C" DEFAULT '',
	"e" text COLLATE "C" DEFAULT 'x',
	"f" integer
);
--> statement-breakpoint
ALTER TABLE "t" ADD CONSTRAINT "t_f_t_id_fkey" FOREIGN KEY ("f") REFERENCES "t"("id");