/**
 * PostgreSQL schema (Drizzle).
 * After changing it, run `npm run db:generate` to write a new migration into ./drizzle.
 *
 * Ids are UUIDv7 made by Postgres 18's uuidv7(): time-ordered, so "newest first" can sort by id.
 * Allowed values (status, source...) are CHECK constraints, which are easier to change than enum types.
 */
const { sql } = require('drizzle-orm');
const { pgTable, uuid, text, integer, serial, boolean, timestamp, jsonb, doublePrecision, index, uniqueIndex, check, primaryKey } =
  require('drizzle-orm/pg-core');

const id = () => uuid('id').primaryKey().default(sql`uuidv7()`);
const at = (name) => timestamp(name, { withTimezone: true, mode: 'date' });
const createdAt = () => at('created_at').notNull().defaultNow();
const updatedAt = () => at('updated_at').notNull().defaultNow();
const oneOf = (column, values) => sql`${column} in (${sql.join(values.map((v) => sql.raw(`'${v}'`)), sql`, `)})`;

const USER_STATUSES = ['probation', 'member', 'suspended', 'deleted'];
// Chosen at graduation: what the member pays for and the benefits they get (see membership.service).
const MEMBERSHIP_TYPES = ['explorer', 'creator', 'collector'];
const REVOKE_REASONS = ['logout', 'logout_all', 'password_changed', 'password_reset', 'token_reuse', 'account_deleted'];

const questionnaires = pgTable('questionnaires', {
  id: id(),
  version: integer('version').notNull().unique(),
  isActive: boolean('is_active').notNull().default(false),
  // showCohortToUser, cohorts, tieBreakQuestions, tieBreak, readinessTiers, questions: always read as one document.
  definition: jsonb('definition').notNull(),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
});

const users = pgTable(
  'users',
  {
    id: id(),
    name: text('name').notNull(),
    email: text('email').notNull().unique(),
    phone: text('phone').unique(), // E.164; NULLs do not clash
    // ISO 3166-1 alpha-2 country of `phone`, derived on every write (db/postgres/users.js). Feeds the community map.
    phoneCountry: text('phone_country'),
    passwordHash: text('password_hash').notNull(),
    role: text('role').notNull().default('user'),
    status: text('status').notNull().default('probation'),
    emailVerifiedAt: at('email_verified_at'),
    cohort: text('cohort'),
    readinessTier: text('readiness_tier'),
    segmentTags: text('segment_tags').array().notNull().default(sql`'{}'::text[]`),
    // No foreign key: submissions point back at users, and the link is checked in code.
    questionnaireSubmissionId: uuid('questionnaire_submission_id'),

    profileBio: text('profile_bio').notNull().default(''),
    profileCountry: text('profile_country'),
    profileTimezone: text('profile_timezone'),
    profileAvatarUrl: text('profile_avatar_url'),
    profileAvatarPublicId: text('profile_avatar_public_id'),

    notifyReadingReminders: boolean('notify_reading_reminders').notNull().default(true),
    notifySequenceDeadline: boolean('notify_sequence_deadline').notNull().default(true),
    notifyProductUpdates: boolean('notify_product_updates').notNull().default(true),
    notifyMarketing: boolean('notify_marketing').notNull().default(false),
    // Push notifications, by category (see push.service), on until the user turns one off.
    pushReadings: boolean('push_readings').notNull().default(true),
    pushMessages: boolean('push_messages').notNull().default(true),
    pushMarket: boolean('push_market').notNull().default(true),
    pushMembership: boolean('push_membership').notNull().default(true),
    reminderTime: text('reminder_time').notNull().default('09:00'),
    // The user's local date (YYYY-MM-DD) the daily reading reminder was last emailed: at most one a day.
    readingReminderSentOn: text('reading_reminder_sent_on'),
    language: text('language').notNull().default('en'),

    legalTermsVersion: text('legal_terms_version'),
    legalPrivacyVersion: text('legal_privacy_version'),
    legalAcceptedAt: at('legal_accepted_at'),

    // No longer used: the timer of the retired clue cooldown, kept so old rows stay readable.
    nextClueAt: at('next_clue_at'),
    // When the user paid for membership and their status became 'member'; null before that.
    memberSince: at('member_since'),
    // The membership the member chose at graduation (MEMBERSHIP_TYPES); null for members from before the
    // choice existed, and for apprentices.
    membershipType: text('membership_type'),
    // When the current membership type was chosen: its first two-month period starts here.
    membershipTypeSince: at('membership_type_since'),
    // The user's balance in Papolona pennies (see pennies.service): every new user starts with 1,000.
    // Everything in the app is paid in pennies; pennies are the one thing bought with real money.
    walletCents: integer('wallet_cents').notNull().default(1000),
    // When the user last claimed the daily penny bonus (one a UTC day).
    dailyBonusAt: at('daily_bonus_at'),
    // When a Creator became a full Creator: their first Level 1 conversion. Null while provisional (and for
    // anyone who never was a Creator); kept after switching away, so returning Creators are full at once.
    creatorConfirmedAt: at('creator_confirmed_at'),
    // When a Collector was last emailed that they can start creating too.
    collectorNudgedAt: at('collector_nudged_at'),
    // The deadline (to buy a member's NFT) a Collector was last reminded of, so each is reminded once.
    collectorReminderFor: at('collector_reminder_for'),
    // When the user last lost Collector for failing its terms: rejoining then needs an NFT bought at once.
    collectorLapsedAt: at('collector_lapsed_at'),
    // A Collector who chose it without the minimum has until then to fund it (null once funded); the
    // countdown day they were last reminded on, so each of the last days is reminded once.
    collectorFundBy: at('collector_fund_by'),
    collectorFundRemindedAt: at('collector_fund_reminded_at'),
    // When a full Creator last lost Creator for missing a conversion: their next non-practice reading,
    // with the minimum balance, makes them a Creator again.
    creatorLapsedAt: at('creator_lapsed_at'),
    // The Explorer's Level 1 deadline they were last reminded on (each of the last days once).
    explorerRemindedAt: at('explorer_reminded_at'),
    // When the apprenticeship's clock started (null: at sign-up). Singles and Twins not done within
    // APPRENTICE_DAYS of it start again from zero, which restarts it.
    apprenticeStartedAt: at('apprentice_started_at'),
    // When an inactive apprentice was last advised to start again (see reminders).
    apprenticeInactiveRemindedAt: at('apprentice_inactive_reminded_at'),
    // Creative Investor until then (see creativeInvestor.js); null if never. The end the user was last
    // reminded of, so each end is reminded once.
    creativeInvestorUntil: at('creative_investor_until'),
    creativeInvestorReminderFor: at('creative_investor_reminder_for'),
    // The end of the active window the user was last emailed a "convert an NFT to stay active" nudge for.
    activeReminderFor: at('active_reminder_for'),
    failedLoginAttempts: integer('failed_login_attempts').notNull().default(0),
    lockUntil: at('lock_until'),
    passwordChangedAt: at('password_changed_at'),
    lastLoginAt: at('last_login_at'),
    deletedAt: at('deleted_at'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    check('users_role_check', oneOf(t.role, ['user', 'admin'])),
    check('users_status_check', oneOf(t.status, USER_STATUSES)),
    check('users_membership_type_check', sql`${t.membershipType} is null or ${oneOf(t.membershipType, MEMBERSHIP_TYPES)}`),
    check('users_name_length', sql`char_length(${t.name}) <= 80`),
    check('users_wallet_nonnegative', sql`${t.walletCents} >= 0`),
    check('users_bio_length', sql`char_length(${t.profileBio}) <= 500`),
    index('users_status_idx').on(t.status),
    index('users_cohort_idx').on(t.cohort),
  ],
);

const userIdentities = pgTable(
  'user_identities',
  {
    userId: uuid('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
    provider: text('provider').notNull(),
    providerId: text('provider_id').notNull(),
    email: text('email'),
    linkedAt: at('linked_at').notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ name: 'user_identities_pkey', columns: [t.provider, t.providerId] }),
    check('user_identities_provider_check', oneOf(t.provider, ['google'])),
    index('user_identities_user_idx').on(t.userId),
  ],
);

const sessions = pgTable(
  'sessions',
  {
    id: id(),
    userId: uuid('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
    family: text('family').notNull(),
    tokenHash: text('token_hash').notNull().unique(),
    previousTokenHashes: text('previous_token_hashes').array().notNull().default(sql`'{}'::text[]`), // never sent to clients
    expiresAt: at('expires_at').notNull(),
    lastUsedAt: at('last_used_at').notNull().defaultNow(),
    revokedAt: at('revoked_at'),
    revokedReason: text('revoked_reason'),
    ip: text('ip'),
    userAgent: text('user_agent'),
    platform: text('platform'),
    appVersion: text('app_version'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    check('sessions_revoked_reason_check', sql`${t.revokedReason} is null or ${oneOf(t.revokedReason, REVOKE_REASONS)}`),
    index('sessions_user_idx').on(t.userId),
    index('sessions_family_idx').on(t.family),
    index('sessions_previous_token_hashes_idx').using('gin', t.previousTokenHashes),
  ],
);

// Emailed 6-digit codes: only the HMAC of the code is stored.
const codeColumns = () => ({
  id: id(),
  userId: uuid('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  codeHash: text('code_hash').notNull(),
  expiresAt: at('expires_at').notNull(),
  attempts: integer('attempts').notNull().default(0),
  usedAt: at('used_at'),
  invalidatedAt: at('invalidated_at'),
  ip: text('ip'),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
});

const passwordResets = pgTable('password_resets', codeColumns(), (t) => [index('password_resets_user_idx').on(t.userId, t.createdAt)]);

const pendingChanges = pgTable(
  'pending_changes',
  {
    ...codeColumns(),
    type: text('type').notNull(),
    value: text('value'), // new email, new phone (null = remove), or new password hash
    sentTo: text('sent_to').notNull(),
  },
  (t) => [
    check('pending_changes_type_check', oneOf(t.type, ['password', 'email', 'phone'])),
    index('pending_changes_user_type_idx').on(t.userId, t.type, t.createdAt),
  ],
);

const questionnaireSubmissions = pgTable(
  'questionnaire_submissions',
  {
    id: id(),
    questionnaireId: uuid('questionnaire_id').notNull().references(() => questionnaires.id),
    questionnaireVersion: integer('questionnaire_version').notNull(),
    answers: jsonb('answers').notNull(), // [{ questionKey, optionKeys }]
    scores: jsonb('scores').notNull(), // [{ cohort, score }]
    cohort: text('cohort').notNull(),
    readinessScore: doublePrecision('readiness_score'),
    readinessTier: text('readiness_tier'),
    tags: text('tags').array().notNull().default(sql`'{}'::text[]`),
    linkedUserId: uuid('linked_user_id').references(() => users.id, { onDelete: 'set null' }),
    linkedAt: at('linked_at'),
    deviceId: text('device_id'),
    ip: text('ip'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    index('questionnaire_submissions_cohort_idx').on(t.cohort),
    index('questionnaire_submissions_readiness_tier_idx').on(t.readinessTier),
    index('questionnaire_submissions_linked_user_idx').on(t.linkedUserId),
  ],
);

const legalAcceptances = pgTable(
  'legal_acceptances',
  {
    id: id(),
    userId: uuid('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
    document: text('document').notNull(),
    version: text('version').notNull(),
    context: text('context').notNull(),
    acceptedAt: at('accepted_at').notNull().defaultNow(),
    ip: text('ip'),
    userAgent: text('user_agent'),
  },
  (t) => [
    check('legal_acceptances_document_check', oneOf(t.document, ['terms', 'privacy'])),
    check('legal_acceptances_context_check', oneOf(t.context, ['register', 'reaccept'])),
    index('legal_acceptances_user_idx').on(t.userId),
  ],
);

/**
 * Single row (key = 'app') read by the Splash screen: force-update, maintenance mode, and the current
 * Terms / Privacy versions (the text is in the app). Defaults are in src/db/appConfig.js.
 */
const appConfig = pgTable('app_config', {
  key: text('key').primaryKey().default('app'),
  config: jsonb('config').notNull(), // minSupportedVersion, latestVersion, storeUrls, maintenance, supportEmail, legal
  createdAt: createdAt(),
  updatedAt: updatedAt(),
});

const SERIES_STATUSES = ['active', 'completed', 'abandoned', 'failed'];
const SERIES_RARITIES = ['common', 'epic', 'mythic', 'legendary'];
const MINT_CHOICES = ['keep', 'mint', 'mint_poc'];
const BADGES = ['intuitive_insight', 'curated_collection', 'archive_edition', 'master_collection', 'founder'];

// A member's series: a run of 1, 2, 3, 6, 12 or 24 readings. Each reading the judge passes reveals one
// tile of the artwork's grid (rows x cols = length); the longer the series, the rarer it is. Completing
// a 3+ series earns a badge; 12 and 24 also unlock mint rights. A series has failed, and is lost, when a
// reading in it fails all its attempts or is not completed in time ('abandoned': the older deadline rule).
const nftSeries = pgTable(
  'nft_series',
  {
    id: id(),
    userId: uuid('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
    length: integer('length').notNull(),
    rows: integer('rows').notNull(),
    cols: integer('cols').notNull(),
    rarity: text('rarity').notNull(),
    status: text('status').notNull().default('active'),
    // The placeholder artwork the NFT will show, until generated artwork exists (a key the app maps to an image).
    artworkKey: text('artwork_key').notNull(),
    // Every tile index (0 .. length-1) in the random order they are revealed; kept from the app.
    revealOrder: integer('reveal_order').array().notNull(),
    // The tiles revealed so far, in the order they were revealed.
    revealedTiles: integer('revealed_tiles').array().notNull().default(sql`'{}'::integer[]`),
    startedAt: at('started_at').notNull(),
    lastReadingAt: at('last_reading_at'),
    // The next reading must be drawn by then, or the series is abandoned.
    deadlineAt: at('deadline_at').notNull(),
    completedAt: at('completed_at'),
    abandonedAt: at('abandoned_at'),
    failedAt: at('failed_at'),
    // Added to the public collective artwork (a paid publish), or null.
    publishedAt: at('published_at'),
    publishPaymentId: uuid('publish_payment_id').references(() => payments.id, { onDelete: 'set null' }),
    // What the member chose for a mint-eligible (12/24) series: keep in the gallery, mint, or mint + POC.
    // Recorded only; there is no on-chain minting yet.
    mintChoice: text('mint_choice'),
    mintChoiceAt: at('mint_choice_at'),
    // The member who made it. user_id is who owns it now: an NFT bought on the marketplace changes hands.
    creatorId: uuid('creator_id').references(() => users.id, { onDelete: 'set null' }),
    // Converted into an NFT (a paid conversion, demo payments for now), or null.
    convertedAt: at('converted_at'),
    conversionPaymentId: uuid('conversion_payment_id').references(() => payments.id, { onDelete: 'set null' }),
    // Adopted: a Collector paid its conversion fee after its maker's protection ended (see adoption), and
    // from whom. The maker stays creator_id.
    adoptedAt: at('adopted_at'),
    adoptedFrom: uuid('adopted_from').references(() => users.id, { onDelete: 'set null' }),
    // When its maker was told its protection is about to end (once).
    protectionRemindedAt: at('protection_reminded_at'),
    // Its reference number: a running number across Papolona, and the membership it was made under
    // (EX Explorer, CR Creator, CO Collector, UN Universal, ME a member from before memberships existed).
    // Shown as e.g. CR3-00042 (membership, level, number).
    refSeq: serial('ref_seq'),
    refCode: text('ref_code').notNull().default('ME'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    check('nft_series_length_check', sql`${t.length} in (1, 2, 3, 6, 12, 24)`),
    check('nft_series_mint_choice_check', sql`${t.mintChoice} is null or ${oneOf(t.mintChoice, MINT_CHOICES)}`),
    index('nft_series_published_idx').on(t.publishedAt.desc()).where(sql`${t.publishedAt} is not null`),
    check('nft_series_grid_check', sql`${t.rows} * ${t.cols} = ${t.length}`),
    check('nft_series_rarity_check', oneOf(t.rarity, SERIES_RARITIES)),
    check('nft_series_status_check', oneOf(t.status, SERIES_STATUSES)),
    // One series at a time.
    uniqueIndex('nft_series_one_active_idx').on(t.userId).where(sql`${t.status} = 'active'`),
    index('nft_series_user_idx').on(t.userId, t.startedAt),
  ],
);

const EMBLEM_IMAGE_STATUSES = ['pending', 'generating', 'ready', 'failed'];

// The butterfly made for each tile a series reveals (see emblems.service): queued as its reading passes,
// made in the background, then kept on Cloudinary. A tile without one shows a butterfly bundled in the app.
const emblemImages = pgTable(
  'emblem_images',
  {
    id: id(),
    seriesId: uuid('series_id').notNull().references(() => nftSeries.id, { onDelete: 'cascade' }),
    tileIndex: integer('tile_index').notNull(),
    status: text('status').notNull().default('pending'),
    // Set once it is ready.
    publicId: text('public_id'),
    model: text('model'),
    // How many times it was tried, and when it may be tried (again).
    attempts: integer('attempts').notNull().default(0),
    nextAttemptAt: at('next_attempt_at').notNull(),
    // When the attempt under way started: one left behind by a server that stopped is taken over.
    startedAt: at('started_at'),
    lastError: text('last_error'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    check('emblem_images_status_check', oneOf(t.status, EMBLEM_IMAGE_STATUSES)),
    uniqueIndex('emblem_images_series_tile_idx').on(t.seriesId, t.tileIndex),
    index('emblem_images_due_idx').on(t.nextAttemptAt).where(sql`${t.status} in ('pending', 'generating')`),
  ],
);

const clueDraws = pgTable(
  'clue_draws',
  {
    id: id(),
    userId: uuid('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
    clue: text('clue').notNull(),
    // What the user asked before drawing; '' for draws made before questions existed.
    question: text('question').notNull().default(''),
    generatedAt: at('generated_at').notNull(),
    nextAvailableAt: at('next_available_at').notNull(),
    // The user's interpretation of the clue and the AI judge's verdict on it (the latest attempt), all null
    // until it is judged. A fail closes the reading (failedAt) until a contest passes it.
    interpretation: text('interpretation'),
    interpretationSource: text('interpretation_source'),
    verdict: text('verdict'),
    // { parts: [{ part, meaning }], feedback, model } from the judge.
    judgement: jsonb('judgement'),
    judgedAt: at('judged_at'),
    // How many times the interpretation has been judged, contests included.
    attempts: integer('attempts').notNull().default(0),
    // When the reading failed (its first fail closes it); kept if a contest later passes it.
    failedAt: at('failed_at'),
    // Contests: how many times a failed reading was reworked and judged again (CONTEST_ATTEMPTS at most,
    // within CONTEST_WINDOW_HOURS of failedAt), and when the last one was.
    contestAttempts: integer('contest_attempts').notNull().default(0),
    // When the "minutes left to complete it" warning was emailed (null until then).
    deadlineWarnedAt: at('deadline_warned_at'),
    // How eerie (uncanny, synchronous) and how satisfying the reading felt, 1–10: rated by the user after
    // the reading, and by the AI judge from the interpretation. Null until rated.
    userEeriness: integer('user_eeriness'),
    userSatisfaction: integer('user_satisfaction'),
    ratedAt: at('rated_at'),
    aiEeriness: integer('ai_eeriness'),
    aiSatisfaction: integer('ai_satisfaction'),
    // The NFT series this reading was drawn in, if any, and the tile its pass revealed (null until then).
    seriesId: uuid('series_id').references(() => nftSeries.id, { onDelete: 'set null' }),
    tileIndex: integer('tile_index'),
    // The AI prompt the user asked for by tapping the clue: { options: [{ parts: [{ part, meaning }] }], model }.
    // One per clue (tapping again shows the same choices); each counts against the monthly allowance.
    prompt: jsonb('prompt'),
    promptedAt: at('prompted_at'),
    // contestText: from when a contest was a message emailed to Papolona (no longer written).
    contestText: text('contest_text'),
    contestedAt: at('contested_at'),
    // When the user paid for Papolona's advice on the reading's latest failed judgement: the advice is shown
    // for judgements made before then. A later contest that fails again has new advice, unpaid.
    adviceAt: at('advice_at'),
  },
  (t) => [
    index('clue_draws_user_generated_idx').on(t.userId, t.generatedAt.desc()),
    index('clue_draws_user_prompted_idx').on(t.userId, t.promptedAt).where(sql`${t.promptedAt} is not null`),
    check('clue_draws_verdict_check', sql`${t.verdict} is null or ${t.verdict} in ('pass', 'fail')`),
    check(
      'clue_draws_source_check',
      sql`${t.interpretationSource} is null or ${t.interpretationSource} in ('text', 'voice')`,
    ),
    check(
      'clue_draws_ratings_check',
      sql`coalesce(${t.userEeriness}, 1) between 1 and 10 and coalesce(${t.userSatisfaction}, 1) between 1 and 10 and coalesce(${t.aiEeriness}, 1) between 1 and 10 and coalesce(${t.aiSatisfaction}, 1) between 1 and 10`,
    ),
  ],
);

// Achievement badges: one per completed 3+ series (series_id set), and the founder badge for the first
// mint-eligible completions (at most one per user).
const userBadges = pgTable(
  'user_badges',
  {
    id: id(),
    userId: uuid('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
    seriesId: uuid('series_id').references(() => nftSeries.id, { onDelete: 'cascade' }),
    badge: text('badge').notNull(),
    awardedAt: at('awarded_at').notNull().defaultNow(),
  },
  (t) => [
    check('user_badges_badge_check', oneOf(t.badge, BADGES)),
    uniqueIndex('user_badges_series_badge_idx').on(t.seriesId, t.badge),
    uniqueIndex('user_badges_one_founder_idx').on(t.userId).where(sql`${t.badge} = 'founder'`),
    index('user_badges_user_idx').on(t.userId, t.awardedAt),
  ],
);

// membership: the old one-time fee (membership is free now); publish: adding a series to the collective artwork.
// wallet_deposit: money put into the member's (demo) wallet; collector_fee: the Collector's old two-monthly fee (no longer
// charged);
// donation: a gift to Papolona from any user.
// penny_pack: Papolona pennies bought with real money, the only real-money payment; the others are paid in
// pennies (provider 'pennies', currency PNY, amountCents in pennies) and kept here for standing and receipts.
const PAYMENT_PURPOSES = [
  'membership',
  'publish',
  'conversion',
  'nft_purchase',
  'stone',
  'wallet_deposit',
  'collector_fee',
  'donation',
  'penny_pack',
  // An edition of a Creator's own artwork (see creatorArtworks), paid in pennies.
  'art_edition',
  // A Collector adopting another member's unconverted series: its conversion fee (see adoptionRequests).
  'adoption',
];
const PAYMENT_PROVIDERS = ['demo', 'pennies'];
const PAYMENT_STATUSES = ['succeeded', 'failed', 'refunded'];

// Money the user paid. Only the demo provider exists
// for now; a real one (Stripe, Razorpay…) adds its name and fills providerRef with its payment id.
const payments = pgTable(
  'payments',
  {
    id: id(),
    userId: uuid('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
    purpose: text('purpose').notNull(),
    amountCents: integer('amount_cents').notNull(),
    currency: text('currency').notNull(),
    provider: text('provider').notNull(),
    providerRef: text('provider_ref'),
    status: text('status').notNull(),
    // The payer's billing info when they paid (see billingProfiles), for receipts; null if none was saved.
    billing: jsonb('billing'),
    createdAt: createdAt(),
  },
  (t) => [
    check('payments_purpose_check', oneOf(t.purpose, PAYMENT_PURPOSES)),
    check('payments_provider_check', oneOf(t.provider, PAYMENT_PROVIDERS)),
    check('payments_status_check', oneOf(t.status, PAYMENT_STATUSES)),
    check('payments_amount_check', sql`${t.amountCents} > 0`),
    index('payments_user_idx').on(t.userId, t.createdAt),
  ],
);

// Applications for the Château de Puycharnaud retreat: one per user, reviewed by the team.
const RETREAT_STATUSES = ['pending', 'accepted', 'declined'];
const retreatApplications = pgTable(
  'retreat_applications',
  {
    id: id(),
    userId: uuid('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
    motivation: text('motivation').notNull(),
    status: text('status').notNull().default('pending'),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex('retreat_applications_user_idx').on(t.userId),
    check('retreat_applications_status_check', oneOf(t.status, RETREAT_STATUSES)),
  ],
);

// Who pays: one billing profile per user, set in Settings and used for every payment (and to fill the
// package's postal address).
const billingProfiles = pgTable('billing_profiles', {
  userId: uuid('user_id')
    .primaryKey()
    .references(() => users.id, { onDelete: 'cascade' }),
  fullName: text('full_name').notNull(),
  email: text('email').notNull(),
  phone: text('phone').notNull().default(''),
  addressLine1: text('address_line1').notNull(),
  addressLine2: text('address_line2').notNull().default(''),
  city: text('city').notNull(),
  postcode: text('postcode').notNull(),
  country: text('country').notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

// The package active membership asks for: one order per user, shipped to this address. stone_triptych is
// the meditation stone and the giclée triptych; retreat adds a meditative stay at Château de Puycharnaud.
const ORDER_PACKAGES = ['stone_triptych', 'retreat'];
const stoneOrders = pgTable(
  'stone_orders',
  {
    id: id(),
    userId: uuid('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
    paymentId: uuid('payment_id').references(() => payments.id, { onDelete: 'set null' }),
    package: text('package').notNull().default('stone_triptych'),
    recipientName: text('recipient_name').notNull(),
    addressLine1: text('address_line1').notNull(),
    addressLine2: text('address_line2').notNull().default(''),
    city: text('city').notNull(),
    postcode: text('postcode').notNull(),
    country: text('country').notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex('stone_orders_user_idx').on(t.userId),
    check('stone_orders_package_check', oneOf(t.package, ORDER_PACKAGES)),
  ],
);

// parked: a Dutch auction that ended without a buyer; the NFT stays its owner's, open to offers.
const LISTING_STATUSES = ['active', 'sold', 'cancelled', 'parked'];

// The marketplace: an active member offers one of their NFTs at a price. A sale moves the NFT to the
// buyer; the seller gets their share and Papolona keeps fee_cents. A listing opens as an auction for
// Collectors until collectors_until (bids in nft_bids, the highest wins); with no bids by then it is open
// to everyone at price_cents. Listings from before auctions have no collectors_until: open to everyone.
const nftListings = pgTable(
  'nft_listings',
  {
    id: id(),
    seriesId: uuid('series_id').notNull().references(() => nftSeries.id, { onDelete: 'cascade' }),
    sellerId: uuid('seller_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
    // A Dutch auction's floor (its price once the auction ends); once sold, what the buyer paid. For a
    // listing from before the Dutch auction, its starting price (the winning bid once sold).
    priceCents: integer('price_cents').notNull(),
    // Where a Dutch auction's price starts, dropping to priceCents (see market/dutch.js); null for the
    // ascending auctions from before.
    startPriceCents: integer('start_price_cents'),
    collectorsUntil: at('collectors_until'),
    currency: text('currency').notNull(),
    status: text('status').notNull().default('active'),
    buyerId: uuid('buyer_id').references(() => users.id, { onDelete: 'set null' }),
    salePaymentId: uuid('sale_payment_id').references(() => payments.id, { onDelete: 'set null' }),
    feeCents: integer('fee_cents'),
    sellerProceedsCents: integer('seller_proceeds_cents'),
    soldAt: at('sold_at'),
    cancelledAt: at('cancelled_at'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    check('nft_listings_status_check', oneOf(t.status, LISTING_STATUSES)),
    check('nft_listings_price_check', sql`${t.priceCents} > 0`),
    // One open listing per NFT.
    uniqueIndex('nft_listings_one_active_idx').on(t.seriesId).where(sql`${t.status} = 'active'`),
    index('nft_listings_active_idx').on(t.status, t.createdAt),
    index('nft_listings_seller_idx').on(t.sellerId, t.createdAt),
  ],
);

// Collectors' bids on a listing during its auction. Each must beat the highest so far.
const nftBids = pgTable(
  'nft_bids',
  {
    id: id(),
    listingId: uuid('listing_id').notNull().references(() => nftListings.id, { onDelete: 'cascade' }),
    bidderId: uuid('bidder_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
    amountCents: integer('amount_cents').notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    check('nft_bids_amount_check', sql`${t.amountCents} > 0`),
    index('nft_bids_listing_idx').on(t.listingId, t.amountCents),
  ],
);

const REMINDER_REPEATS = ['none', 'daily', 'weekly', 'monthly'];

// The user's own reminders from the Journal, emailed when due.
const reminders = pgTable(
  'reminders',
  {
    id: id(),
    userId: uuid('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
    title: text('title').notNull(),
    note: text('note').notNull().default(''),
    // The first time it was set for; repeats keep this local time of day in `timeZone`.
    startsAt: at('starts_at').notNull(),
    // When it is next due (the dispatcher moves this on after each repeat).
    remindAt: at('remind_at').notNull(),
    repeat: text('repeat').notNull().default('none'),
    timeZone: text('time_zone').notNull(),
    // False once a one-off reminder has been sent, or when the user pauses it.
    active: boolean('active').notNull().default(true),
    lastSentAt: at('last_sent_at'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    check('reminders_repeat_check', oneOf(t.repeat, REMINDER_REPEATS)),
    check('reminders_title_length', sql`char_length(${t.title}) between 1 and 120`),
    check('reminders_note_length', sql`char_length(${t.note}) <= 1000`),
    index('reminders_due_idx').on(t.active, t.remindAt),
    index('reminders_user_idx').on(t.userId, t.remindAt),
  ],
);

const journalEntries = pgTable(
  'journal_entries',
  {
    id: id(),
    userId: uuid('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
    text: text('text').notNull(),
    source: text('source').notNull(),
    // Made by the app, so a retried create returns the same entry instead of a duplicate.
    clientId: text('client_id').notNull(),
    // The clue this entry was sealed with; null while the entry is still open.
    clueDrawId: uuid('clue_draw_id').references(() => clueDraws.id, { onDelete: 'set null' }),
    // [{ publicId, url, width, height }]: Cloudinary photos, the url built by the server from the publicId.
    photos: jsonb('photos').notNull().default([]),
    createdAt: createdAt(),
  },
  (t) => [
    check('journal_entries_source_check', oneOf(t.source, ['text', 'voice'])),
    uniqueIndex('journal_entries_user_client_idx').on(t.userId, t.clientId),
    index('journal_entries_user_id_idx').on(t.userId, t.id.desc()),
    index('journal_entries_user_clue_idx').on(t.userId, t.clueDrawId),
  ],
);

/**
 * The AI reading of one day of a user's journal: the entries refined into one reflection, and reflective questions.
 * `entriesHash` records which entries it was made from, so it is regenerated only when they change.
 */
const journalInsights = pgTable(
  'journal_insights',
  {
    id: id(),
    userId: uuid('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
    day: text('day').notNull(), // YYYY-MM-DD in the user's time zone
    entriesHash: text('entries_hash').notNull(),
    refined: text('refined').notNull(),
    // Reflective questions about the day. The column keeps its first name (key_points), from
    // before the AI asked questions, so no migration was needed.
    questions: text('key_points').array().notNull().default(sql`'{}'::text[]`),
    model: text('model').notNull(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    uniqueIndex('journal_insights_user_day_idx').on(t.userId, t.day),
    check('journal_insights_day_format', sql`${t.day} ~ '^\\d{4}-\\d{2}-\\d{2}$'`),
  ],
);

const DM_STATUSES = ['pending', 'accepted', 'declined'];

// Direct messages: one thread per pair of users (user_a is the smaller id, user_b the larger). It opens as
// a message request from requested_by; once the other accepts, both can write. Each side's read_at marks
// what they have seen.
const dmThreads = pgTable(
  'dm_threads',
  {
    id: id(),
    userA: uuid('user_a').notNull().references(() => users.id, { onDelete: 'cascade' }),
    userB: uuid('user_b').notNull().references(() => users.id, { onDelete: 'cascade' }),
    requestedBy: uuid('requested_by').notNull().references(() => users.id, { onDelete: 'cascade' }),
    status: text('status').notNull().default('pending'),
    acceptedAt: at('accepted_at'),
    lastMessageAt: at('last_message_at'),
    userAReadAt: at('user_a_read_at'),
    userBReadAt: at('user_b_read_at'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    uniqueIndex('dm_threads_pair_idx').on(t.userA, t.userB),
    index('dm_threads_user_b_idx').on(t.userB),
    check('dm_threads_status_check', oneOf(t.status, DM_STATUSES)),
    check('dm_threads_order_check', sql`${t.userA} < ${t.userB}`),
  ],
);

const dmMessages = pgTable(
  'dm_messages',
  {
    id: id(),
    threadId: uuid('thread_id').notNull().references(() => dmThreads.id, { onDelete: 'cascade' }),
    senderId: uuid('sender_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
    text: text('text').notNull(),
    createdAt: createdAt(),
  },
  (t) => [index('dm_messages_thread_idx').on(t.threadId, t.createdAt)],
);

// A user blocking another: neither can message the other, and they stop appearing to each other in search.
const userBlocks = pgTable(
  'user_blocks',
  {
    blockerId: uuid('blocker_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
    blockedId: uuid('blocked_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
    createdAt: createdAt(),
  },
  (t) => [primaryKey({ columns: [t.blockerId, t.blockedId] }), index('user_blocks_blocked_idx').on(t.blockedId)],
);

const ACCESS_STATUSES = ['pending', 'approved', 'denied'];

// A member asking to see another member's readings and NFTs on their profile. The owner approves or denies.
const profileAccess = pgTable(
  'profile_access',
  {
    id: id(),
    ownerId: uuid('owner_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
    viewerId: uuid('viewer_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
    status: text('status').notNull().default('pending'),
    answeredAt: at('answered_at'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    uniqueIndex('profile_access_pair_idx').on(t.ownerId, t.viewerId),
    index('profile_access_owner_status_idx').on(t.ownerId, t.status),
    check('profile_access_status_check', oneOf(t.status, ACCESS_STATUSES)),
  ],
);

// Every change to a user's penny balance, signed (+ earned, − spent), with the balance after it.
const PENNY_REASONS = [
  'welcome',
  'daily_bonus',
  'pack',
  'reading',
  'clue_prompt',
  // Papolona's advice on a failed reading.
  'advice',
  'message_request',
  'conversion',
  'membership',
  'collector_fee',
  'stone',
  'donation',
  'nft_purchase',
  'bid_hold',
  'bid_refund',
  'nft_sale',
  'refund',
  'migration',
  // An offer on a member's NFT holds the buyer's pennies until it is answered or withdrawn.
  'offer_hold',
  'offer_refund',
  // An edition of a Creator's artwork: the buyer pays, the Creator gets their share.
  'art_edition',
  'art_sale',
  // Adopting a series (its conversion fee), and the Explorer's share of that fee when the series was theirs
  // (conversion_share). 'royalty' is no longer paid: makers once earned one on later sales of adopted series.
  'adoption',
  'royalty',
  'conversion_share',
  // A Collector who could not keep their terms: their remaining pennies go to Papolona as a donation.
  'collector_forfeit',
];
const pennyTransactions = pgTable(
  'penny_transactions',
  {
    id: id(),
    userId: uuid('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
    amount: integer('amount').notNull(),
    reason: text('reason').notNull(),
    // What it was for (a draw, a listing, a series, a payment…), when there is one.
    refId: uuid('ref_id'),
    balanceAfter: integer('balance_after').notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    check('penny_transactions_reason_check', oneOf(t.reason, PENNY_REASONS)),
    check('penny_transactions_amount_check', sql`${t.amount} <> 0`),
    index('penny_transactions_user_idx').on(t.userId, t.createdAt),
  ],
);

// An offer to buy a member's NFT, made from their profile. It holds the buyer's pennies while pending;
// the owner accepts (the NFT and the pennies change hands) or declines, or the buyer withdraws it.
const OFFER_STATUSES = ['pending', 'accepted', 'declined', 'withdrawn', 'cancelled'];
const nftOffers = pgTable(
  'nft_offers',
  {
    id: id(),
    seriesId: uuid('series_id').notNull().references(() => nftSeries.id, { onDelete: 'cascade' }),
    buyerId: uuid('buyer_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
    // Who owned the NFT when the offer was made: only they can answer it.
    ownerId: uuid('owner_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
    amount: integer('amount').notNull(),
    message: text('message').notNull().default(''),
    status: text('status').notNull().default('pending'),
    answeredAt: at('answered_at'),
    createdAt: createdAt(),
  },
  (t) => [
    check('nft_offers_status_check', oneOf(t.status, OFFER_STATUSES)),
    check('nft_offers_amount_check', sql`${t.amount} > 0`),
    check('nft_offers_message_length', sql`char_length(${t.message}) <= 500`),
    // One pending offer per buyer and NFT.
    uniqueIndex('nft_offers_one_pending_idx').on(t.seriesId, t.buyerId).where(sql`${t.status} = 'pending'`),
    index('nft_offers_owner_idx').on(t.ownerId, t.status, t.createdAt),
    index('nft_offers_buyer_idx').on(t.buyerId, t.createdAt),
  ],
);

// A Collector asking a member to reveal the readings of one of their unconverted series, once its 30-day
// protection has ended. The owner has 24 hours (expires_at) to approve or deny; silence counts as no.
// Once answered or expired, the Collector may adopt it for its conversion fee ('adopted'); the series' other
// requests are then 'cancelled'. One request per Collector and series.
const ADOPTION_STATUSES = ['pending', 'approved', 'denied', 'adopted', 'cancelled'];
const adoptionRequests = pgTable(
  'adoption_requests',
  {
    id: id(),
    seriesId: uuid('series_id').notNull().references(() => nftSeries.id, { onDelete: 'cascade' }),
    collectorId: uuid('collector_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
    ownerId: uuid('owner_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
    status: text('status').notNull().default('pending'),
    // Whether the owner let the Collector see the readings (kept after an adoption).
    revealed: boolean('revealed').notNull().default(false),
    expiresAt: at('expires_at').notNull(),
    answeredAt: at('answered_at'),
    createdAt: createdAt(),
  },
  (t) => [
    check('adoption_requests_status_check', oneOf(t.status, ADOPTION_STATUSES)),
    uniqueIndex('adoption_requests_pair_idx').on(t.seriesId, t.collectorId),
    index('adoption_requests_owner_idx').on(t.ownerId, t.status, t.createdAt),
    index('adoption_requests_collector_idx').on(t.collectorId, t.createdAt),
  ],
);

// A Creator's own artwork, uploaded to their gallery and sold as one copy (editionSize: copies,
// each at priceCents pennies). Withdrawn ones are no longer for sale. Artworks from before may
// have several numbered copies, of which those sold stay with their buyers.
const ARTWORK_STATUSES = ['published', 'withdrawn'];
const creatorArtworks = pgTable(
  'creator_artworks',
  {
    id: id(),
    creatorId: uuid('creator_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
    title: text('title').notNull(),
    description: text('description').notNull().default(''),
    imagePublicId: text('image_public_id').notNull(),
    imageWidth: integer('image_width'),
    imageHeight: integer('image_height'),
    editionSize: integer('edition_size').notNull(),
    priceCents: integer('price_cents').notNull(),
    status: text('status').notNull().default('published'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    check('creator_artworks_status_check', oneOf(t.status, ARTWORK_STATUSES)),
    check('creator_artworks_title_length', sql`char_length(${t.title}) between 1 and 80`),
    check('creator_artworks_description_length', sql`char_length(${t.description}) <= 1000`),
    check('creator_artworks_edition_check', sql`${t.editionSize} between 1 and 100`),
    check('creator_artworks_price_check', sql`${t.priceCents} > 0`),
    index('creator_artworks_creator_idx').on(t.creatorId, t.createdAt),
  ],
);

// A copy of a Creator's artwork that someone bought (numbered in the order they were bought).
const artworkEditions = pgTable(
  'artwork_editions',
  {
    id: id(),
    artworkId: uuid('artwork_id').notNull().references(() => creatorArtworks.id, { onDelete: 'cascade' }),
    buyerId: uuid('buyer_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
    number: integer('number').notNull(),
    priceCents: integer('price_cents').notNull(),
    paymentId: uuid('payment_id').references(() => payments.id, { onDelete: 'set null' }),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex('artwork_editions_number_idx').on(t.artworkId, t.number),
    index('artwork_editions_buyer_idx').on(t.buyerId, t.createdAt),
  ],
);

// The Expo push token of each device the user signed in on, tied to that sign-in: signing out of it (or
// every device) removes it, and only tokens of live sessions are sent to.
const pushTokens = pgTable(
  'push_tokens',
  {
    id: id(),
    userId: uuid('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
    sessionId: uuid('session_id').references(() => sessions.id, { onDelete: 'cascade' }),
    token: text('token').notNull(),
    platform: text('platform'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [uniqueIndex('push_tokens_token_idx').on(t.token), index('push_tokens_user_idx').on(t.userId)],
);

// Expo push tickets awaiting their receipt (checked about 15 minutes after sending), so tokens of
// uninstalled apps (DeviceNotRegistered) are dropped.
const pushTickets = pgTable(
  'push_tickets',
  {
    id: text('id').primaryKey(),
    token: text('token').notNull(),
    createdAt: createdAt(),
  },
  (t) => [index('push_tickets_created_idx').on(t.createdAt)],
);

module.exports = {
  pushTokens,
  pushTickets,
  nftOffers,
  creatorArtworks,
  artworkEditions,
  pennyTransactions,
  PENNY_REASONS,
  questionnaires,
  users,
  userIdentities,
  sessions,
  passwordResets,
  pendingChanges,
  questionnaireSubmissions,
  adoptionRequests,
  legalAcceptances,
  appConfig,
  clueDraws,
  journalEntries,
  journalInsights,
  reminders,
  REMINDER_REPEATS,
  payments,
  nftSeries,
  emblemImages,
  userBadges,
  stoneOrders,
  billingProfiles,
  retreatApplications,
  nftListings,
  nftBids,
  dmThreads,
  dmMessages,
  userBlocks,
  profileAccess,
  MINT_CHOICES,
  BADGES,
};
