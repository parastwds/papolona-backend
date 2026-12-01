ALTER TABLE "clue_draws" ADD COLUMN "failed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "clue_draws" ADD COLUMN "contest_attempts" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
-- Readings that failed before: closed from their last judgement, so they can be contested for 90 days from then.
UPDATE "clue_draws" SET "failed_at" = "judged_at" WHERE "verdict" = 'fail' AND "judged_at" IS NOT NULL;