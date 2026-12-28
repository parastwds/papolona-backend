const { and, eq, getTableColumns, inArray, lt, sql } = require('drizzle-orm');
const { db } = require('./connection');
const { emblemImages: E, nftSeries: S } = require('./schema');

const emblems = {
  /** Queues the image of a series' tile. A tile already queued (or made) stays as it is. */
  async queue(seriesId, tileIndex, now = new Date()) {
    await db()
      .insert(E)
      .values({ seriesId, tileIndex, nextAttemptAt: now, createdAt: now, updatedAt: now })
      .onConflictDoNothing();
  },

  /**
   * Takes the next image due, for one attempt: one waiting, or one whose attempt started before
   * `staleBefore` and never ended. Two servers never take the same one. Resolves to it, or null.
   */
  async claim({ maxAttempts, staleBefore }, now = new Date()) {
    // Its last attempt never ended (the server stopped): it has failed.
    await db()
      .update(E)
      .set({ status: 'failed', lastError: 'The attempt never finished.', updatedAt: now })
      .where(and(eq(E.status, 'generating'), lt(E.startedAt, staleBefore), sql`${E.attempts} >= ${maxAttempts}`));
    const [row] = await db()
      .update(E)
      .set({ status: 'generating', attempts: sql`${E.attempts} + 1`, startedAt: now, updatedAt: now })
      .where(
        sql`${E.id} = (
          select e.id from emblem_images e
          where (e.status = 'pending' and e.next_attempt_at <= ${now.toISOString()}::timestamptz)
             or (e.status = 'generating' and e.started_at < ${staleBefore.toISOString()}::timestamptz)
          order by e.created_at, e.id
          limit 1
          for update skip locked
        )`,
      )
      .returning();
    return row ?? null;
  },

  // The attempt that saves its result must still be the one under way: another may have taken over.
  async markReady(claimed, { publicId, model }, now = new Date()) {
    const rows = await db()
      .update(E)
      .set({ status: 'ready', publicId, model, lastError: null, updatedAt: now })
      .where(and(eq(E.id, claimed.id), eq(E.status, 'generating'), eq(E.attempts, claimed.attempts)))
      .returning({ id: E.id });
    return rows.length > 0;
  },

  /** The attempt failed: tried again at `retryAt` (`counted` false gives the attempt back), or never if null. */
  async markFailed(claimed, { error, retryAt, counted = true }, now = new Date()) {
    await db()
      .update(E)
      .set({
        status: retryAt ? 'pending' : 'failed',
        lastError: error,
        ...(retryAt && { nextAttemptAt: retryAt }),
        ...(!counted && { attempts: claimed.attempts - 1 }),
        updatedAt: now,
      })
      .where(and(eq(E.id, claimed.id), eq(E.status, 'generating'), eq(E.attempts, claimed.attempts)));
  },

  /** The images of these series, tile by tile, each with its series' length: { [seriesId]: [row] }. */
  async bySeries(seriesIds) {
    const out = {};
    if (!seriesIds.length) return out;
    const rows = await db()
      .select({ ...getTableColumns(E), length: S.length })
      .from(E)
      .innerJoin(S, eq(S.id, E.seriesId))
      .where(inArray(E.seriesId, seriesIds))
      .orderBy(E.tileIndex);
    for (const row of rows) (out[row.seriesId] ??= []).push(row);
    return out;
  },
};

module.exports = { emblems };
