const { and, eq, ne, gt, inArray, isNull, lt, lte, or, sql } = require('drizzle-orm');
const { db } = require('./connection');
const { users: U, userIdentities: I, pennyTransactions: T } = require('./schema');
const { translateDuplicate, pickColumns } = require('./shared');
const { countryOfPhone } = require('../../utils/phoneCountry');

const TOP_LEVEL = {
  name: 'name',
  email: 'email',
  phone: 'phone',
  passwordHash: 'passwordHash',
  role: 'role',
  status: 'status',
  emailVerifiedAt: 'emailVerifiedAt',
  cohort: 'cohort',
  readinessTier: 'readinessTier',
  segmentTags: 'segmentTags',
  questionnaireSubmission: 'questionnaireSubmissionId',
  memberSince: 'memberSince',
  membershipType: 'membershipType',
  membershipTypeSince: 'membershipTypeSince',
  walletCents: 'walletCents',
  dailyBonusAt: 'dailyBonusAt',
  creatorConfirmedAt: 'creatorConfirmedAt',
  collectorNudgedAt: 'collectorNudgedAt',
  collectorReminderFor: 'collectorReminderFor',
  collectorLapsedAt: 'collectorLapsedAt',
  collectorFundBy: 'collectorFundBy',
  collectorFundRemindedAt: 'collectorFundRemindedAt',
  creatorLapsedAt: 'creatorLapsedAt',
  explorerRemindedAt: 'explorerRemindedAt',
  apprenticeStartedAt: 'apprenticeStartedAt',
  apprenticeInactiveRemindedAt: 'apprenticeInactiveRemindedAt',
  creativeInvestorUntil: 'creativeInvestorUntil',
  creativeInvestorReminderFor: 'creativeInvestorReminderFor',
  failedLoginAttempts: 'failedLoginAttempts',
  lockUntil: 'lockUntil',
  passwordChangedAt: 'passwordChangedAt',
  lastLoginAt: 'lastLoginAt',
  deletedAt: 'deletedAt',
  readingReminderSentOn: 'readingReminderSentOn',
};
const PROFILE = { bio: 'profileBio', country: 'profileCountry', timezone: 'profileTimezone', avatarUrl: 'profileAvatarUrl', avatarPublicId: 'profileAvatarPublicId' };
const NOTIFICATIONS = {
  readingReminders: 'notifyReadingReminders',
  sequenceDeadline: 'notifySequenceDeadline',
  productUpdates: 'notifyProductUpdates',
  marketing: 'notifyMarketing',
};
const PUSH = { readings: 'pushReadings', messages: 'pushMessages', market: 'pushMarket', membership: 'pushMembership' };
const SETTINGS = { reminderTime: 'reminderTime', language: 'language' };
const LEGAL = { termsVersion: 'legalTermsVersion', privacyVersion: 'legalPrivacyVersion', acceptedAt: 'legalAcceptedAt' };
const NESTED = new Set(['profile', 'settings', 'legal', 'identities']);

/** The same nested user object the services use, as table columns. Only the given fields are included. */
function toColumns(changes) {
  const unknown = Object.keys(changes).filter((k) => !(k in TOP_LEVEL) && !NESTED.has(k));
  if (unknown.length) throw new Error(`Unknown user fields: ${unknown.join(', ')}`);
  return {
    ...pickColumns(changes, TOP_LEVEL),
    // The phone's country always follows the phone, whichever route changes it.
    ...(changes.phone !== undefined ? { phoneCountry: countryOfPhone(changes.phone) } : {}),
    ...pickColumns(changes.profile, PROFILE),
    ...pickColumns(changes.settings?.notifications, NOTIFICATIONS),
    ...pickColumns(changes.settings?.push, PUSH),
    ...pickColumns(changes.settings, SETTINGS),
    ...pickColumns(changes.legal, LEGAL),
  };
}

function toUser(row, identities, { secrets }) {
  if (!row) return null;
  const user = {
    id: row.id,
    name: row.name,
    email: row.email,
    phone: row.phone,
    identities: identities.map((i) => ({ provider: i.provider, providerId: i.providerId, email: i.email, linkedAt: i.linkedAt })),
    role: row.role,
    status: row.status,
    emailVerifiedAt: row.emailVerifiedAt,
    cohort: row.cohort,
    readinessTier: row.readinessTier,
    segmentTags: row.segmentTags,
    questionnaireSubmission: row.questionnaireSubmissionId,
    profile: {
      bio: row.profileBio,
      country: row.profileCountry,
      timezone: row.profileTimezone,
      avatarUrl: row.profileAvatarUrl,
      avatarPublicId: row.profileAvatarPublicId,
    },
    settings: {
      notifications: {
        readingReminders: row.notifyReadingReminders,
        sequenceDeadline: row.notifySequenceDeadline,
        productUpdates: row.notifyProductUpdates,
        marketing: row.notifyMarketing,
      },
      // Push notifications by category.
      push: {
        readings: row.pushReadings ?? true,
        messages: row.pushMessages ?? true,
        market: row.pushMarket ?? true,
        membership: row.pushMembership ?? true,
      },
      reminderTime: row.reminderTime,
      language: row.language,
    },
    legal: { termsVersion: row.legalTermsVersion, privacyVersion: row.legalPrivacyVersion, acceptedAt: row.legalAcceptedAt },
    memberSince: row.memberSince,
    membershipType: row.membershipType ?? null,
    membershipTypeSince: row.membershipTypeSince ?? null,
    walletCents: row.walletCents ?? 0,
    dailyBonusAt: row.dailyBonusAt ?? null,
    creatorConfirmedAt: row.creatorConfirmedAt ?? null,
    collectorReminderFor: row.collectorReminderFor ?? null,
    collectorLapsedAt: row.collectorLapsedAt ?? null,
    collectorFundBy: row.collectorFundBy ?? null,
    collectorFundRemindedAt: row.collectorFundRemindedAt ?? null,
    creatorLapsedAt: row.creatorLapsedAt ?? null,
    explorerRemindedAt: row.explorerRemindedAt ?? null,
    apprenticeStartedAt: row.apprenticeStartedAt ?? null,
    apprenticeInactiveRemindedAt: row.apprenticeInactiveRemindedAt ?? null,
    collectorNudgedAt: row.collectorNudgedAt ?? null,
    creativeInvestorUntil: row.creativeInvestorUntil ?? null,
    creativeInvestorReminderFor: row.creativeInvestorReminderFor ?? null,
    passwordChangedAt: row.passwordChangedAt,
    lastLoginAt: row.lastLoginAt,
    deletedAt: row.deletedAt,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
  if (secrets) {
    user.passwordHash = row.passwordHash;
    user.failedLoginAttempts = row.failedLoginAttempts;
    user.lockUntil = row.lockUntil;
  }
  return user;
}

async function load(where, { secrets = false } = {}) {
  const [row] = await db().select().from(U).where(where).limit(1);
  if (!row) return null;
  const identities = await db().select().from(I).where(eq(I.userId, row.id));
  return toUser(row, identities, { secrets });
}

const taken = async (column, value, exceptId) => {
  const rows = await db()
    .select({ id: U.id })
    .from(U)
    .where(and(eq(column, value), exceptId ? ne(U.id, exceptId) : undefined))
    .limit(1);
  return rows.length > 0;
};

module.exports = {
  findById(id, { secrets = false } = {}) {
    return load(eq(U.id, id), { secrets });
  },

  /** `statuses` limits the match, e.g. ['probation', 'member'] for accounts that may reset a password. */
  findByEmail(email, { secrets = false, statuses } = {}) {
    return load(and(eq(U.email, email), statuses ? inArray(U.status, statuses) : undefined), { secrets });
  },

  async findByIdentity(provider, providerId) {
    const [link] = await db()
      .select({ userId: I.userId })
      .from(I)
      .where(and(eq(I.provider, provider), eq(I.providerId, providerId)))
      .limit(1);
    return link ? load(eq(U.id, link.userId)) : null;
  },

  emailTaken: (email, exceptId) => taken(U.email, email, exceptId),
  phoneTaken: (phone, exceptId) => taken(U.phone, phone, exceptId),

  /** Throws DuplicateError when the email (or phone, or Google account) is already used. */
  async create(fields) {
    const id = await translateDuplicate(() =>
      db().transaction(async (tx) => {
        const [row] = await tx
          .insert(U)
          .values(toColumns(fields))
          .returning({ id: U.id, walletCents: U.walletCents });
        // The pennies every new user starts with (the column's default), in their history.
        if (row.walletCents > 0) {
          await tx
            .insert(T)
            .values({ userId: row.id, amount: row.walletCents, reason: 'welcome', balanceAfter: row.walletCents });
        }
        if (fields.identities?.length) {
          await tx.insert(I).values(fields.identities.map((i) => ({ ...i, userId: row.id })));
        }
        return row.id;
      }),
    );
    return load(eq(U.id, id), { secrets: true });
  },

  /** Partial update; nested objects (profile, settings, legal) only change the given fields. */
  async update(id, changes) {
    const columns = toColumns(changes);
    if (Object.keys(columns).length) {
      await translateDuplicate(() =>
        db()
          .update(U)
          .set({ ...columns, updatedAt: new Date() })
          .where(eq(U.id, id)),
      );
    }
    return load(eq(U.id, id));
  },

  /**
   * Restarts an apprentice's clock at `now` (their Singles and Twins count from zero again), unless it was
   * restarted since `from` was read. Resolves to whether this call restarted it.
   */
  async restartApprenticeship(id, from, now = new Date()) {
    const rows = await db()
      .update(U)
      .set({ apprenticeStartedAt: now, updatedAt: now })
      .where(
        and(
          eq(U.id, id),
          eq(U.status, 'probation'),
          from ? eq(U.apprenticeStartedAt, from) : isNull(U.apprenticeStartedAt),
        ),
      )
      .returning({ id: U.id });
    return rows.length > 0;
  },

  /**
   * Apprentices (not deleted) with their latest clue draw: [{ user, lastDrawAt }], up to `limit`, for the
   * apprenticeship's checks (the 28-day clock, inactivity).
   */
  async apprenticesWithLastDraw(limit = 500) {
    const rows = await db()
      .select({ id: U.id, last: sql`(select max(d.generated_at) from clue_draws d where d.user_id = "users"."id")` })
      .from(U)
      .where(and(eq(U.status, 'probation'), isNull(U.deletedAt)))
      .limit(limit);
    return Promise.all(rows.map(async (r) => ({ user: await this.findById(r.id), lastDrawAt: r.last ? new Date(r.last) : null })));
  },

  /** Members of membership `type` (not deleted), up to `limit`. */
  async membersOfType(type, limit = 500) {
    const rows = await db()
      .select({ id: U.id })
      .from(U)
      .where(and(eq(U.status, 'member'), eq(U.membershipType, type), isNull(U.deletedAt)))
      .limit(limit);
    return Promise.all(rows.map((r) => this.findById(r.id)));
  },

  /** Development only (seed scripts): moves the sign-up date, where the apprenticeship's days count from. */
  async setCreatedAt(id, at) {
    await db().update(U).set({ createdAt: at }).where(eq(U.id, id));
  },

  async addIdentity(id, identity) {
    await translateDuplicate(() => db().insert(I).values({ ...identity, userId: id }));
  },

  async remove(id) {
    await db().delete(U).where(eq(U.id, id));
  },

  /**
   * The community map: per country, how many users are still on probation ("registered") and how many are
   * full members, largest first. A user's country is always their phone number's (never the editable profile
   * country); users without a number have none. Suspended and deleted accounts are left out.
   * Resolves to { registered, members, countries: [{ code, registered, members }] }; the two totals also
   * count users with no known country.
   */
  async countryCounts() {
    const result = await db().execute(sql`
      select phone_country as code,
        count(*) filter (where status = 'probation')::int as registered,
        count(*) filter (where status = 'member')::int as members
      from users
      where status in ('probation', 'member')
      group by 1
      order by count(*) desc, 1`);
    const rows = result.rows ?? result;
    return {
      registered: rows.reduce((sum, r) => sum + r.registered, 0),
      members: rows.reduce((sum, r) => sum + r.members, 0),
      countries: rows.filter((r) => r.code).map((r) => ({ code: r.code, registered: r.registered, members: r.members })),
    };
  },

  /** One-off after adding phone_country: fills it for numbers saved before the column existed. Safe to re-run. */
  async backfillPhoneCountries() {
    const rows = await db()
      .select({ id: U.id, phone: U.phone })
      .from(U)
      .where(sql`${U.phone} is not null and ${U.phoneCountry} is null`);
    let filled = 0;
    for (const row of rows) {
      const phoneCountry = countryOfPhone(row.phone);
      if (!phoneCountry) continue;
      await db().update(U).set({ phoneCountry }).where(eq(U.id, row.id));
      filled += 1;
    }
    return filled;
  },

  /** Probation to member (membership is free). Resolves to true, or false when the user was not on probation. */
  async promoteToMember(id, now = new Date(), membershipType = null) {
    const rows = await db()
      .update(U)
      .set({ status: 'member', memberSince: now, membershipType, membershipTypeSince: now, updatedAt: now })
      .where(and(eq(U.id, id), eq(U.status, 'probation')))
      .returning({ id: U.id });
    return rows.length > 0;
  },

  /** Records the membership a member chose (or changed to); its first two-month period starts now. */
  async setMembershipType(id, membershipType, now = new Date()) {
    await db().update(U).set({ membershipType, membershipTypeSince: now, updatedAt: now }).where(eq(U.id, id));
  },

  /**
   * Collectors (not Creative Investors) whose period has run out at `now`: a Collector since before
   * `since` (now less the period) with no member NFT bought since then. Up to `limit` users.
   */
  async overdueCollectors(since, now = new Date(), limit = 100) {
    const rows = await db()
      .select({ id: U.id })
      .from(U)
      .where(
        and(
          eq(U.status, 'member'),
          eq(U.membershipType, 'collector'),
          isNull(U.deletedAt),
          or(isNull(U.creativeInvestorUntil), lte(U.creativeInvestorUntil, now)),
          lte(U.membershipTypeSince, since),
          sql`not exists (select 1 from payments p where p.user_id = "users"."id" and p.purpose = 'nft_purchase' and p.status = 'succeeded' and p.created_at > ${since})`,
        ),
      )
      .limit(limit);
    return Promise.all(rows.map((r) => this.findById(r.id)));
  },

  /** Every Collector member (not deleted), with when they last bought a member NFT: [{ user, lastPurchaseAt }]. */
  async collectorsWithLastPurchase() {
    const rows = await db()
      .select({ id: U.id, last: sql`(select max(p.created_at) from payments p where p.user_id = "users"."id" and p.purpose = 'nft_purchase' and p.status = 'succeeded')` })
      .from(U)
      .where(and(eq(U.status, 'member'), eq(U.membershipType, 'collector'), isNull(U.deletedAt)));
    return Promise.all(
      rows.map(async (r) => ({ user: await this.findById(r.id), lastPurchaseAt: r.last ? new Date(r.last) : null })),
    );
  },

  /** Moves a member from membership `from` to Explorer. Resolves to false when they no longer had it. */
  async demoteFrom(id, from, now = new Date()) {
    const rows = await db()
      .update(U)
      .set({ membershipType: 'explorer', membershipTypeSince: now, updatedAt: now })
      .where(and(eq(U.id, id), eq(U.membershipType, from)))
      .returning({ id: U.id });
    return rows.length > 0;
  },

  /**
   * Collectors to remind that they can start creating too: members as Collectors since `since` or before,
   * who want product updates and were last reminded before `since` (or never). [{ id, name, email }].
   */
  async collectorNudgeCandidates(since, limit = 100) {
    return db()
      .select({ id: U.id, name: U.name, email: U.email })
      .from(U)
      .where(
        and(
          eq(U.status, 'member'),
          eq(U.membershipType, 'collector'),
          eq(U.notifyProductUpdates, true),
          lte(U.membershipTypeSince, since),
          or(isNull(U.collectorNudgedAt), lt(U.collectorNudgedAt, since)),
        ),
      )
      .limit(limit);
  },

  /** Marks a Collector reminded now, unless another run did since `since`. Resolves to true when it did. */
  async claimCollectorNudge(id, since, now = new Date()) {
    const rows = await db()
      .update(U)
      .set({ collectorNudgedAt: now })
      .where(and(eq(U.id, id), or(isNull(U.collectorNudgedAt), lt(U.collectorNudgedAt, since))))
      .returning({ id: U.id });
    return rows.length > 0;
  },

  /**
   * Creative Investors whose status ends between `now` and `before` and who have not been reminded of
   * that end yet.
   */
  async creativeInvestorReminderCandidates(now, before, limit = 100) {
    return db()
      .select({ id: U.id, name: U.name, email: U.email, creativeInvestorUntil: U.creativeInvestorUntil })
      .from(U)
      .where(
        and(
          eq(U.status, 'member'),
          gt(U.creativeInvestorUntil, now),
          lte(U.creativeInvestorUntil, before),
          or(isNull(U.creativeInvestorReminderFor), ne(U.creativeInvestorReminderFor, U.creativeInvestorUntil)),
        ),
      )
      .limit(limit);
  },

  /** Marks the end `until` reminded, unless another run did. Resolves to true when it did. */
  async claimCreativeInvestorReminder(id, until) {
    const rows = await db()
      .update(U)
      .set({ creativeInvestorReminderFor: until })
      .where(
        and(
          eq(U.id, id),
          eq(U.creativeInvestorUntil, until),
          or(isNull(U.creativeInvestorReminderFor), ne(U.creativeInvestorReminderFor, until)),
        ),
      )
      .returning({ id: U.id });
    return rows.length > 0;
  },

  /** Adds `cents` to the member's wallet. Resolves to the new balance. */
  async addToWallet(id, cents, now = new Date()) {
    const rows = await db()
      .update(U)
      .set({ walletCents: sql`${U.walletCents} + ${cents}`, updatedAt: now })
      .where(eq(U.id, id))
      .returning({ walletCents: U.walletCents });
    return rows[0]?.walletCents ?? null;
  },
};
