require('dotenv').config({ quiet: true });
const { z } = require('zod');

const bool = (def) =>
  z
    .enum(['true', 'false'])
    .default(def ? 'true' : 'false')
    .transform((v) => v === 'true');

const schema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().positive().default(4000),
  // The PostgreSQL database (Neon in production).
  DATABASE_URL: z
    .string({ error: 'DATABASE_URL is required' })
    // pglite://<folder> runs a local database in a folder, for development without a Postgres server.
    .regex(/^(postgres(ql)?|pglite):\/\//i, 'Use a postgres:// or postgresql:// URL (or pglite://<folder> locally)'),
  CORS_ORIGINS: z.string().default('*'),
  TRUST_PROXY: bool(false),

  JWT_ACCESS_SECRET: z.string().min(32, 'JWT_ACCESS_SECRET must be at least 32 characters'),
  JWT_ACCESS_TTL: z.string().default('15m'),
  REFRESH_TOKEN_TTL_DAYS: z.coerce.number().int().positive().default(30),
  // Presenting the just-rotated refresh token again within this many seconds returns the session's
  // current pair (a retry after a crash or reload mid-refresh) instead of revoking it as theft. 0 = off.
  REFRESH_REUSE_GRACE_SECONDS: z.coerce.number().int().nonnegative().default(60),
  OTP_PEPPER: z.string().min(16, 'OTP_PEPPER must be at least 16 characters'),
  BCRYPT_ROUNDS: z.coerce.number().int().min(4).max(15).default(12),

  RESET_CODE_TTL_MINUTES: z.coerce.number().int().positive().default(10),
  RESET_CODE_MAX_ATTEMPTS: z.coerce.number().int().positive().default(5),
  RESET_CODE_RESEND_SECONDS: z.coerce.number().int().nonnegative().default(30),
  LOGIN_MAX_FAILED_ATTEMPTS: z.coerce.number().int().positive().default(5),
  LOGIN_LOCK_MINUTES: z.coerce.number().int().positive().default(15),

  RATE_LIMIT_ENABLED: bool(true),

  // Google sign-in: the OAuth "Web application" client ID, which is the audience of the app's ID tokens.
  // Unset = POST /auth/google answers 503 GOOGLE_NOT_CONFIGURED.
  GOOGLE_WEB_CLIENT_ID: z.string().optional(),

  // Profile photos are stored on Cloudinary. Uploads are refused until all three are set.
  CLOUDINARY_CLOUD_NAME: z.string().optional(),
  CLOUDINARY_API_KEY: z.string().optional(),
  CLOUDINARY_API_SECRET: z.string().optional(),
  CLOUDINARY_FOLDER: z.string().default('papolona/avatars'),
  // Vercel rejects request bodies over 4.5 MB, so keep this at 4 or below there.
  AVATAR_MAX_MB: z.coerce.number().positive().max(20).default(4),
  // Journal photos go to `${CLOUDINARY_JOURNAL_FOLDER}/<userId>`, so an entry can only attach the user's own uploads.
  CLOUDINARY_JOURNAL_FOLDER: z.string().default('papolona/journal'),
  // Creators' own artworks (for sale) go to `${CLOUDINARY_ART_FOLDER}/<userId>`, at most ART_MAX_MB each.
  CLOUDINARY_ART_FOLDER: z.string().default('papolona/art'),
  ART_MAX_MB: z.coerce.number().positive().default(10),
  // The same 4.5 MB Vercel request limit applies there; the app should shrink photos before uploading.
  JOURNAL_PHOTO_MAX_MB: z.coerce.number().positive().max(20).default(8),

  // Brevo HTTPS email API; when set it is used instead of SMTP (for hosts that block SMTP ports).
  BREVO_API_KEY: z.string().optional(),
  SMTP_HOST: z.string().optional(),
  SMTP_PORT: z.coerce.number().int().positive().default(587),
  SMTP_USER: z.string().optional(),
  SMTP_PASS: z.string().optional(),
  SMTP_SECURE: bool(false),
  MAIL_FROM: z.string().default('Papolona <no-reply@papolona.com>'),

  // ANU Quantum Random Numbers, used for Journal clue strings. Unset key = POST /clue-string answers 503.
  QRNG_API_URL: z.string().url().default('https://api.quantumnumbers.anu.edu.au?length=10&type=hex8&size=2'),
  QRNG_API_KEY: z.string().optional(),
  // There is no limit on readings, but each clue must be interpreted before the next is drawn.
  // The apprenticeship (probation): APPRENTICE_SINGLES Single series completed (each reading passed by the
  // judge), then APPRENTICE_TWINS Twin series, within APPRENTICE_DAYS of starting it: not done by then, they
  // start again from zero. Then the questionnaire and one Level 1 series, after which they choose a
  // membership. An apprentice inactive for APPRENTICE_INACTIVE_DAYS is advised to start again.
  APPRENTICE_SINGLES: z.coerce.number().int().nonnegative().default(10),
  APPRENTICE_TWINS: z.coerce.number().int().nonnegative().default(10),
  APPRENTICE_DAYS: z.coerce.number().int().positive().default(28),
  APPRENTICE_INACTIVE_DAYS: z.coerce.number().int().positive().default(60),

  // Membership is free once probation is complete. Members pay only to publish a completed series to
  // the public collective artwork.
  PAYMENTS_CURRENCY: z.string().length(3).default('USD'),
  // No real payment provider yet: true lets POST /series/:id/publish succeed without charging anyone.
  // false = publishing answers 503 PAYMENTS_UNAVAILABLE. Turn off before launch until a real provider is added.
  DEMO_PAYMENTS: bool(false),
  // Active membership: a member stays active this many days after each NFT conversion they pay for.
  ACTIVE_WINDOW_DAYS: z.coerce.number().int().positive().default(60),
  // The Sensitisation Package active membership asks for (provisional price, in PACKAGE_CURRENCY), plus
  // postage: the meditation stone, the Enigma Prism Triptych, initiation materials and a first advanced
  // reading sequence.
  PACKAGE_STONE_TRIPTYCH_CENTS: z.coerce.number().int().positive().default(15000),
  STONE_POSTAGE_CENTS: z.coerce.number().int().nonnegative().default(1500),
  PACKAGE_CURRENCY: z.string().length(3).default('EUR'),
  // The Château de Puycharnaud retreat: by application, a few places a year. Its price range (provisional)
  // is shown; nothing is charged when applying.
  RETREAT_DAYS: z.coerce.number().int().positive().default(3),
  RETREAT_PRICE_FROM_CENTS: z.coerce.number().int().positive().default(60000),
  RETREAT_PRICE_TO_CENTS: z.coerce.number().int().positive().default(150000),
  // The membership chosen at graduation, per month, in MEMBERSHIP_CURRENCY (provisional prices). All three
  // are free: Creators and Collectors keep a minimum balance instead (CREATOR_MIN_WALLET_CENTS,
  // COLLECTOR_MIN_WALLET_CENTS), and have terms (see membership/standing.js).
  MEMBERSHIP_EXPLORER_CENTS: z.coerce.number().int().nonnegative().default(0),
  MEMBERSHIP_CREATOR_CENTS: z.coerce.number().int().nonnegative().default(0),
  // A Creator (provisional or full, not a Creative Investor) keeps at least this many pennies: joining
  // needs it, and no spend may take them below it.
  CREATOR_MIN_WALLET_CENTS: z.coerce.number().int().nonnegative().default(5000),
  MEMBERSHIP_COLLECTOR_CENTS: z.coerce.number().int().nonnegative().default(0),
  MEMBERSHIP_CURRENCY: z.string().length(3).default('EUR'),
  // Papolona pennies (see pennies.service): 1 penny = 1 cent, so the *_CENTS prices above and the
  // conversion and listing prices are in pennies. Every new user starts with 1,000 (the column default).
  // What the everyday actions cost, the daily bonus, and the currency penny packs are sold in (the one
  // real-money purchase).
  PENNY_DAILY_BONUS: z.coerce.number().int().nonnegative().default(10),
  PENNY_READING_PRICE: z.coerce.number().int().nonnegative().default(10),
  PENNY_PROMPT_PRICE: z.coerce.number().int().nonnegative().default(5),
  // Papolona's advice on a failed reading (why it failed, how to improve it): shown only once paid for.
  PENNY_ADVICE_PRICE: z.coerce.number().int().nonnegative().default(10),
  PENNY_MESSAGE_REQUEST_PRICE: z.coerce.number().int().nonnegative().default(20),
  PENNY_PACK_CURRENCY: z.string().length(3).default('EUR'),
  // How often a Collector is reminded (by email) that they can start creating too.
  COLLECTOR_NUDGE_DAYS: z.coerce.number().int().positive().default(30),
  // A Creative Investor keeps at least this many pennies (no spend may take them below it).
  CREATIVE_INVESTOR_MIN_WALLET_CENTS: z.coerce.number().int().nonnegative().default(100000),
  // Creative Investor: giving at least this much to Papolona within 12 months (in MEMBERSHIP_CURRENCY cents,
  // real money) makes a member one for CREATIVE_INVESTOR_MONTHS; buying Mark Dolamore original art worth as
  // much is confirmed by the team, who grant it. Reminded this many days before it ends.
  CREATIVE_INVESTOR_CENTS: z.coerce.number().int().positive().default(5000000),
  CREATIVE_INVESTOR_MONTHS: z.coerce.number().int().positive().default(12),
  CREATIVE_INVESTOR_REMINDER_DAYS: z.coerce.number().int().positive().default(30),
  // Creators keep their membership by converting a series within each period of this many days, counted
  // from when they chose it; otherwise they return to Explorer. Demo values while no payment method is set up:
  STANDING_PERIOD_DAYS: z.coerce.number().int().positive().default(30),
  // Explorers complete a Level 1 series at least once every EXPLORER_PERIOD_DAYS (counted from when they
  // chose Explorer); they are reminded each of the last TERMS_COUNTDOWN_DAYS days.
  EXPLORER_PERIOD_DAYS: z.coerce.number().int().positive().default(30),
  TERMS_COUNTDOWN_DAYS: z.coerce.number().int().positive().default(3),
  // Collectors keep theirs by buying a member's NFT within each period of this many days, and by keeping at
  // least COLLECTOR_MIN_WALLET_CENTS pennies (no spend may take them below it). Missing
  // the period means an NFT bought for them at its starting price, or (when their pennies can't cover one)
  // their pennies donated to Papolona and the membership lost (see membership/collectorTerms.js).
  COLLECTOR_PERIOD_DAYS: z.coerce.number().int().positive().default(30),
  // A member who chooses Collector without COLLECTOR_MIN_WALLET_CENTS has this many days to fund it
  // (counting down each of the last TERMS_COUNTDOWN_DAYS); unfunded by then, they return to Explorer.
  COLLECTOR_FUND_GRACE_DAYS: z.coerce.number().positive().default(7),
  // A Collector is reminded this many days before their deadline (see membership/collectorTerms.js).
  COLLECTOR_REMINDER_DAYS: z.coerce.number().positive().default(3),
  COLLECTOR_MIN_WALLET_CENTS: z.coerce.number().int().nonnegative().default(100000),
  // Creator: the deposit suggested at the start of each period, for the conversions to come.
  CREATOR_DEPOSIT_CENTS: z.coerce.number().int().positive().default(9000),
  // Where each retreat application is emailed. Unset = the SMTP account (SMTP_USER), else MAIL_FROM's address.
  RETREAT_APPLICATIONS_EMAIL: z.string().email().optional(),
  // A failed reading is closed at once, but may be contested: reworked and judged again by the AI, up to
  // CONTEST_ATTEMPTS times within CONTEST_WINDOW_HOURS of failing; after that it has failed for good. A pass makes it a passed reading.
  CONTEST_WINDOW_HOURS: z.coerce.number().positive().default(2),
  CONTEST_ATTEMPTS: z.coerce.number().int().positive().default(2),
  // Papolona's share of each marketplace sale, in percent; the seller gets the rest.
  MARKET_FEE_PERCENT: z.coerce.number().int().min(0).max(100).default(50),
  // A new listing is first a Dutch auction for Collectors, for this many days (see market/dutch.js): from
  // the seller's starting price (AUCTION_START_MULTIPLE times the conversion price suggested), the price
  // drops every AUCTION_STEP_MINUTES down to AUCTION_FLOOR_MULTIPLE times the conversion price; the first
  // Collector to buy pays the price then. With no buyer by then it stays for sale to all at the floor.
  AUCTION_COLLECTOR_DAYS: z.coerce.number().positive().default(7),
  AUCTION_STEP_MINUTES: z.coerce.number().positive().default(60),
  AUCTION_START_MULTIPLE: z.coerce.number().positive().default(4),
  AUCTION_FLOOR_MULTIPLE: z.coerce.number().positive().default(2),
  // Listings from before the Dutch auction were ascending: each bid had to beat the highest so far by at
  // least this percent of it (and at least 100 pennies).
  AUCTION_MIN_INCREMENT_PERCENT: z.coerce.number().min(0).max(100).default(5),
  // Adoption: a completed emblem series its maker has not converted is protected for this many days; then
  // Collectors see its emblems and may adopt it for its conversion fee, after giving ADOPTION_NOTICE_HOURS'
  // notice (a request to see its readings). Its maker is warned ADOPTION_REMINDER_DAYS before protection
  // ends. An Explorer whose Level 1 is converted this way gets EXPLORER_SHARE_PERCENT of the conversion fee.
  ADOPTION_PROTECTION_DAYS: z.coerce.number().positive().default(30),
  ADOPTION_NOTICE_HOURS: z.coerce.number().positive().default(24),
  ADOPTION_REMINDER_DAYS: z.coerce.number().positive().default(3),
  EXPLORER_SHARE_PERCENT: z.coerce.number().int().min(0).max(100).default(20),
  // A reading must be completed (passed) within this long of drawing its clue, or it fails; a member's
  // series it was drawn in fails with it. A warning goes out READING_WARNING_MINUTES before the end.
  READING_WINDOW_HOURS: z.coerce.number().positive().default(2),
  READING_WARNING_MINUTES: z.coerce.number().positive().default(15),

  // The model that refines journal days and asks reflective questions about them.
  // Claude when ANTHROPIC_API_KEY is set; otherwise Ollama; empty OLLAMA_URL too = insights answer 503.
  ANTHROPIC_API_KEY: z.string().optional(),
  // Expo push notifications: only needed once "enhanced push security" is on for the Expo project.
  EXPO_ACCESS_TOKEN: z.string().optional(),
  ANTHROPIC_MODEL: z.string().default('claude-haiku-5-5'),
  OLLAMA_URL: z.string().default('http://localhost:11434'),
  OLLAMA_MODEL: z.string().default('beam:cloud'),
  AI_TIMEOUT_SECONDS: z.coerce.number().positive().default(90),

  // Emblem images: each reading that passes gets its own butterfly, made by OpenAI (see emblems.service).
  // Unset key = none are made, and the app shows its bundled butterflies.
  OPENAI_API_KEY: z.string().optional(),
  OPENAI_IMAGE_MODEL: z.string().optional(),
  CLOUDINARY_EMBLEM_FOLDER: z.string().default('papolona/emblems'),

  // Reminder emails. An always-on server (src/server.js) checks for due reminders every
  // REMINDER_POLL_SECONDS (0 = off). Serverless hosts instead need a scheduler calling
  // /api/v1/internal/cron/reminders with "Authorization: Bearer <CRON_SECRET>"; unset = that route is off.
  REMINDER_POLL_SECONDS: z.coerce.number().int().nonnegative().default(60),
  CRON_SECRET: z.string().min(16, 'Use at least 16 characters.').optional(),
});

const parsed = schema.safeParse(process.env);
if (!parsed.success) {
  const issues = parsed.error.issues.map((i) => `  - ${i.path.join('.')}: ${i.message}`).join('\n');
  // eslint-disable-next-line no-console
  console.error(`Invalid environment configuration:\n${issues}`);
  process.exit(1);
}

module.exports = parsed.data;
