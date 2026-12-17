const env = require('../../config/env');
const db = require('../../db');
const { isCreativeInvestor } = require('../membership/creativeInvestor');

/**
 * Standing: each membership keeps its terms within each period, counted from when it was chosen (the
 * first period is free of terms):
 * - Explorer: complete a Level 1 series at least once every EXPLORER_PERIOD_DAYS. Reminded each of the last
 *   TERMS_COUNTDOWN_DAYS days; past it they are shown as overdue (there is no lower membership to return to).
 * - Creator: convert a completed series into an NFT at least once every STANDING_PERIOD_DAYS. A provisional
 *   Creator (before their first Level 1 conversion) has no terms yet; their first period starts when they
 *   become full. A full Creator who misses it returns to Explorer, and is a Creator again by starting a new
 *   non-practice series with the minimum balance (see series.start).
 * - Collector: buy a member's NFT at least once every COLLECTOR_PERIOD_DAYS, and keep at least
 *   COLLECTOR_MIN_WALLET_CENTS pennies (no spend may take them below it, see pennies.spendIn). Choosing it
 *   without the minimum gives COLLECTOR_FUND_GRACE_DAYS to fund it; unfunded by then, they return to
 *   Explorer. A Collector who misses their period is allocated an NFT, or forfeits their pennies and the
 *   membership when they cannot cover one: see collectorTerms.js. With nothing in the Collectors' auction,
 *   the deadline waits.
 * All amounts are demo values for now.
 */

const DAY = 24 * 60 * 60 * 1000;
const PERIOD_DAYS = {
  explorer: () => env.EXPLORER_PERIOD_DAYS,
  creator: () => env.STANDING_PERIOD_DAYS,
  collector: () => env.COLLECTOR_PERIOD_DAYS,
};
const periodDaysOf = (type) => (PERIOD_DAYS[type] ?? PERIOD_DAYS.creator)();
const latest = (...dates) => dates.filter(Boolean).reduce((a, b) => (new Date(b) > new Date(a) ? b : a), null);
// Whole days left until `date` (the countdown shown in the last TERMS_COUNTDOWN_DAYS), at least 0.
const daysLeft = (date, now) => Math.max(0, Math.ceil((new Date(date).getTime() - now.getTime()) / DAY));
const countdownOf = (date, now) => {
  const left = daysLeft(date, now);
  return new Date(date) > now && left <= env.TERMS_COUNTDOWN_DAYS ? left : null;
};

/** Whether a Collector is in their grace period to fund the minimum: { fundBy, daysLeft } or null. */
function collectorGrace(user, now = new Date()) {
  if (user.membershipType !== 'collector' || !user.collectorFundBy || isCreativeInvestor(user, now)) return null;
  if ((user.walletCents ?? 0) >= env.COLLECTOR_MIN_WALLET_CENTS) return null;
  return { fundBy: new Date(user.collectorFundBy), daysLeft: daysLeft(user.collectorFundBy, now) };
}

/**
 * Where a member stands on their membership's terms: { required, type, met, dueBy, periodDays, countdown,
 * ... }. dueBy is when the current period ends without a new qualifying step; `met` is whether that is
 * still ahead; countdown is the days left in its last TERMS_COUNTDOWN_DAYS (else null).
 */
async function standing(user, now = new Date()) {
  const type = user.membershipType;
  const periodDays = periodDaysOf(type);
  const plusPeriod = (date) => (date ? new Date(new Date(date).getTime() + periodDays * DAY) : null);
  const base = { required: false, type: type ?? null, met: true, dueBy: null, periodDays, countdown: null };
  if (user.status !== 'member' || !PERIOD_DAYS[type]) return base;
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

  if (type === 'explorer') {
    const lastLevel1At = await db.series.lastCompletedAt(user.id, 3);
    const dueBy = latest(firstPeriodEnds, plusPeriod(lastLevel1At));
    return {
      ...base,
      required: true,
      met: new Date(dueBy) > now,
      dueBy,
      countdown: countdownOf(dueBy, now),
      lastLevel1At: lastLevel1At ?? null,
    };
  }

  if (type === 'creator') {
    const lastConversionAt = await db.market.lastConversionAt(user.id);
    const dueBy = latest(firstPeriodEnds, plusPeriod(lastConversionAt));
    return {
      ...base,
      required: true,
      met: new Date(dueBy) > now,
      dueBy,
      countdown: countdownOf(dueBy, now),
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
  const grace = collectorGrace(user, now);
  return {
    ...base,
    required: true,
    met,
    dueBy,
    countdown: countdownOf(dueBy, now),
    awaitingListing,
    lastPurchaseAt: lastPurchaseAt ?? null,
    walletCents,
    minWalletCents,
    walletOk: walletCents >= minWalletCents,
    // Chosen without the minimum: until when they have to fund it, and the days left.
    fundBy: grace?.fundBy ?? null,
    fundDaysLeft: grace?.daysLeft ?? null,
    fundCountdown: grace && grace.daysLeft <= env.TERMS_COUNTDOWN_DAYS ? grace.daysLeft : null,
    currency: 'PNY',
  };
}

/**
 * Settles a member whose period ended without meeting its terms: a full Creator returns to Explorer
 * (marked lapsed, see series.start); a Collector who did not fund the minimum in time returns to Explorer;
 * a Collector past their period is allocated an NFT, or forfeits their pennies and returns to Explorer (see
 * collectorTerms.js). Explorers are only shown as overdue. Resolves to { user, demotedFrom, allocated,
 * forfeitedCents, unfunded }.
 */
async function enforce(user, now = new Date()) {
  const none = { user, demotedFrom: null, allocated: null, forfeitedCents: 0, unfunded: false };
  if (user.status !== 'member') return none;
  if (user.membershipType === 'collector' && user.collectorFundBy && !isCreativeInvestor(user, now)) {
    // Funded: the grace period is over.
    if ((user.walletCents ?? 0) >= env.COLLECTOR_MIN_WALLET_CENTS) {
      await db.users.update(user.id, { collectorFundBy: null, collectorFundRemindedAt: null });
      return enforce(await db.users.findById(user.id), now);
    }
    if (new Date(user.collectorFundBy) <= now) return require('./collectorTerms').endUnfunded(user, now);
  }
  const current = await standing(user, now);
  if (!current.required || current.met || user.membershipType === 'explorer') return none;
  if (user.membershipType === 'collector') return { unfunded: false, ...(await require('./collectorTerms').settle(user, now)) };
  // False when another request demoted them first.
  const demoted = await db.users.demoteFrom(user.id, user.membershipType, now);
  if (demoted) {
    await db.users.update(user.id, { creatorLapsedAt: now });
    require('../push/push.service').notify(user.id, {
      category: 'membership',
      title: 'You are an Explorer now',
      body: `You had not converted a series in ${env.STANDING_PERIOD_DAYS} days. Start a new Level 1 or higher series, with ${env.CREATOR_MIN_WALLET_CENTS.toLocaleString('en-US')} pennies or more, to be a Creator again.`,
      data: { screen: 'Membership' },
    });
  }
  return { ...none, user: await db.users.findById(user.id), demotedFrom: demoted ? user.membershipType : null };
}

module.exports = { standing, enforce, collectorGrace, countdownOf, periodDaysOf };
