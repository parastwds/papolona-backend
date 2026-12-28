const { and, desc, eq, gt, inArray, isNotNull, isNull, lt, lte, ne, notExists, or } = require('drizzle-orm');
const { db } = require('./connection');
const { adoptionRequests: R, nftSeries: S, nftListings: L, payments: P, users: U } = require('./schema');
const { translateDuplicate } = require('./shared');
const { spendIn, creditIn, pennyPayment } = require('./pennies');

/**
 * Adoption: a completed emblem series (3, 6, 12 or 24 readings) its maker has not converted is protected
 * for a while after it is completed. Then Collectors see its emblems and may adopt it: they ask to see its
 * readings, the owner has a short time to answer, and once they have (or the time is up) the Collector
 * pays its conversion fee and the series becomes their NFT. Its maker stays its creator. A series its maker
 * has put up for auction is not adopted: it is bought there, or (parked unsold) by an offer.
 */

const EMBLEM_LENGTHS = [3, 6, 12, 24];

const toRequest = (row) =>
  row && {
    id: row.id,
    seriesId: row.seriesId,
    collectorId: row.collectorId,
    ownerId: row.ownerId,
    status: row.status,
    revealed: row.revealed,
    expiresAt: row.expiresAt,
    answeredAt: row.answeredAt ?? null,
    createdAt: row.createdAt,
  };

// Neither up for auction nor parked after one.
const notAuctioned = () =>
  notExists(
    db()
      .select({ id: L.id })
      .from(L)
      .where(and(eq(L.seriesId, S.id), inArray(L.status, ['active', 'parked']))),
  );

/** A series open to adoption: completed, unconverted, still its maker's, not auctioned, protected no more. */
const adoptable = (protectedBefore) =>
  and(
    eq(S.status, 'completed'),
    inArray(S.length, EMBLEM_LENGTHS),
    isNull(S.convertedAt),
    isNotNull(S.completedAt),
    lte(S.completedAt, protectedBefore),
    or(isNull(S.creatorId), eq(S.creatorId, S.userId)),
    notAuctioned(),
  );

const withOwner = { series: S, ownerId: U.id, ownerName: U.name };

const adoption = {
  /**
   * Series open to adoption across Papolona, the most recently completed first, before `before` (a
   * completedAt) if given, leaving out `excludeUserId`'s own. Each with its owner's id and name.
   */
  async available({ protectedBefore, excludeUserId, before = null, limit = 30 }) {
    return db()
      .select(withOwner)
      .from(S)
      .innerJoin(U, eq(U.id, S.userId))
      .where(
        and(
          adoptable(protectedBefore),
          eq(U.status, 'member'),
          excludeUserId ? ne(S.userId, excludeUserId) : undefined,
          before ? lt(S.completedAt, before) : undefined,
        ),
      )
      .orderBy(desc(S.completedAt), desc(S.id))
      .limit(limit);
  },

  /** One member's series open to adoption, the most recently completed first. */
  async availableByOwner(ownerId, protectedBefore) {
    return db()
      .select()
      .from(S)
      .where(and(eq(S.userId, ownerId), adoptable(protectedBefore)))
      .orderBy(desc(S.completedAt));
  },

  /** A series (whoever owns it) with its owner's id and name, or null. */
  async findSeries(id) {
    const [row] = await db().select(withOwner).from(S).innerJoin(U, eq(U.id, S.userId)).where(eq(S.id, id));
    return row ?? null;
  },

  /** The Collector's request on a series, or null. */
  async findRequest(seriesId, collectorId) {
    const [row] = await db()
      .select()
      .from(R)
      .where(and(eq(R.seriesId, seriesId), eq(R.collectorId, collectorId)));
    return toRequest(row ?? null);
  },

  /** Whether `viewerId` may see the readings of the series: the owner said yes to their request. */
  async revealedTo(seriesId, viewerId) {
    const [row] = await db()
      .select({ id: R.id })
      .from(R)
      .where(and(eq(R.seriesId, seriesId), eq(R.collectorId, viewerId), eq(R.revealed, true)));
    return Boolean(row);
  },

  /** A Collector's request to see a series' readings, answered by `expiresAt`. 409 on a second one. */
  async create({ seriesId, collectorId, ownerId, expiresAt }, now = new Date()) {
    return translateDuplicate(async () => {
      const [row] = await db()
        .insert(R)
        .values({ seriesId, collectorId, ownerId, expiresAt, createdAt: now })
        .returning();
      return toRequest(row);
    });
  },

  /** Requests on the owner's series still waiting for an answer, newest first, with the series and Collector. */
  async pendingForOwner(ownerId, now = new Date()) {
    const rows = await db()
      .select({ request: R, series: S, collectorName: U.name, collectorAvatar: U.profileAvatarUrl })
      .from(R)
      .innerJoin(S, eq(S.id, R.seriesId))
      .innerJoin(U, eq(U.id, R.collectorId))
      .where(and(eq(R.ownerId, ownerId), eq(R.status, 'pending'), gt(R.expiresAt, now), eq(S.userId, ownerId), notAuctioned()))
      .orderBy(desc(R.createdAt));
    return rows.map((r) => ({
      ...toRequest(r.request),
      series: r.series,
      collector: { id: r.request.collectorId, name: r.collectorName, avatarUrl: r.collectorAvatar ?? null },
    }));
  },

  /** The owner approves (the readings are revealed to the Collector) or denies. Resolves to it, or null. */
  async answer(ownerId, id, approve, now = new Date()) {
    const [row] = await db()
      .update(R)
      .set({ status: approve ? 'approved' : 'denied', revealed: approve, answeredAt: now })
      .where(and(eq(R.id, id), eq(R.ownerId, ownerId), eq(R.status, 'pending'), gt(R.expiresAt, now)))
      .returning();
    return toRequest(row ?? null);
  },

  /**
   * The Collector adopts the series: pays its conversion fee (`price` pennies; 402 when short) and it
   * becomes their NFT; `ownerShareCents` of the fee goes to its owner. Only once their request was answered
   * or ran out. Resolves to { series, payment, ownerId }, or { error: 'NOT_ADOPTABLE' | 'NO_REQUEST' | 'WAITING' }.
   */
  async adopt(collectorId, seriesId, { price, protectedBefore, ownerShareCents = 0 }, now = new Date()) {
    return db().transaction(async (tx) => {
      const [series] = await tx
        .select()
        .from(S)
        .where(and(eq(S.id, seriesId), ne(S.userId, collectorId), adoptable(protectedBefore)))
        .for('update');
      if (!series) return { error: 'NOT_ADOPTABLE' };
      // Asked again now that the series is locked: it may have gone up for auction while this waited.
      const [auctioned] = await tx
        .select({ id: L.id })
        .from(L)
        .where(and(eq(L.seriesId, seriesId), inArray(L.status, ['active', 'parked'])))
        .limit(1);
      if (auctioned) return { error: 'NOT_ADOPTABLE' };
      const [request] = await tx
        .select()
        .from(R)
        .where(and(eq(R.seriesId, seriesId), eq(R.collectorId, collectorId)))
        .for('update');
      if (!request || !['pending', 'approved', 'denied'].includes(request.status)) return { error: 'NO_REQUEST' };
      if (request.status === 'pending' && new Date(request.expiresAt) > now) return { error: 'WAITING' };

      const [paid] = await tx
        .insert(P)
        .values({ userId: collectorId, purpose: 'adoption', status: 'succeeded', createdAt: now, ...pennyPayment(price) })
        .returning();
      // Short of pennies, this throws and nothing changes hands.
      await spendIn(tx, collectorId, price, 'adoption', seriesId, now);
      if (ownerShareCents > 0) await creditIn(tx, series.userId, ownerShareCents, 'conversion_share', seriesId, now);
      const [moved] = await tx
        .update(S)
        .set({
          userId: collectorId,
          creatorId: series.creatorId ?? series.userId,
          adoptedAt: now,
          adoptedFrom: series.userId,
          convertedAt: now,
          conversionPaymentId: paid.id,
          mintChoice: 'mint',
          mintChoiceAt: now,
          updatedAt: now,
        })
        .where(eq(S.id, seriesId))
        .returning();
      await tx
        .update(R)
        .set({ status: 'adopted', answeredAt: request.answeredAt ?? now })
        .where(eq(R.id, request.id));
      // Other Collectors' requests on it are closed.
      await tx
        .update(R)
        .set({ status: 'cancelled', answeredAt: now })
        .where(and(eq(R.seriesId, seriesId), ne(R.id, request.id), inArray(R.status, ['pending', 'approved', 'denied'])));
      return { series: moved, payment: paid, ownerId: series.userId };
    });
  },

  /** Series whose protection ends by `endsBefore` and whose maker has not been told: { id, userId, ... }. */
  async protectionReminderCandidates({ protectedBefore, endsBefore, limit = 100 }) {
    return db()
      .select({ id: S.id, userId: S.userId, length: S.length, completedAt: S.completedAt })
      .from(S)
      .innerJoin(U, eq(U.id, S.userId))
      .where(
        and(
          eq(S.status, 'completed'),
          inArray(S.length, EMBLEM_LENGTHS),
          isNull(S.convertedAt),
          isNull(S.protectionRemindedAt),
          or(isNull(S.creatorId), eq(S.creatorId, S.userId)),
          notAuctioned(),
          gt(S.completedAt, protectedBefore),
          lte(S.completedAt, endsBefore),
          eq(U.status, 'member'),
        ),
      )
      .limit(limit);
  },

  /** Marks the series' maker told, unless another run did. Resolves to true when it did. */
  async claimProtectionReminder(id, now = new Date()) {
    const rows = await db()
      .update(S)
      .set({ protectionRemindedAt: now })
      .where(and(eq(S.id, id), isNull(S.protectionRemindedAt)))
      .returning({ id: S.id });
    return rows.length > 0;
  },

  /** Whether the series was put up for auction: it is in one now, or parked after one. */
  async isAuctioned(seriesId) {
    const [row] = await db()
      .select({ id: L.id })
      .from(L)
      .where(and(eq(L.seriesId, seriesId), inArray(L.status, ['active', 'parked'])))
      .limit(1);
    return Boolean(row);
  },

  /** Whether the series is up for sale now (its readings are then open to all). */
  async isListed(seriesId) {
    const [row] = await db()
      .select({ id: L.id })
      .from(L)
      .where(and(eq(L.seriesId, seriesId), eq(L.status, 'active')));
    return Boolean(row);
  },
};

module.exports = { adoption, };
