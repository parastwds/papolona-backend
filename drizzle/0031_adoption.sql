CREATE TABLE "adoption_requests" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"series_id" uuid NOT NULL,
	"collector_id" uuid NOT NULL,
	"owner_id" uuid NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"revealed" boolean DEFAULT false NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"answered_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "adoption_requests_status_check" CHECK ("adoption_requests"."status" in ('pending', 'approved', 'denied', 'adopted', 'cancelled'))
);
--> statement-breakpoint
ALTER TABLE "penny_transactions" DROP CONSTRAINT "penny_transactions_reason_check";--> statement-breakpoint
ALTER TABLE "payments" DROP CONSTRAINT "payments_purpose_check";--> statement-breakpoint
ALTER TABLE "nft_series" ADD COLUMN "adopted_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "nft_series" ADD COLUMN "adopted_from" uuid;--> statement-breakpoint
ALTER TABLE "nft_series" ADD COLUMN "protection_reminded_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "adoption_requests" ADD CONSTRAINT "adoption_requests_series_id_nft_series_id_fk" FOREIGN KEY ("series_id") REFERENCES "public"."nft_series"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "adoption_requests" ADD CONSTRAINT "adoption_requests_collector_id_users_id_fk" FOREIGN KEY ("collector_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "adoption_requests" ADD CONSTRAINT "adoption_requests_owner_id_users_id_fk" FOREIGN KEY ("owner_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "adoption_requests_pair_idx" ON "adoption_requests" USING btree ("series_id","collector_id");--> statement-breakpoint
CREATE INDEX "adoption_requests_owner_idx" ON "adoption_requests" USING btree ("owner_id","status","created_at");--> statement-breakpoint
CREATE INDEX "adoption_requests_collector_idx" ON "adoption_requests" USING btree ("collector_id","created_at");--> statement-breakpoint
ALTER TABLE "nft_series" ADD CONSTRAINT "nft_series_adopted_from_users_id_fk" FOREIGN KEY ("adopted_from") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "penny_transactions" ADD CONSTRAINT "penny_transactions_reason_check" CHECK ("penny_transactions"."reason" in ('welcome', 'daily_bonus', 'pack', 'reading', 'clue_prompt', 'message_request', 'conversion', 'membership', 'collector_fee', 'stone', 'donation', 'nft_purchase', 'bid_hold', 'bid_refund', 'nft_sale', 'refund', 'migration', 'offer_hold', 'offer_refund', 'art_edition', 'art_sale', 'adoption', 'royalty'));--> statement-breakpoint
ALTER TABLE "payments" ADD CONSTRAINT "payments_purpose_check" CHECK ("payments"."purpose" in ('membership', 'publish', 'conversion', 'nft_purchase', 'stone', 'wallet_deposit', 'collector_fee', 'donation', 'penny_pack', 'art_edition', 'adoption'));