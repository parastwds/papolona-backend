const { and, eq, gt, inArray, isNull, lte } = require('drizzle-orm');
const { db } = require('./connection');
const { pushTokens: T, pushTickets: K, sessions: S, users: U } = require('./schema');

/** Push tokens (one per device sign-in) and the tickets of pushes awaiting their receipt. */
const push = {
  /**
   * Saves the device's token for this sign-in. A token moves with its device: signing in as someone
   * else on it takes it over.
   */
  async saveToken({ userId, sessionId, token, platform }, now = new Date()) {
    const [row] = await db()
      .insert(T)
      .values({ userId, sessionId, token, platform, createdAt: now, updatedAt: now })
      .onConflictDoUpdate({ target: T.token, set: { userId, sessionId, platform, updatedAt: now } })
      .returning();
    return row;
  },

  /** Forgets a token the user had (the app signing out, or turning push off). */
  async removeToken(userId, token) {
    await db().delete(T).where(and(eq(T.userId, userId), eq(T.token, token)));
  },

  /** Forgets tokens Expo says are no longer registered (the app was uninstalled). */
  async removeTokens(tokens) {
    if (!tokens.length) return;
    await db().delete(T).where(inArray(T.token, tokens));
  },

  /** Signing out of one device, or all: their tokens go. */
  async removeForSession(sessionId) {
    await db().delete(T).where(eq(T.sessionId, sessionId));
  },
  async removeForUser(userId) {
    await db().delete(T).where(eq(T.userId, userId));
  },

  /**
   * The tokens to send a `category` push to, for these users: only those who have it on, and only
   * devices whose sign-in is still live. [{ userId, token }].
   */
  async recipients(userIds, category, now = new Date()) {
    if (!userIds.length) return [];
    const column = { readings: U.pushReadings, messages: U.pushMessages, market: U.pushMarket, membership: U.pushMembership }[
      category
    ];
    return db()
      .select({ userId: T.userId, token: T.token })
      .from(T)
      .innerJoin(U, eq(U.id, T.userId))
      .innerJoin(S, eq(S.id, T.sessionId))
      .where(
        and(
          inArray(T.userId, userIds),
          column ? eq(column, true) : undefined,
          isNull(S.revokedAt),
          gt(S.expiresAt, now),
        ),
      );
  },

  async saveTickets(tickets, now = new Date()) {
    if (!tickets.length) return;
    await db()
      .insert(K)
      .values(tickets.map((t) => ({ id: t.id, token: t.token, createdAt: now })))
      .onConflictDoNothing();
  },

  /** Tickets sent before `before`, ready for their receipt: [{ id, token }]. */
  async dueTickets(before, limit = 1000) {
    return db().select({ id: K.id, token: K.token }).from(K).where(lte(K.createdAt, before)).limit(limit);
  },

  async removeTickets(ids) {
    if (!ids.length) return;
    await db().delete(K).where(inArray(K.id, ids));
  },

  /** The user's tokens (tests and support). */
  async tokensOf(userId) {
    return db().select().from(T).where(eq(T.userId, userId));
  },
};

module.exports = { push };
