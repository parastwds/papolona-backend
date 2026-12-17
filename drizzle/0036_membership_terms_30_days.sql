ALTER TABLE "users" ADD COLUMN "collector_fund_by" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "collector_fund_reminded_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "creator_lapsed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "explorer_reminded_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "apprentice_started_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "apprentice_inactive_reminded_at" timestamp with time zone;