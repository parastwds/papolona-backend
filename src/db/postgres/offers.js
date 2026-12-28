const { and, desc, eq, inArray, isNotNull, ne } = require('drizzle-orm');
const { alias } = require('drizzle-orm/pg-core');
const { db } = require('./connection');
const { nftOffers: O, nftSeries: S, nftListings: L, payments: P, users: U } = require('./schema');
const { translateDuplicate } = require('./shared');
const { spendIn, creditIn, pennyPayment } = require('./pennies');
const { convertedBySale } = require('./market');

/**
 * Offers to buy a member's NFT. A pending offer holds the buyer's pennies; accepting moves the NFT and
 * pays the owner their share (recorded as a sold listing, so it shows as a sale everywhere a listing
 * does); declining, withdrawing or cancelling gives the pennies back.
 */

const toOffer = (row) =>
  row && {
    id: row.id,
    seriesId: row.seriesId,
    buyerId: row.buyerId,
    ownerId: row.ownerId,
    amount: row.amount,
    message: row.message,
    status: row.status,
    answeredAt: row.answeredAt ?? null,
    createdAt: row.createdAt,
  };

const Buyer = alias(U, 'offer_buyer');
const Owner = alias(U, 'offer_owner');
const columns = { offer: O, series: S, buyerName: Buyer.name, ownerName: Owner.name };
const toFull = (row) => ({ ...toOffer(row.offer), series: row.series, buyerName: row.buyerName, ownerName: row.ownerName });

/** Gives each pending offer in `rows` back to its buyer, as `status`, within `tx`. */
async function closeAndRefund(tx, rows, status, now) {
  for (const row of rows) {
    await tx.update(O).set({ status, answeredAt: now }).where(and(eq(O.id, row.id), eq(O.status, 'pending')));
    await creditIn(tx, row.buyerId, row.amount, 'offer_refund', row.id, now);
  }
}

const offers = {
  /** Makes an offer, holding the buyer's pennies (402 when short). Resolves to it. */
  async create({ seriesId, buyerId, ownerId, amount, message }, now = new Date()) {
    return translateDuplicate(() =>
      db().transaction(async (tx) => {
        const [row] = await tx
          .insert(O)
          .values({ seriesId, buyerId, ownerId, amount, message, createdAt: now })
          .returning();
        await spendIn(tx, buyerId, amount, 'offer_hold', row.id, now);
        return toOffer(row);
      }),
    );
  },

  /** An NFT (any owner's), or null. */
  async seriesById(id) {
    const [row] = await db().select().from(S).where(eq(S.id, id));
    return row ?? null;
  },

  /** Whether the NFT is on the marketplace now: its open listing's id, or null. */
  async activeListingId(seriesId) {
    const [row] = await db()
      .select({ id: L.id })
      .from(L)
      .where(and(eq(L.seriesId, seriesId), eq(L.status, 'active')));
    return row?.id ?? null;
  },

  async findById(id) {
    const [row] = await db().select().from(O).where(eq(O.id, id));
    return toOffer(row ?? null);
  },

  /** Pending offers on the owner's NFTs, newest first, with the NFT and who offered. */
  async receivedBy(ownerId) {
    const rows = await db()
      .select(columns)
      .from(O)
      .innerJoin(S, eq(S.id, O.seriesId))
      .innerJoin(Buyer, eq(Buyer.id, O.buyerId))
      .innerJoin(Owner, eq(Owner.id, O.ownerId))
      .where(and(eq(O.ownerId, ownerId), eq(O.status, 'pending')))
      .orderBy(desc(O.createdAt));
    return rows.map(toFull);
  },

  /** The buyer's offers, newest first (the latest `limit`), with the NFT and its owner. */
  async sentBy(buyerId, limit = 30) {
    const rows = await db()
      .select(columns)
      .from(O)
      .innerJoin(S, eq(S.id, O.seriesId))
      .innerJoin(Buyer, eq(Buyer.id, O.buyerId))
      .innerJoin(Owner, eq(Owner.id, O.ownerId))
      .where(eq(O.buyerId, buyerId))
      .orderBy(desc(O.createdAt))
      .limit(limit);
    return rows.map(toFull);
  },

  /** The buyer's pending offers on these NFTs: { [seriesId]: offer }. */
  async pendingByBuyer(buyerId, seriesIds) {
    if (!seriesIds.length) return {};
    const rows = await db()
      .select()
      .from(O)
      .where(and(eq(O.buyerId, buyerId), eq(O.status, 'pending'), inArray(O.seriesId, seriesIds)));
    return Object.fromEntries(rows.map((r) => [r.seriesId, toOffer(r)]));
  },

  /**
   * The owner accepts: the NFT goes to the buyer for the held pennies, the owner gets them less
   * Papolona's fee, and the other offers on it are cancelled and given back. A series parked after its
   * auction (see market) becomes an NFT now; any other unconverted one is converted by its owner first.
   * Resolves to { offer, series, listing }, { error: 'NOT_OWNED' | 'LISTED' | 'NOT_CONVERTED' }, or null
   * when the offer is not pending.
   */
  async accept(ownerId, id, { feePercent }, now = new Date()) {
    return db().transaction(async (tx) => {
      const [offer] = await tx
        .select()
        .from(O)
        .where(and(eq(O.id, id), eq(O.ownerId, ownerId), eq(O.status, 'pending')))
        .for('update');
      if (!offer) return null;
      const [series] = await tx
        .select()
        .from(S)
        .where(and(eq(S.id, offer.seriesId), eq(S.userId, ownerId)))
        .for('update');
      if (!series) return { error: 'NOT_OWNED' };
      const listings = await tx
        .select({ status: L.status })
        .from(L)
        .where(and(eq(L.seriesId, series.id), inArray(L.status, ['active', 'parked'])));
      if (listings.some((l) => l.status === 'active')) return { error: 'LISTED' };
      if (!series.convertedAt && listings.length === 0) return { error: 'NOT_CONVERTED' };

      const feeCents = Math.round((offer.amount * feePercent) / 100);
      // The buyer's pennies were held with the offer: the payment records them.
      const [paid] = await tx
        .insert(P)
        .values({ userId: offer.buyerId, purpose: 'nft_purchase', status: 'succeeded', createdAt: now, ...pennyPayment(offer.amount) })
        .returning();
      const [listing] = await tx
        .insert(L)
        .values({
          seriesId: series.id,
          sellerId: ownerId,
          priceCents: offer.amount,
          currency: 'PNY',
          status: 'sold',
          buyerId: offer.buyerId,
          salePaymentId: paid.id,
          feeCents,
          sellerProceedsCents: 0,
          soldAt: now,
          createdAt: now,
          updatedAt: now,
        })
        .returning();
      const [moved] = await tx
        .update(S)
        .set({
          userId: offer.buyerId,
          publishedAt: series.publishedAt ?? now,
          updatedAt: now,
          ...(await convertedBySale(tx, series, ownerId, paid.id, now)),
        })
        .where(eq(S.id, series.id))
        .returning();
      const proceedsCents = Math.max(0, offer.amount - feeCents);
      if (proceedsCents > 0) {
        await creditIn(tx, ownerId, proceedsCents, 'nft_sale', listing.id, now);
      }
      await tx.update(L).set({ sellerProceedsCents: proceedsCents }).where(eq(L.id, listing.id));
      listing.sellerProceedsCents = proceedsCents;
      const [accepted] = await tx
        .update(O)
        .set({ status: 'accepted', answeredAt: now })
        .where(eq(O.id, id))
        .returning();
      const others = await tx
        .select()
        .from(O)
        .where(and(eq(O.seriesId, series.id), eq(O.status, 'pending'), ne(O.id, id)))
        .for('update');
      await closeAndRefund(tx, others, 'cancelled', now);
      return { offer: toOffer(accepted), series: moved, listing };
    });
  },

  /** The owner declines: the buyer gets their pennies back. Resolves to the offer, or null. */
  async decline(ownerId, id, now = new Date()) {
    return db().transaction(async (tx) => {
      const [offer] = await tx
        .select()
        .from(O)
        .where(and(eq(O.id, id), eq(O.ownerId, ownerId), eq(O.status, 'pending')))
        .for('update');
      if (!offer) return null;
      await closeAndRefund(tx, [offer], 'declined', now);
      return toOffer({ ...offer, status: 'declined', answeredAt: now });
    });
  },

  /** The buyer withdraws: their pennies come back. Resolves to the offer, or null. */
  async withdraw(buyerId, id, now = new Date()) {
    return db().transaction(async (tx) => {
      const [offer] = await tx
        .select()
        .from(O)
        .where(and(eq(O.id, id), eq(O.buyerId, buyerId), eq(O.status, 'pending')))
        .for('update');
      if (!offer) return null;
      await closeAndRefund(tx, [offer], 'withdrawn', now);
      return toOffer({ ...offer, status: 'withdrawn', answeredAt: now });
    });
  },

  /** The NFT went up for sale (or changed hands): its pending offers are cancelled and given back. */
  async cancelPendingFor(seriesId, now = new Date()) {
    return db().transaction(async (tx) => {
      const rows = await tx
        .select()
        .from(O)
        .where(and(eq(O.seriesId, seriesId), eq(O.status, 'pending')))
        .for('update');
      await closeAndRefund(tx, rows, 'cancelled', now);
      return rows.length;
    });
  },
};

module.exports = { offers };
