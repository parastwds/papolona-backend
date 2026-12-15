const env = require('../../config/env');
const db = require('../../db');
const { isCreativeInvestor } = require('../membership/creativeInvestor');

/**
 * Standing: Creators and Collectors keep their membership by meeting its terms within each period, counted
 * from when they chose it (their first period is free of terms):
 * - Creator: convert a completed series into an NFT at least once every STANDING_PERIOD_DAYS. A provisional
 *   Creator (before their first Level 1 conversion) has no terms yet; their first period starts when they
 *   become full.
 * - Collector: buy a member's NFT at least once every COLLECTOR_PERIOD_DAYS (a month), and keep at least
 *   COLLECTOR_MIN_WALLET_CENTS pennies (no spend may take them below it, see pennies.spendIn; below it they
 *   can't buy, so they top up). Missing the NFT forfeits the membership; they keep their pennies.
 * A member who misses their terms forfeits the membership and returns to Explorer, and can choose Creator or Collector again at any
 * time (which starts a new period). Explorers have no terms. All amounts are demo values for now.
 */

const DAY = 24 * 60 * 60 * 1000;
// A Collector's period is a month; a Creator's two.
const periodDaysOf = (type) => (type === 'collector' ? env.COLLECTOR_PERIOD_DAYS : env.STANDING_PERIOD_DAYS);
const latest = (...dates) => dates.filter(Boolean).reduce((a, b) => (new Date(b) > new Date(a) ? b : a), null);

/**
 * Where a member stands on their membership's terms: { required, type, met, dueBy, periodDays, ... }.
 * dueBy is when the current period ends without a new qualifying step; `met` is whether that is still ahead.
 */
async function standing(user, now = new Date()) {
  const type = user.membershipType;
  const periodDays = periodDaysOf(type);
  const plusPeriod = (date) => (date ? new Date(new Date(date).getTime() + periodDays * DAY) : null);
  const base = { required: false, type: type ?? null, met: true, dueBy: null, periodDays };
  if (user.status !== 'member' || (type !== 'creator' && type !== 'collector')) return base;
  // A Creative Investor has no terms while the status lasts.
  if (isCreativeInvestor(user, now)) return { ...base, type };
  if (type === 'creator' && !user.creatorConfirmedAt) return { ...base, type };

  // The first period runs from when the membership was chosen (for a Creator, from when they became full,
  // if that was later).
  const since =
    (type === 'creator' ? latest(user.membershipTypeSince, user.creatorConfirmedAt) : user.membershipTypeSince) ??
    user.memberSince ??
    now;
  const firstPeriodEnds = plusPeriod(since);
  const walletCents = user.walletCents ?? 0;

  if (type === 'creator') {
    const lastConversionAt = await db.market.lastConversionAt(user.id);
    const dueBy = latest(firstPeriodEnds, plusPeriod(lastConversionAt));
    return {
      ...base,
      required: true,
      met: new Date(dueBy) > now,
      dueBy,
      lastConversionAt: lastConversionAt ?? null,
      walletCents,
      depositCents: env.CREATOR_DEPOSIT_CENTS,
      currency: 'PNY',
    };
  }

  const lastPurchaseAt = await db.payments.lastPaidAt(user.id, 'nft_purchase');
  // A member's NFT bought keeps a Collector a month.
  const dueBy = latest(firstPeriodEnds, plusPeriod(lastPurchaseAt));
  const minWalletCents = env.COLLECTOR_MIN_WALLET_CENTS;
  return {
    ...base,
    required: true,
    met: new Date(dueBy) > now,
    dueBy,
    lastPurchaseAt: lastPurchaseAt ?? null,
    walletCents,
    minWalletCents,
    walletOk: walletCents >= minWalletCents,
    currency: 'PNY',
  };
}

/**
 * Moves a Creator or Collector whose period ended without meeting its terms back to Explorer, with their
 * pennies as they are. Resolves to { user, demotedFrom }: the user as they now are, and the membership they
 * lost (null if none).
 */
async function enforce(user, now = new Date()) {
  const current = await standing(user, now);
  if (!current.required || current.met) return { user, demotedFrom: null };
  // False when another request demoted them first.
  const demoted = await db.users.demoteFrom(user.id, user.membershipType, now);
  return { user: await db.users.findById(user.id), demotedFrom: demoted ? user.membershipType : null };
}

module.exports = { standing, enforce };
