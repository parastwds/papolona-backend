const env = require('../../config/env');
const db = require('../../db');
const { isCreativeInvestor } = require('../membership/creativeInvestor');

/**
 * Standing: Creators and Collectors keep their membership by meeting its terms within each period, counted
 * from when they chose it (their first period is free of terms):
 * - Creator: convert a completed series into an NFT at least once every STANDING_PERIOD_DAYS. A provisional
 *   Creator (before their first Level 1 conversion) has no terms yet; their first period starts when they
 *   become full.
 * - Collector: buy a member's NFT at least once every COLLECTOR_PERIOD_DAYS (two months), and keep at least
 *   COLLECTOR_MIN_WALLET_CENTS pennies (no spend may take them below it, see pennies.spendIn). A Collector
 *   who misses their period is allocated an NFT, or forfeits their pennies and the membership when they
 *   cannot cover one: see collectorTerms.js. With nothing in the Collectors' auction, the deadline waits.
 * A Creator who misses their terms returns to Explorer, and can choose Creator again at any time (which
 * starts a new period). Explorers have no terms. All amounts are demo values for now.
 */

const DAY = 24 * 60 * 60 * 1000;
// Collectors' and Creators' periods: two months each, set apart.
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
      minWalletCents: env.CREATOR_MIN_WALLET_CENTS,
      walletOk: walletCents >= env.CREATOR_MIN_WALLET_CENTS,
      depositCents: env.CREATOR_DEPOSIT_CENTS,
      currency: 'PNY',
    };
  }

  const lastPurchaseAt = await db.payments.lastPaidAt(user.id, 'nft_purchase');
  // A member's NFT bought keeps a Collector for a period.
  const dueBy = latest(firstPeriodEnds, plusPeriod(lastPurchaseAt));
  const minWalletCents = env.COLLECTOR_MIN_WALLET_CENTS;
  let met = new Date(dueBy) > now;
  // Past the deadline with nothing in the Collectors' auction to allocate: it waits for a listing.
  const awaitingListing = !met && (await db.market.collectorAuction(now, user.id)).length === 0;
  if (awaitingListing) met = true;
  return {
    ...base,
    required: true,
    met,
    dueBy,
    awaitingListing,
    lastPurchaseAt: lastPurchaseAt ?? null,
    walletCents,
    minWalletCents,
    walletOk: walletCents >= minWalletCents,
    currency: 'PNY',
  };
}

/**
 * Settles a Creator or Collector whose period ended without meeting its terms: a Creator returns to
 * Explorer; a Collector is allocated an NFT, or forfeits their pennies and returns to Explorer (see
 * collectorTerms.js). Resolves to { user, demotedFrom, allocated, forfeitedCents }: the user as they now
 * are, the membership they lost (null if none), an NFT allocated and the pennies forfeited.
 */
async function enforce(user, now = new Date()) {
  const current = await standing(user, now);
  if (!current.required || current.met) return { user, demotedFrom: null, allocated: null, forfeitedCents: 0 };
  if (user.membershipType === 'collector') return require('./collectorTerms').settle(user, now);
  // False when another request demoted them first.
  const demoted = await db.users.demoteFrom(user.id, user.membershipType, now);
  return {
    user: await db.users.findById(user.id),
    demotedFrom: demoted ? user.membershipType : null,
    allocated: null,
    forfeitedCents: 0,
  };
}

module.exports = { standing, enforce };
