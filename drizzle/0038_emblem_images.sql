CREATE TABLE "emblem_images" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"series_id" uuid NOT NULL,
	"tile_index" integer NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"public_id" text,
	"model" text,
	"attempts" integer DEFAULT 0 NOT NULL,
	"next_attempt_at" timestamp with time zone NOT NULL,
	"started_at" timestamp with time zone,
	"last_error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "emblem_images_status_check" CHECK ("emblem_images"."status" in ('pending', 'generating', 'ready', 'failed'))
);
--> statement-breakpoint
ALTER TABLE "emblem_images" ADD CONSTRAINT "emblem_images_series_id_nft_series_id_fk" FOREIGN KEY ("series_id") REFERENCES "public"."nft_series"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "emblem_images_series_tile_idx" ON "emblem_images" USING btree ("series_id","tile_index");--> statement-breakpoint
CREATE INDEX "emblem_images_due_idx" ON "emblem_images" USING btree ("next_attempt_at") WHERE "emblem_images"."status" in ('pending', 'generating');