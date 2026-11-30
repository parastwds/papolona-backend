CREATE TABLE "nft_offers" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"series_id" uuid NOT NULL,
	"buyer_id" uuid NOT NULL,
	"owner_id" uuid NOT NULL,
	"amount" integer NOT NULL,
	"message" text DEFAULT '' NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"answered_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "nft_offers_status_check" CHECK ("nft_offers"."status" in ('pending', 'accepted', 'declined', 'withdrawn', 'cancelled')),
	CONSTRAINT "nft_offers_amount_check" CHECK ("nft_offers"."amount" > 0),
	CONSTRAINT "nft_offers_message_length" CHECK (char_length("nft_offers"."message") <= 500)
);
--> statement-breakpoint
CREATE TABLE "creator_artworks" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"creator_id" uuid NOT NULL,
	"title" text NOT NULL,
	"description" text DEFAULT '' NOT NULL,
	"image_public_id" text NOT NULL,
	"image_width" integer,
	"image_height" integer,
	"edition_size" integer NOT NULL,
	"price_cents" integer NOT NULL,
	"status" text DEFAULT 'published' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "creator_artworks_status_check" CHECK ("creator_artworks"."status" in ('published', 'withdrawn')),
	CONSTRAINT "creator_artworks_title_length" CHECK (char_length("creator_artworks"."title") between 1 and 80),
	CONSTRAINT "creator_artworks_description_length" CHECK (char_length("creator_artworks"."description") <= 1000),
	CONSTRAINT "creator_artworks_edition_check" CHECK ("creator_artworks"."edition_size" between 1 and 100),
	CONSTRAINT "creator_artworks_price_check" CHECK ("creator_artworks"."price_cents" > 0)
);
--> statement-breakpoint
CREATE TABLE "artwork_editions" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"artwork_id" uuid NOT NULL,
	"buyer_id" uuid NOT NULL,
	"number" integer NOT NULL,
	"price_cents" integer NOT NULL,
	"payment_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "penny_transactions" DROP CONSTRAINT "penny_transactions_reason_check";--> statement-breakpoint
ALTER TABLE "payments" DROP CONSTRAINT "payments_purpose_check";--> statement-breakpoint
ALTER TABLE "nft_offers" ADD CONSTRAINT "nft_offers_series_id_nft_series_id_fk" FOREIGN KEY ("series_id") REFERENCES "public"."nft_series"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "nft_offers" ADD CONSTRAINT "nft_offers_buyer_id_users_id_fk" FOREIGN KEY ("buyer_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "nft_offers" ADD CONSTRAINT "nft_offers_owner_id_users_id_fk" FOREIGN KEY ("owner_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "creator_artworks" ADD CONSTRAINT "creator_artworks_creator_id_users_id_fk" FOREIGN KEY ("creator_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "artwork_editions" ADD CONSTRAINT "artwork_editions_artwork_id_creator_artworks_id_fk" FOREIGN KEY ("artwork_id") REFERENCES "public"."creator_artworks"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "artwork_editions" ADD CONSTRAINT "artwork_editions_buyer_id_users_id_fk" FOREIGN KEY ("buyer_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "artwork_editions" ADD CONSTRAINT "artwork_editions_payment_id_payments_id_fk" FOREIGN KEY ("payment_id") REFERENCES "public"."payments"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "nft_offers_one_pending_idx" ON "nft_offers" USING btree ("series_id","buyer_id") WHERE "nft_offers"."status" = 'pending';--> statement-breakpoint
CREATE INDEX "nft_offers_owner_idx" ON "nft_offers" USING btree ("owner_id","status","created_at");--> statement-breakpoint
CREATE INDEX "nft_offers_buyer_idx" ON "nft_offers" USING btree ("buyer_id","created_at");--> statement-breakpoint
CREATE INDEX "creator_artworks_creator_idx" ON "creator_artworks" USING btree ("creator_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "artwork_editions_number_idx" ON "artwork_editions" USING btree ("artwork_id","number");--> statement-breakpoint
CREATE INDEX "artwork_editions_buyer_idx" ON "artwork_editions" USING btree ("buyer_id","created_at");--> statement-breakpoint
ALTER TABLE "penny_transactions" ADD CONSTRAINT "penny_transactions_reason_check" CHECK ("penny_transactions"."reason" in ('welcome', 'daily_bonus', 'pack', 'reading', 'clue_prompt', 'message_request', 'conversion', 'membership', 'collector_fee', 'stone', 'donation', 'nft_purchase', 'bid_hold', 'bid_refund', 'nft_sale', 'refund', 'migration', 'offer_hold', 'offer_refund', 'art_edition', 'art_sale'));--> statement-breakpoint
ALTER TABLE "payments" ADD CONSTRAINT "payments_purpose_check" CHECK ("payments"."purpose" in ('membership', 'publish', 'conversion', 'nft_purchase', 'stone', 'wallet_deposit', 'collector_fee', 'donation', 'penny_pack', 'art_edition'));