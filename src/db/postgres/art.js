const { and, count, desc, eq, inArray } = require('drizzle-orm');
const { db } = require('./connection');
const { creatorArtworks: A, artworkEditions: E, payments: P, users: U } = require('./schema');
const { spendIn, creditIn, pennyPayment } = require('./pennies');

/**
 * Creators' own artworks, sold in pennies. Buying is under a row lock, so an artwork never sells more
 * copies than it has. An artwork_editions row is a copy someone owns (artworks were once sold as numbered
 * editions; those sold then stay with their buyers).
 */

const toArtwork = (row) =>
  row && {
    id: row.id,
    creatorId: row.creatorId,
    title: row.title,
    description: row.description,
    imagePublicId: row.imagePublicId,
    imageWidth: row.imageWidth ?? null,
    imageHeight: row.imageHeight ?? null,
    editionSize: row.editionSize,
    priceCents: row.priceCents,
    status: row.status,
    createdAt: row.createdAt,
  };

const toEdition = (row) =>
  row && {
    id: row.id,
    artworkId: row.artworkId,
    buyerId: row.buyerId,
    number: row.number,
    priceCents: row.priceCents,
    createdAt: row.createdAt,
  };

const art = {
  async create(fields) {
    const [row] = await db().insert(A).values(fields).returning();
    return toArtwork(row);
  },

  async findById(id) {
    const [row] = await db().select().from(A).where(eq(A.id, id));
    return toArtwork(row ?? null);
  },

  /** A Creator's artworks, newest first; withdrawn ones only when `all`. */
  async byCreator(creatorId, { all = false } = {}) {
    const rows = await db()
      .select()
      .from(A)
      .where(and(eq(A.creatorId, creatorId), all ? undefined : eq(A.status, 'published')))
      .orderBy(desc(A.createdAt));
    return rows.map(toArtwork);
  },

  /** How many editions of each artwork have sold: { [artworkId]: n }. */
  async soldCounts(artworkIds) {
    if (!artworkIds.length) return {};
    const rows = await db()
      .select({ artworkId: E.artworkId, n: count() })
      .from(E)
      .where(inArray(E.artworkId, artworkIds))
      .groupBy(E.artworkId);
    return Object.fromEntries(rows.map((r) => [r.artworkId, Number(r.n)]));
  },

  /** The editions a user owns, newest first, each with its artwork and creator's name. */
  async editionsOf(buyerId) {
    const rows = await db()
      .select({ edition: E, artwork: A, creatorName: U.name })
      .from(E)
      .innerJoin(A, eq(A.id, E.artworkId))
      .innerJoin(U, eq(U.id, A.creatorId))
      .where(eq(E.buyerId, buyerId))
      .orderBy(desc(E.createdAt));
    return rows.map((r) => ({ ...toEdition(r.edition), artwork: toArtwork(r.artwork), creatorName: r.creatorName }));
  },

  /** The edition numbers a user owns of these artworks: { [artworkId]: [n, …] }. */
  async ownedNumbers(buyerId, artworkIds) {
    if (!artworkIds.length) return {};
    const rows = await db()
      .select({ artworkId: E.artworkId, number: E.number })
      .from(E)
      .where(and(eq(E.buyerId, buyerId), inArray(E.artworkId, artworkIds)));
    const out = {};
    for (const r of rows) (out[r.artworkId] ??= []).push(r.number);
    for (const k of Object.keys(out)) out[k].sort((a, b) => a - b);
    return out;
  },

  /**
   * Buys an artwork of which `copies` are sold in all: the buyer pays in pennies (402 when short), the
   * Creator gets them less Papolona's fee. Resolves to { edition, payment }, or { error: 'SOLD_OUT' | 'WITHDRAWN' | 'OWN' }.
   */
  async buyEdition(buyerId, artworkId, { feePercent, copies }, now = new Date()) {
    return db().transaction(async (tx) => {
      const [artwork] = await tx.select().from(A).where(eq(A.id, artworkId)).for('update');
      if (!artwork) return null;
      if (artwork.creatorId === buyerId) return { error: 'OWN' };
      if (artwork.status !== 'published') return { error: 'WITHDRAWN' };
      const [{ n }] = await tx.select({ n: count() }).from(E).where(eq(E.artworkId, artworkId));
      if (Number(n) >= copies) return { error: 'SOLD_OUT' };
      const [paid] = await tx
        .insert(P)
        .values({ userId: buyerId, purpose: 'art_edition', status: 'succeeded', createdAt: now, ...pennyPayment(artwork.priceCents) })
        .returning();
      await spendIn(tx, buyerId, artwork.priceCents, 'art_edition', artworkId, now);
      const [edition] = await tx
        .insert(E)
        .values({ artworkId, buyerId, number: Number(n) + 1, priceCents: artwork.priceCents, paymentId: paid.id, createdAt: now })
        .returning();
      const fee = Math.round((artwork.priceCents * feePercent) / 100);
      if (artwork.priceCents - fee > 0) {
        await creditIn(tx, artwork.creatorId, artwork.priceCents - fee, 'art_sale', artworkId, now);
      }
      return { edition: toEdition(edition), payment: paid };
    });
  },

  /** The Creator withdraws an artwork: it is no longer for sale. Resolves to it, or null when not theirs. */
  async withdraw(creatorId, id, now = new Date()) {
    const [row] = await db()
      .update(A)
      .set({ status: 'withdrawn', updatedAt: now })
      .where(and(eq(A.id, id), eq(A.creatorId, creatorId)))
      .returning();
    return toArtwork(row ?? null);
  },
};

module.exports = { art };
