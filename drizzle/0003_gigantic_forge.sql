CREATE TABLE "app_config" (
	"id" integer PRIMARY KEY DEFAULT 1 NOT NULL,
	"data" jsonb NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "app_config_singleton" CHECK ("app_config"."id" = 1)
);
--> statement-breakpoint
CREATE TABLE "stage_states" (
	"project_id" uuid NOT NULL,
	"stage_id" text NOT NULL,
	"status" text NOT NULL,
	"phase" text,
	"cache_key" text,
	"pid" integer,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "stage_states_project_id_stage_id_pk" PRIMARY KEY("project_id","stage_id")
);
--> statement-breakpoint
ALTER TABLE "projects" ADD COLUMN "termbase_gate" text;--> statement-breakpoint
ALTER TABLE "projects" ADD COLUMN "subs_gate" text;--> statement-breakpoint
ALTER TABLE "projects" ADD COLUMN "config" jsonb;--> statement-breakpoint
ALTER TABLE "stage_states" ADD CONSTRAINT "stage_states_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;