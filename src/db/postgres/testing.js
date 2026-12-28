const crypto = require('crypto');
const { and, count, desc, eq, sql, isNotNull } = require('drizzle-orm');
const env = require('../../config/env');
const { db } = require('./connection');
const { users, journalEntries, passwordResets, pendingChanges, clueDraws, nftSeries } = require('./schema');

// Everything a test creates; the seeded questionnaire and app config are kept.
const USER_DATA = [
  'adoption_requests',
  'profile_access',
  'dm_messages',
  'dm_threads',
  'user_blocks',
  'nft_bids',
  'nft_listings',
  'stone_orders',
  'billing_profiles',
  'retreat_applications',
  'payments',
  'reminders',
  'journal_insights',
  'journal_entries',
  'clue_draws',
  'emblem_images',
  'nft_series',
  'legal_acceptances',
  'pending_changes',
  'password_resets',
  'sessions',
  'user_identities',
  'questionnaire_submissions',
  'users',
];

function assertTest() {
  if (env.NODE_ENV !== 'test') throw new Error('db.testing is only available when NODE_ENV=test.');
}

/** Test-only helpers for state the API cannot reach. Both drivers implement the same functions. */
module.exports = {
  /** Nothing to do: migrations (tables, unique indexes) are applied when the test database is created. */
  async prepare() {
    assertTest();
  },

  async reset() {
    assertTest();
    await db().execute(sql.raw(`truncate ${USER_DATA.join(', ')} cascade`));
  },

  /** The in-memory database disappears when it is closed. */
  async dropDatabase() {
    assertTest();
  },

  /** A syntactically valid id that matches nothing. */
  unknownId: () => crypto.randomUUID(),

  /** Emblem images waiting for their next attempt may be tried at once. */
  async emblemsDueNow() {
    assertTest();
    await db().execute(sql`update emblem_images set next_attempt_at = now() - interval '1 second'`);
  },

  countUsers: async () => (await db().select({ n: count() }).from(users))[0].n,
  countJournalEntries: async () => (await db().select({ n: count() }).from(journalEntries))[0].n,

  /** Moves every password reset code back in time (to skip the resend cooldown). */
  async backdatePasswordResets(ms) {
    assertTest();
    await db().update(passwordResets).set({ createdAt: new Date(Date.now() - ms) });
  },

  /** Moves the conversions of the series the user made back `days` days. */
  async backdateConversions(userId, days) {
    assertTest();
    await db()
      .update(nftSeries)
      .set({ convertedAt: new Date(Date.now() - days * 24 * 60 * 60 * 1000) })
      .where(and(eq(nftSeries.creatorId, userId), isNotNull(nftSeries.convertedAt)));
  },

  /** Sets a series' reference code, e.g. 'AP' for one made during the apprenticeship. */
  async setRefCode(seriesId, refCode) {
    assertTest();
    await db().update(nftSeries).set({ refCode }).where(eq(nftSeries.id, seriesId));
  },

  /** Ends a listing's Collectors' auction now, as if its days had passed. */
  /** Moves a listing (and its auction's end) `minutes` into the past, as if listed that long ago. */
  async backdateListing(listingId, minutes) {
    assertTest();
    await db().execute(
      sql`update nft_listings set created_at = created_at - make_interval(mins => ${minutes}), collectors_until = collectors_until - make_interval(mins => ${minutes}) where id = ${listingId}`,
    );
  },

  async endAuction(listingId) {
    assertTest();
    await db().execute(sql`update nft_listings set collectors_until = now() - interval '1 second' where id = ${listingId}`);
  },

  /** Makes a Creator a full Creator now, as their first Level 1 conversion would. */
  /** Moves the user's payments for `purpose` back to `date`. */
  async backdatePayments(userId, purpose, date) {
    await db().execute(sql`update payments set created_at = ${date} where user_id = ${userId} and purpose = ${purpose}`);
  },

  async confirmCreator(userId) {
    assertTest();
    await db().update(users).set({ creatorConfirmedAt: new Date() }).where(eq(users.id, userId));
  },

  /** Moves the user's sign-up back by `days`, as if they had joined earlier. */
  async backdateUser(userId, days) {
    assertTest();
    await db()
      .update(users)
      .set({ createdAt: new Date(Date.now() - days * 24 * 60 * 60 * 1000) })
      .where(eq(users.id, userId));
  },

  /** Moves the completion of all the user's series back `days` days. */
  async backdateCompletedSeries(userId, days) {
    assertTest();
    await db()
      .update(nftSeries)
      .set({ completedAt: new Date(Date.now() - days * 24 * 60 * 60 * 1000) })
      .where(eq(nftSeries.userId, userId));
  },

  /** Gives the user `n` readings the judge passed, without drawing or judging (e.g. to finish probation). */
  async addPassedReadings(userId, n) {
    assertTest();
    const now = new Date();
    await db()
      .insert(clueDraws)
      .values(
        Array.from({ length: n }, () => ({
          userId,
          clue: 'ABCDEF',
          generatedAt: now,
          nextAvailableAt: now,
          interpretation: 'AB-CDEF',
          interpretationSource: 'text',
          verdict: 'pass',
          judgedAt: now,
        })),
      );
  },

  /**
   * Gives the user `n` completed series of `length` (1 a Single, 2 a Twin, 3 a Level 1), each reading
   * passed, without drawing or judging (e.g. to finish the apprenticeship); `converted` makes them NFTs.
   */
  async addCompletedSeries(userId, length, n = 1, { converted = false } = {}) {
    assertTest();
    const now = new Date();
    const added = [];
    for (let i = 0; i < n; i += 1) {
      const [series] = await db()
        .insert(nftSeries)
        .values({
          userId,
          creatorId: userId,
          length,
          rows: 1,
          cols: length,
          rarity: 'common',
          status: 'completed',
          artworkKey: 'butterfly_01',
          revealOrder: Array.from({ length }, (_, t) => t),
          revealedTiles: Array.from({ length }, (_, t) => t),
          startedAt: now,
          deadlineAt: now,
          completedAt: now,
          convertedAt: converted ? now : null,
          refCode: 'AP',
        })
        .returning();
      await db()
        .insert(clueDraws)
        .values(
          Array.from({ length }, (_, t) => ({
            userId,
            clue: 'ABCDEF',
            generatedAt: now,
            nextAvailableAt: now,
            interpretation: 'AB-CDEF',
            interpretationSource: 'text',
            verdict: 'pass',
            judgedAt: now,
            seriesId: series.id,
            tileIndex: t,
          })),
        );
      added.push(series);
    }
    return added;
  },

  /** Completes the user's practice: its Singles, then its Twins. */
  async completePractice(userId) {
    await this.addCompletedSeries(userId, 1, env.APPRENTICE_SINGLES);
    await this.addCompletedSeries(userId, 2, env.APPRENTICE_TWINS);
  },

  /**
   * Completes the user's apprenticeship: its Singles and Twins, then a Level 1 series (the questionnaire
   * comes from sign-up in tests).
   */
  async completeApprenticeship(userId) {
    await this.completePractice(userId);
    await this.addCompletedSeries(userId, 3, 1);
  },

  /** Moves all the user's clue draws back in time by `ms`, as if they had been drawn earlier. */
  async backdateDraws(userId, ms) {
    assertTest();
    await db().execute(
      sql`update clue_draws set generated_at = generated_at - (${ms} * interval '1 millisecond') where user_id = ${userId}`,
    );
  },

  /** Moves the series' completion back by `ms` (its protection from adoption ends sooner). */
  async backdateCompletion(seriesId, ms) {
    assertTest();
    await db().execute(
      sql`update nft_series set completed_at = completed_at - (${ms} * interval '1 millisecond') where id = ${seriesId}`,
    );
  },

  /** Moves the adoption requests on a series back by `ms` (their answer time runs out sooner). */
  async backdateAdoptionRequests(seriesId, ms) {
    assertTest();
    await db().execute(
      sql`update adoption_requests set expires_at = expires_at - (${ms} * interval '1 millisecond'), created_at = created_at - (${ms} * interval '1 millisecond') where series_id = ${seriesId}`,
    );
  },

  /** Moves the user's failed readings' failure (and judgement) back by `ms`. */
  async backdateFailures(userId, ms) {
    assertTest();
    await db().execute(
      sql`update clue_draws set failed_at = failed_at - (${ms} * interval '1 millisecond'), judged_at = judged_at - (${ms} * interval '1 millisecond') where user_id = ${userId} and failed_at is not null`,
    );
  },

  async latestPendingChange(userId, type) {
    const [row] = await db()
      .select({ type: pendingChanges.type, value: pendingChanges.value })
      .from(pendingChanges)
      .where(and(eq(pendingChanges.userId, userId), eq(pendingChanges.type, type)))
      .orderBy(desc(pendingChanges.createdAt))
      .limit(1);
    return row ?? null;
  },
};
