const env = require('../../config/env');
const db = require('../../db');
const logger = require('../../utils/logger');
const { sendMail } = require('../../utils/mailer');
const push = require('../push/push.service');
const { isCreativeInvestor } = require('./creativeInvestor');

/**
 * A Collector's terms, as the client set them: buy a member's NFT every COLLECTOR_PERIOD_DAYS, and keep at
 * least COLLECTOR_MIN_WALLET_CENTS pennies at all times.
 * - A Collector whose period runs out without a purchase is allocated one: the oldest NFT in the
 *   Collectors' Dutch auction (not their own) that they can pay at its starting price while keeping the
 *   minimum. It is bought for them at that starting price, which starts a new period.
 * - With nothing in the auction, their deadline waits until something is listed.
 * - If their pennies cannot cover any of them, they could not keep their terms: their remaining pennies go
 *   to Papolona as a donation, and they return to Explorer. Rejoining Collector then needs the minimum and
 *   one NFT bought at once at its starting price (see membership.chooseType).
 * Each step is told to them by push and email; COLLECTOR_REMINDER_DAYS before the deadline they are
 * reminded, and warned if their pennies cannot cover an NFT.
 */

const DAY = 24 * 60 * 60 * 1000;
const formatPennies = (n) => `${n.toLocaleString('en-US')} pennies`;
const formatDay = (date) =>
  new Intl.DateTimeFormat('en-GB', { dateStyle: 'long', timeZone: 'UTC' }).format(new Date(date));

/** The NFT to allocate from `listings` (oldest first) to a Collector holding `walletCents`, or null. */
const affordable = (listings, walletCents) =>
  listings.find((l) => walletCents - l.startPriceCents >= env.COLLECTOR_MIN_WALLET_CENTS) ?? null;

/** The least a Collector needs to hold to be allocated one of `listings`, or null when there are none. */
const neededFor = (listings) =>
  listings.length === 0
    ? null
    : env.COLLECTOR_MIN_WALLET_CENTS + Math.min(...listings.map((l) => l.startPriceCents));

/** Buys `listing` for the user at its starting price. Resolves to the purchase, or null if it was gone. */
function buyAtStart(userId, listing, now) {
  return db.market.buy(
    userId,
    listing.id,
    {
      feePercent: env.MARKET_FEE_PERCENT,
      royaltyPercent: env.FOUNDER_ROYALTY_PERCENT,
      priceOf: (row) => row.startPriceCents,
    },
    now,
  );
}

async function mail(user, subject, lines) {
  try {
    await sendMail({ to: user.email, subject, text: [`Hello ${user.name || 'there'},`, '', ...lines, '', 'Papolona'].join('\n') });
  } catch (err) {
    logger.error(`Collector terms email for ${user.id} failed`, err.message);
  }
}

/**
 * Settles a Collector whose period has run out: allocates them an NFT, or (when their pennies cannot cover
 * one) takes their pennies as a donation and returns them to Explorer. Resolves to { user, demotedFrom,
 * allocated, forfeitedCents }: the user as they now are, 'collector' if they lost it, the NFT allocated
 * ({ listingId, seriesId, priceCents }) and the pennies forfeited.
 */
async function settle(signedIn, now = new Date()) {
  const user = await db.users.findById(signedIn.id);
  const none = { user, demotedFrom: null, allocated: null, forfeitedCents: 0 };
  if (user.membershipType !== 'collector' || isCreativeInvestor(user, now)) return none;
  const listings = await db.market.collectorAuction(now, user.id);
  // Nothing to allocate: the deadline waits for a listing.
  if (listings.length === 0) return none;

  const pick = affordable(listings, user.walletCents);
  if (pick) {
    const result = await buyAtStart(user.id, pick, now);
    // Someone bought it first: the next check allocates another.
    if (!result) return none;
    const price = formatPennies(pick.startPriceCents);
    push.notify(user.id, {
      category: 'membership',
      title: 'Papolona bought you an NFT',
      body: `You had not bought a member's NFT in the last ${env.COLLECTOR_PERIOD_DAYS} days, so one was bought for you at its starting price, ${price}. It is in your Gallery.`,
      data: { screen: 'SeriesDetail', params: { seriesId: pick.seriesId } },
    });
    push.notify(pick.sellerId, {
      category: 'market',
      title: 'Your NFT sold',
      body: `A Collector bought it for ${price}. Your share is in your pennies.`,
      data: { screen: 'Listing', params: { id: pick.id } },
    });
    await mail(user, 'Papolona bought you an NFT', [
      `As a Collector you buy a member's NFT every ${env.COLLECTOR_PERIOD_DAYS} days. You had not bought one this period, so, as your terms say, Papolona bought one for you at its auction starting price: ${price}.`,
      '',
      'It is in your Gallery. Your next period starts today.',
    ]);
    return { ...none, user: await db.users.findById(user.id), allocated: { listingId: pick.id, seriesId: pick.seriesId, priceCents: pick.startPriceCents } };
  }

  // Their pennies cannot cover any NFT while keeping the minimum: they could not keep their terms.
  if (!(await db.users.demoteFrom(user.id, 'collector', now))) return { ...none, user: await db.users.findById(user.id) };
  await db.users.update(user.id, { collectorLapsedAt: now });
  const after = await db.users.findById(user.id);
  const forfeitedCents = after.walletCents;
  if (forfeitedCents > 0) await db.pennies.spend(user.id, forfeitedCents, 'collector_forfeit', null, now);
  push.notify(user.id, {
    category: 'membership',
    title: 'Your Collector membership has ended',
    body: `Your pennies could not cover this period's NFT. ${forfeitedCents ? `Your ${formatPennies(forfeitedCents)} went to Papolona as a donation, and you` : 'You'} are an Explorer now.`,
    data: { screen: 'Membership' },
  });
  await mail(user, 'Your Collector membership has ended', [
    `As a Collector you buy a member's NFT every ${env.COLLECTOR_PERIOD_DAYS} days and keep at least ${formatPennies(env.COLLECTOR_MIN_WALLET_CENTS)}. This period you bought none, and your pennies could not cover one at its auction starting price.`,
    '',
    forfeitedCents
      ? `As your terms say, your remaining ${formatPennies(forfeitedCents)} went to Papolona as a donation, and you are an Explorer now.`
      : 'You are an Explorer now.',
    '',
    `To become a Collector again you deposit at least ${formatPennies(env.COLLECTOR_MIN_WALLET_CENTS)} and buy one NFT at once, at its auction starting price.`,
  ]);
  return { user: await db.users.findById(user.id), demotedFrom: 'collector', allocated: null, forfeitedCents };
}

/**
 * A Collector who chose it without the minimum and did not fund it within COLLECTOR_FUND_GRACE_DAYS
 * returns to Explorer, keeping their pennies. Resolves like settle, with unfunded: true.
 */
async function endUnfunded(user, now = new Date()) {
  const demoted = await db.users.demoteFrom(user.id, 'collector', now);
  if (demoted) {
    // collectorFundBy stays (as the missed deadline): Membership shows why for a week (see getStatus).
    await db.users.update(user.id, { collectorFundRemindedAt: null });
    const body = `You did not reach the ${formatPennies(env.COLLECTOR_MIN_WALLET_CENTS)} Collector minimum within ${env.COLLECTOR_FUND_GRACE_DAYS} days, so you are an Explorer again. Your pennies are still yours.`;
    push.notify(user.id, { category: 'membership', title: 'You are an Explorer again', body, data: { screen: 'Membership' } });
    await mail(user, 'Your Collector membership did not start', [
      body,
      '',
      `To become a Collector, top up to ${formatPennies(env.COLLECTOR_MIN_WALLET_CENTS)} and choose Collector again.`,
    ]);
  }
  return {
    user: await db.users.findById(user.id),
    demotedFrom: demoted ? 'collector' : null,
    allocated: null,
    forfeitedCents: 0,
    unfunded: demoted,
  };
}

/**
 * Collectors still funding their minimum: each of the last TERMS_COUNTDOWN_DAYS days they are reminded how
 * many days are left; funded, the grace ends; past it unfunded, they return to Explorer. Resolves to
 * { sent, failed, ended }.
 */
async function remindFunding(now = new Date()) {
  const result = { sent: 0, failed: 0, ended: 0 };
  for (const user of await db.users.membersOfType('collector')) {
    if (!user.collectorFundBy || isCreativeInvestor(user, now)) continue;
    if (user.walletCents >= env.COLLECTOR_MIN_WALLET_CENTS) {
      await db.users.update(user.id, { collectorFundBy: null, collectorFundRemindedAt: null });
      continue;
    }
    const fundBy = new Date(user.collectorFundBy);
    if (fundBy <= now) {
      if ((await endUnfunded(user, now)).unfunded) result.ended += 1;
      continue;
    }
    const left = Math.ceil((fundBy.getTime() - now.getTime()) / DAY);
    if (left > env.TERMS_COUNTDOWN_DAYS) continue;
    // Once a day.
    if (user.collectorFundRemindedAt && now.getTime() - new Date(user.collectorFundRemindedAt).getTime() < 20 * 60 * 60 * 1000) continue;
    await db.users.update(user.id, { collectorFundRemindedAt: now });
    const needed = env.COLLECTOR_MIN_WALLET_CENTS - user.walletCents;
    const body = `${left} day${left === 1 ? '' : 's'} left to fund your Collector minimum: top up ${formatPennies(needed)} by ${formatDay(fundBy)}, or you return to Explorer.`;
    push.notify(user.id, { category: 'membership', title: `Collector: ${left} day${left === 1 ? '' : 's'} left`, body, data: { screen: 'Membership' } });
    try {
      await sendMail({
        to: user.email,
        subject: `Collector: ${left} day${left === 1 ? '' : 's'} left to fund your minimum`,
        text: [`Hello ${user.name || 'there'},`, '', body, '', 'Papolona'].join('\n'),
      });
      result.sent += 1;
    } catch (err) {
      result.failed += 1;
      logger.error(`Collector funding reminder for ${user.id} failed`, err.message);
    }
  }
  return result;
}

/** Settles every Collector whose period has run out (run by the dispatcher). Resolves to { allocated, forfeited }. */
async function settleDue(now = new Date()) {
  const result = { allocated: 0, forfeited: 0 };
  const since = new Date(now.getTime() - env.COLLECTOR_PERIOD_DAYS * DAY);
  // Required here: standing requires this module.
  const standing = require('./standing');
  for (const user of await db.users.overdueCollectors(since, now)) {
    try {
      const done = await standing.enforce(user, now);
      if (done.allocated) result.allocated += 1;
      if (done.demotedFrom) result.forfeited += 1;
    } catch (err) {
      logger.error(`Collector terms for ${user.id} failed`, err.message);
    }
  }
  return result;
}

/**
 * Reminds each Collector once, COLLECTOR_REMINDER_DAYS before their deadline, to buy a member's NFT; and
 * warns them if their pennies cannot cover one at its starting price. Resolves to { sent, failed }.
 */
async function remindDue(now = new Date()) {
  const result = { sent: 0, failed: 0 };
  const periodMs = env.COLLECTOR_PERIOD_DAYS * DAY;
  const soon = now.getTime() + env.COLLECTOR_REMINDER_DAYS * DAY;
  for (const { user, lastPurchaseAt } of await db.users.collectorsWithLastPurchase()) {
    if (isCreativeInvestor(user, now)) continue;
    const since = new Date(user.membershipTypeSince ?? user.memberSince ?? now).getTime();
    const dueBy = Math.max(since + periodMs, lastPurchaseAt ? lastPurchaseAt.getTime() + periodMs : 0);
    if (dueBy <= now.getTime() || dueBy > soon) continue;
    if (user.collectorReminderFor && new Date(user.collectorReminderFor).getTime() === dueBy) continue;
    await db.users.update(user.id, { collectorReminderFor: new Date(dueBy) });
    const needed = neededFor(await db.market.collectorAuction(now, user.id));
    const short = needed !== null && user.walletCents < needed;
    push.notify(user.id, {
      category: 'membership',
      title: short ? 'Top up: your pennies are getting low' : "Buy this period's NFT",
      body: short
        ? `Buy a member's NFT by ${formatDay(dueBy)}, or one is bought for you. Your pennies can't cover one now: top up to ${formatPennies(needed)}.`
        : `Buy a member's NFT by ${formatDay(dueBy)}, or Papolona buys one for you at its auction starting price.`,
      data: { screen: 'Marketplace' },
    });
    try {
      await sendMail({
        to: user.email,
        subject: short ? 'Top up your pennies to keep Collector' : "Buy this period's NFT",
        text: [
          `Hello ${user.name || 'there'},`,
          '',
          `As a Collector you buy a member's NFT every ${env.COLLECTOR_PERIOD_DAYS} days. Buy one by ${formatDay(dueBy)}; if you don't, Papolona buys one for you at its auction starting price.`,
          ...(short
            ? [
                '',
                `Your pennies (${formatPennies(user.walletCents)}) can't cover one now while keeping your ${formatPennies(env.COLLECTOR_MIN_WALLET_CENTS)} minimum. Top up to ${formatPennies(needed)}. If they still can't by then, your remaining pennies go to Papolona as a donation and you return to Explorer.`,
              ]
            : []),
          '',
          'Papolona',
        ].join('\n'),
      });
      result.sent += 1;
    } catch (err) {
      result.failed += 1;
      logger.error(`Collector reminder for ${user.id} failed`, err.message);
    }
  }
  return result;
}

module.exports = { settle, settleDue, remindDue, endUnfunded, remindFunding, affordable, neededFor, buyAtStart };
