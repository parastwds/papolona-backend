const crypto = require('crypto');
const env = require('../../config/env');
const db = require('../../db');
const billingService = require('../billing/billing.service');
const ApiError = require('../../utils/ApiError');
const logger = require('../../utils/logger');
const { sendMail, templates } = require('../../utils/mailer');
const users = require('../users/users.service');
const series = require('../series/series.service');
const standing = require('./standing');
const { isCreativeInvestor, untilFrom } = require('./creativeInvestor');
const push = require('../push/push.service');

/**
 * Membership, in three steps:
 * - Apprentice ('probation'): APPRENTICE_SINGLES Singles, then APPRENTICE_TWINS Twins, the questionnaire,
 *   then a Level 1 series (see series.apprenticeship). Joining sends the graduation certificate by email.
 * - Member: once the apprenticeship is complete the user joins the collective and chooses a membership
 *   (MEMBERSHIP_TYPES: Explorer, Creator or Collector), which unlocks series. Explorer and Collector start
 *   at once. Creator starts provisional: they read like an Explorer until their first Level 1 conversion
 *   makes them a full Creator; a member who was a full Creator before is full again at once. Creator and
 *   Collector are free, but each keeps a minimum balance (CREATOR_MIN_WALLET_CENTS, COLLECTOR_MIN_WALLET_CENTS). Members keep their emblems in their gallery and can buy on the marketplace. The
 *   membership is separate from the questionnaire's cohort, which only suggests one.
 * - Active member: a member who has converted an NFT they made within the last ACTIVE_WINDOW_DAYS (the
 *   Sensitisation Package is no longer needed). Each conversion opens a new window; there is no upper limit.
 *   Only active members can sell their NFTs on the marketplace. A member whose window closes is no longer
 *   active until they convert again; they keep everything else.
 * Everything is paid in Papolona pennies (see pennies.service), except the Sensitisation Package and a gift
 * to Papolona, which are real money (demo payments only for now), like penny packs.
 */

const DAY = 24 * 60 * 60 * 1000;
// Prices are in Papolona pennies; the *_CENTS settings are pennies (1 penny = 1 cent).
const PENNIES = 'PNY';
const windowMs = () => env.ACTIVE_WINDOW_DAYS * DAY;

/**
 * The package active membership asks for, bought once: the Sensitisation Package, "Initiation into the
 * Papolona Method". Its id stays 'stone_triptych' for orders placed before it was renamed. Orders of the
 * old 'retreat' package (stone, triptych and a stay) still count; it is no longer sold, as the retreat is
 * now by application (see retreatStatus).
 */
const PACKAGES = [
  {
    id: 'stone_triptych',
    title: 'Sensitisation Package',
    subtitle: 'Initiation into the Papolona Method',
    includes: [
      'The Meditation Stone',
      'Original Enigma Prism art by Mark Dolamore',
      'Initiation materials',
      'A retreat séjour at Château de Puycharnaud',
    ],
    priceCents: () => env.PACKAGE_STONE_TRIPTYCH_CENTS,
  },
];
const PACKAGE_IDS = PACKAGES.map((p) => p.id);

const packagePrice = (pkg) => {
  const priceCents = pkg.priceCents();
  return {
    priceCents,
    postageCents: env.STONE_POSTAGE_CENTS,
    totalCents: priceCents + env.STONE_POSTAGE_CENTS,
    // Real money, like the retreat's price range: the package is posted, not spent in the app.
    currency: env.PACKAGE_CURRENCY,
  };
};
const findPackage = (id) => PACKAGES.find((p) => p.id === id);
const listPackages = () =>
  PACKAGES.map((p) => ({ id: p.id, title: p.title, subtitle: p.subtitle, includes: p.includes, ...packagePrice(p) }));

/**
 * The Château de Puycharnaud retreat: a few days, a few places a year, by application. Its price range is
 * shown; nothing is charged when applying. { days, priceFromCents, priceToCents, currency, application }.
 */
async function retreatStatus(user) {
  return {
    days: env.RETREAT_DAYS,
    priceFromCents: env.RETREAT_PRICE_FROM_CENTS,
    priceToCents: env.RETREAT_PRICE_TO_CENTS,
    currency: env.PACKAGE_CURRENCY,
    application: await db.retreat.findApplication(user.id),
  };
}
// The first package, which app builds from before packages show as "the stone".
const stonePrice = () => packagePrice(PACKAGES[0]);

/**
 * The memberships a member chooses from at graduation, and can change later (prices are provisional;
 * demo payments charge the first month of a paid one):
 * - Explorer: free; singles, twins and Level 1 series only, a Level 1 at least every EXPLORER_PERIOD_DAYS;
 *   cannot convert, sell or buy other members' work; may receive investors' offers on a Level 1.
 * - Creator: keeps CREATOR_MIN_WALLET_CENTS; every level once full; converts and sells NFTs; converts at
 *   least once every STANDING_PERIOD_DAYS.
 * - Collector: free, keeps COLLECTOR_MIN_WALLET_CENTS (COLLECTOR_FUND_GRACE_DAYS to fund it after choosing);
 *   buys NFTs, practice readings only; buys a member's NFT every COLLECTOR_PERIOD_DAYS, or is allocated
 *   one; unable to cover it, forfeits the membership and their pennies (collectorTerms.js).
 */
const MEMBERSHIP_TYPES = [
  {
    id: 'explorer',
    title: 'Explorer',
    tagline: 'For personal growth',
    benefits: [
      'Free after graduation',
      'Single, Twin and Level 1 readings',
      `Complete at least one Level 1 series every ${env.EXPLORER_PERIOD_DAYS} days`,
      "Investors can make offers on your Level 1 series; you profit once you upgrade to Creator",
      "Can't buy other members' art",
      'Community participation',
    ],
    priceCents: () => env.MEMBERSHIP_EXPLORER_CENTS,
  },
  {
    id: 'creator',
    title: 'Creator',
    tagline: 'For artists, writers and entrepreneurs',
    // As the client's table words it (section 7).
    benefits: [
      `Keep a minimum balance of ${env.CREATOR_MIN_WALLET_CENTS.toLocaleString('en-US')} pennies`,
      'Start as a provisional Creator: Single, Twin and Level 1 readings, free',
      'Convert your first Level 1 series into an NFT to become a full Creator: every level, 1 to 4, converting and selling NFTs',
      `Convert at least one series every ${env.STANDING_PERIOD_DAYS} days, or return to Explorer`,
      'Back to Explorer? Start a new Level 1 or higher series with the minimum balance to be a Creator again',
      'Papolona acts as your agent: sales revenue shared 50/50',
    ],
    priceCents: () => env.MEMBERSHIP_CREATOR_CENTS,
  },
  {
    id: 'collector',
    title: 'Collector',
    tagline: 'For collecting and provenance',
    // The terms (see standing.js), as the client worded them.
    benefits: [
      "Buy Papolona members' NFTs at auction, or adopt their series",
      `Every ${env.COLLECTOR_PERIOD_DAYS} days, buy a member's NFT, or Papolona buys one for you at its auction starting price`,
      `Keep a minimum balance of ${env.COLLECTOR_MIN_WALLET_CENTS.toLocaleString('en-US')} pennies: you have ${env.COLLECTOR_FUND_GRACE_DAYS} days to fund it after choosing Collector`,
      'Practice readings (Singles and Twins) if you wish',
      'Collection management',
      'Failure to comply forfeits the membership, and your pennies go to Papolona as a donation',
    ],
    priceCents: () => env.MEMBERSHIP_COLLECTOR_CENTS,
  },
];
const MEMBERSHIP_TYPE_IDS = MEMBERSHIP_TYPES.map((t) => t.id);
const findType = (id) => MEMBERSHIP_TYPES.find((t) => t.id === id);
const listTypes = () =>
  MEMBERSHIP_TYPES.map(({ priceCents, ...t }) => ({ ...t, priceCents: priceCents(), currency: PENNIES }));

// The membership the questionnaire's cohort suggests; patrons commission and buy work, like collectors.
const SUGGESTED_BY_COHORT = { creator: 'creator', collector: 'collector', patron: 'collector', explorer: 'explorer' };
const suggestedType = (user) => SUGGESTED_BY_COHORT[user.cohort] ?? 'explorer';

/**
 * Charges the first month of a paid membership in pennies (402 NOT_ENOUGH_PENNIES when short). Free ones,
 * and a provisional Creator (who pays with their first conversion), charge nothing.
 */
async function chargeMembership(user, type) {
  const amount = type.priceCents();
  if (amount === 0) return null;
  if (type.id === 'creator' && !user.creatorConfirmedAt) return null;
  return (await db.pennies.pay(user.id, 'membership', amount, 'membership')).payment;
}

/** Where a Creator stands: 'provisional' until their first Level 1 conversion, then 'full'; null otherwise. */
const creatorStage = (user) =>
  user.status === 'member' && user.membershipType === 'creator' ? (user.creatorConfirmedAt ? 'full' : 'provisional') : null;

const toPayment = (p) => ({
  id: p.id,
  purpose: p.purpose,
  amountCents: p.amountCents,
  currency: p.currency,
  provider: p.provider,
  status: p.status,
  createdAt: p.createdAt,
});

/**
 * Where the user stands on active membership: { isActive, stoneOrdered, lastConversionAt, activeUntil,
 * windowDays, creativeInvestorUntil }. activeUntil is when the current window closes (null before the
 * first conversion); creativeInvestorUntil is set while a Creative Investor is active through that status.
 */
async function activeStatus(user, now = new Date()) {
  const [lastConversionAt, stone] = await Promise.all([
    db.market.lastConversionAt(user.id),
    db.market.findStoneOrder(user.id),
  ]);
  const activeUntil = lastConversionAt ? new Date(lastConversionAt.getTime() + windowMs()) : null;
  return {
    // Active: an NFT converted recently (the package is no longer needed). A Creative Investor always is.
    isActive:
      isCreativeInvestor(user, now) || (user.status === 'member' && Boolean(activeUntil && activeUntil > now)),
    stoneOrdered: Boolean(stone),
    lastConversionAt,
    activeUntil,
    windowDays: env.ACTIVE_WINDOW_DAYS,
    // Set while active as a Creative Investor (no package or conversion needed): until when.
    creativeInvestorUntil: isCreativeInvestor(user, now) ? user.creativeInvestorUntil : null,
  };
}

const YEAR_MS = 365 * DAY;

/** Real-money gifts to Papolona in the last 12 months, in MEMBERSHIP_CURRENCY cents. */
async function donatedThisYear(userId, now = new Date()) {
  const gifts = await db.payments.paidSince(userId, 'donation', new Date(now.getTime() - YEAR_MS));
  return gifts.filter((g) => g.currency === env.MEMBERSHIP_CURRENCY).reduce((sum, g) => sum + g.amountCents, 0);
}

/**
 * Where the user stands on Creative Investor: { active, until, thresholdCents, donatedCents, currency,
 * months }. donatedCents is what they gave in the last 12 months, toward the threshold.
 */
async function creativeInvestorStatus(user, now = new Date()) {
  return {
    active: isCreativeInvestor(user, now),
    until: user.creativeInvestorUntil ?? null,
    thresholdCents: env.CREATIVE_INVESTOR_CENTS,
    // Mark Dolamore original art worth the same makes one too (granted by the team).
    artThresholdCents: env.CREATIVE_INVESTOR_CENTS,
    // What a Creative Investor keeps in pennies, at all times.
    minWalletCents: env.CREATIVE_INVESTOR_MIN_WALLET_CENTS,
    donatedCents: await donatedThisYear(user.id, now),
    currency: env.MEMBERSHIP_CURRENCY,
    months: env.CREATIVE_INVESTOR_MONTHS,
  };
}

const formatDay = (date) => new Intl.DateTimeFormat('en-GB', { dateStyle: 'long', timeZone: 'UTC' }).format(date);

/**
 * Makes the user a Creative Investor until `until` (CREATIVE_INVESTOR_MONTHS from now by default), or
 * longer if they already are until later; they are told by email and push. `reason` is logged. Resolves
 * to the user as they now are.
 */
async function grantCreativeInvestor(user, { until = untilFrom(new Date()), reason = '' } = {}) {
  const current = user.creativeInvestorUntil ? new Date(user.creativeInvestorUntil) : null;
  const end = current && current > until ? current : until;
  await db.users.update(user.id, { creativeInvestorUntil: end, creativeInvestorReminderFor: null });
  logger.info(`Creative Investor granted to ${user.id} until ${end.toISOString()}${reason ? ` (${reason})` : ''}`);
  push.notify(user.id, {
    category: 'membership',
    title: 'You are a Creative Investor',
    body: `Everything in Papolona is open to you until ${formatDay(end)}, with priority for collaborations.`,
    data: { screen: 'Membership' },
  });
  await sendMail({
    to: user.email,
    subject: 'You are a Papolona Creative Investor',
    text: [
      `Hello ${user.name},`,
      '',
      `Thank you. You are a Papolona Creative Investor until ${formatDay(end)}.`,
      '',
      `Every part of Papolona is open to you: readings at every level, converting and selling NFTs, offering your own art as editions and bidding in the Collectors’ auctions, with no monthly fee and no terms to meet beyond keeping ${env.CREATIVE_INVESTOR_MIN_WALLET_CENTS.toLocaleString('en-US')} pennies. You also have priority for collaborating with Papolona: propose one from Membership in the app.`,
      '',
      'Papolona',
    ].join('\n'),
  }).catch((err) => logger.error('Creative Investor email failed', err.message));
  return db.users.findById(user.id);
}

/** Revokes the status (the team only). Resolves to the user as they now are. */
async function revokeCreativeInvestor(user) {
  await db.users.update(user.id, { creativeInvestorUntil: null, creativeInvestorReminderFor: null });
  return db.users.findById(user.id);
}

/**
 * A member's message to the team about Creative Investor: an expression of interest, or (from a Creative
 * Investor) a priority collaboration proposal, e.g. running the Papolona experiment in their company or
 * institution. Emailed to the team. Resolves to { sent: true }.
 */
async function contactCreativeInvestor(user, { organisation, role = '', message }) {
  const active = isCreativeInvestor(user);
  await sendMail({
    to: retreatInbox(),
    subject: active
      ? `PRIORITY collaboration proposal from a Creative Investor: ${organisation}`
      : `Creative Investor interest: ${organisation}`,
    text: [
      active
        ? 'A Creative Investor proposes a collaboration. They have priority.'
        : 'A member is interested in becoming a Creative Investor.',
      '',
      `Name: ${user.name}`,
      `Email: ${user.email}`,
      `Phone: ${user.phone || 'not given'}`,
      `Organisation: ${organisation}`,
      `Role: ${role || 'not given'}`,
      `Membership: ${user.membershipType ?? user.status}${active ? `, Creative Investor until ${formatDay(new Date(user.creativeInvestorUntil))}` : ''}`,
      '',
      'Their message:',
      message,
      '',
      active
        ? 'Reply to them by email.'
        : `To make them a Creative Investor once their purchase of Mark Dolamore original art is confirmed, grant it (POST /api/v1/admin/creative-investors).`,
    ].join('\n'),
  });
  return { sent: true };
}

/**
 * Membership screen: where the user stands, whether they can join now, active membership, and the terms
 * their membership asks of them (a Creator or Collector who missed them returns to Explorer here).
 */
async function getStatus(signedIn, now = new Date()) {
  const { user, demotedFrom, allocated, forfeitedCents, unfunded } = await standing.enforce(signedIn, now);
  const [probation, active, stoneOrder, retreat, terms] = await Promise.all([
    users.getProbation(user),
    activeStatus(user, now),
    db.market.findStoneOrder(user.id),
    retreatStatus(user),
    standing.standing(user, now),
  ]);
  const isMember = user.status === 'member';
  const canJoin = !isMember && probation.complete;
  return {
    status: user.status,
    isMember,
    memberSince: user.memberSince ?? null,
    // null for members from before the choice existed: the app asks them to choose.
    membershipType: user.membershipType ?? null,
    membershipTypes: listTypes(),
    // The series lengths this member may start (Explorers: 1, 2 and 6); none before membership.
    allowedSeriesLengths: isMember ? series.allowedLengths(user) : [],
    // Explorers cannot convert or sell.
    canProfit: isMember && !series.isExplorer(user),
    // Everyone reads now; a Collector's readings are practice (Singles and Twins, see allowedSeriesLengths).
    canRead: series.canRead(user),
    // 'provisional' until a Creator's first Level 1 conversion, then 'full'; null for other memberships.
    creatorStage: isCreativeInvestor(user, now) ? null : creatorStage(user),
    // Choosing Creator now starts provisional and free until the first Level 1 NFT (false for someone who was
    // a full Creator before: their first month is charged at once).
    creatorStartsFree: !user.creatorConfirmedAt,
    // What Collector asks to hold, at all times (joining needs it too).
    collectorMinWalletCents: env.COLLECTOR_MIN_WALLET_CENTS,
    // What Creator asks to hold, at all times (joining needs it too).
    creatorMinWalletCents: env.CREATOR_MIN_WALLET_CENTS,
    // Offering their own art as editions: full Creators and Creative Investors.
    canOfferArt:
      isCreativeInvestor(user, now) ||
      (user.membershipType === 'creator' && Boolean(user.creatorConfirmedAt) && isMember),
    creativeInvestor: await creativeInvestorStatus(user, now),
    // Collectors are reminded now and then that they can start creating too (Home shows a card).
    creatorInvite: isMember && user.membershipType === 'collector',
    // What a Creator or Collector must do each period to keep their membership, and by when.
    standing: terms,
    // Set once, when this call moved the member back to Explorer: the membership they lost.
    demotedFrom,
    // Just now, as the Collector terms say: an NFT bought for them, or their pennies forfeited.
    allocated: allocated ?? null,
    forfeitedCents: forfeitedCents ?? 0,
    // A Collector who did not fund the minimum in time is an Explorer again: shown for a week after the
    // deadline (whichever request or reminder moved them).
    collectorUnfunded:
      Boolean(unfunded) ||
      (user.membershipType !== 'collector' &&
        Boolean(user.collectorFundBy) &&
        new Date(user.collectorFundBy) <= now &&
        now - new Date(user.collectorFundBy) < 7 * DAY),
    // A Collector still funding the minimum: { fundBy, daysLeft } (null otherwise).
    collectorGrace: standing.collectorGrace(user, now),
    collectorFundGraceDays: env.COLLECTOR_FUND_GRACE_DAYS,
    // A full Creator moved back to Explorer: a new Level 1 or higher series with the minimum makes them one again.
    creatorLapsed: Boolean(user.creatorLapsedAt) && user.membershipType === 'explorer',
    // Lost Collector before: rejoining needs one NFT bought at once at its auction starting price.
    collectorLapsed: Boolean(user.collectorLapsedAt),
    wallet: { balanceCents: user.walletCents ?? 0, currency: PENNIES },
    suggestedType: suggestedType(user),
    probation,
    free: true,
    price: null,
    canJoin,
    // Kept for app builds from before membership was free: they show their pay button when this is true.
    canPay: canJoin,
    demoPayments: env.DEMO_PAYMENTS,
    active,
    stone: { ...stonePrice(), order: stoneOrder },
    packages: listPackages(),
    retreat,
  };
}

/**
 * Makes a user who has finished probation a member with the membership they chose, which every new member
 * must choose, charging the first month of a paid one. Resolves to { membership, payment }.
 * (Members who joined before the choice existed may have none; they can choose with chooseType.)
 */
async function join(user, typeId) {
  const type = findType(typeId);
  if (!type) throw ApiError.badRequest('MEMBERSHIP_TYPE_REQUIRED', 'Choose Explorer, Creator or Collector.');
  if (user.status === 'member') throw ApiError.conflict('ALREADY_MEMBER', 'You are already a member.');
  const probation = await users.getProbation(user);
  if (!probation.complete) {
    throw ApiError.forbidden(
      'PROBATION_INCOMPLETE',
      `Membership opens after the apprenticeship: ${probation.singlesRequired} Singles, ${probation.twinsRequired} Twins, the questionnaire, then a Level 1 series. So far: ${probation.singlesDone} Singles and ${probation.twinsDone} Twins${probation.level1Done ? ', and the Level 1' : ''}.`,
    );
  }
  assertMinimum(user, type);
  // Short of pennies for a paid membership: refused before anything changes.
  const fee = type.id === 'creator' && !user.creatorConfirmedAt ? 0 : type.priceCents();
  if (fee > (user.walletCents ?? 0)) {
    throw new ApiError(402, 'NOT_ENOUGH_PENNIES', `This membership needs ${fee.toLocaleString('en-US')} pennies.`, {
      needed: fee,
      balance: user.walletCents ?? 0,
    });
  }
  // False when another request promoted the user first (a double tap): nothing is charged.
  if (!(await db.users.promoteToMember(user.id, new Date(), type.id))) {
    throw ApiError.conflict('ALREADY_MEMBER', 'You are already a member.');
  }
  const payment = await chargeMembership(user, type);
  await startCollectorGrace(user, type.id);
  const updated = await db.users.findById(user.id);
  // Joining is graduating from the apprenticeship: the certificate goes out by email.
  const date = new Date().toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric' });
  sendMail({ to: user.email, ...templates.graduation(user.name, { membership: type.title, date }) }).catch((err) =>
    logger.error('Graduation mail failed', err),
  );
  return { membership: await getStatus(updated), payment: payment && toPayment(payment) };
}

/**
 * A member who lost Collector for its terms rejoins by buying one NFT at once: the oldest in the Collectors'
 * auction they can pay at its starting price while keeping the minimum. Resolves to { listingId, seriesId,
 * priceCents }, or null when they never lost it. Refused with NO_COLLECTOR_AUCTION (nothing to buy) or
 * NOT_ENOUGH_PENNIES (with what they need).
 */
async function buyToRejoin(user, now = new Date()) {
  if (!user.collectorLapsedAt || isCreativeInvestor(user, now)) return null;
  const collectorTerms = require('./collectorTerms');
  const listings = await db.market.collectorAuction(now, user.id);
  if (listings.length === 0) {
    throw ApiError.conflict(
      'NO_COLLECTOR_AUCTION',
      'Rejoining Collector means buying one NFT at once, and none is in the Collectors’ auction right now. Try again when one is.',
    );
  }
  const pick = collectorTerms.affordable(listings, user.walletCents ?? 0);
  if (!pick) {
    const needed = collectorTerms.neededFor(listings);
    throw new ApiError(
      402,
      'NOT_ENOUGH_PENNIES',
      `Rejoining Collector needs ${needed.toLocaleString('en-US')} pennies: one NFT at its starting price, and the minimum kept.`,
      { needed, balance: user.walletCents ?? 0 },
    );
  }
  const bought = await collectorTerms.buyAtStart(user.id, pick, now);
  if (!bought) throw ApiError.conflict('LISTING_CLOSED', 'That NFT was just sold. Please try again.');
  return { listingId: pick.id, seriesId: pick.seriesId, priceCents: pick.startPriceCents };
}

/**
 * Choosing Collector without the minimum starts COLLECTOR_FUND_GRACE_DAYS to fund it (see standing); with
 * it, or choosing anything else, there is none.
 */
async function startCollectorGrace(user, typeId, now = new Date()) {
  const short = typeId === 'collector' && !isCreativeInvestor(user, now) && (user.walletCents ?? 0) < env.COLLECTOR_MIN_WALLET_CENTS;
  await db.users.update(user.id, {
    collectorFundBy: short ? new Date(now.getTime() + env.COLLECTOR_FUND_GRACE_DAYS * DAY) : null,
    collectorFundRemindedAt: null,
  });
}

/**
 * Creator needs its minimum balance from the start (Creative Investors have no terms). Collector has
 * COLLECTOR_FUND_GRACE_DAYS to fund it instead (see startCollectorGrace), except to rejoin after losing it.
 */
function assertMinimum(user, type) {
  if (isCreativeInvestor(user)) return;
  if (type.id === 'collector' && !user.collectorLapsedAt) return;
  const minimum = minimumFor(type.id);
  const balance = user.walletCents ?? 0;
  if (minimum > 0 && balance < minimum) {
    throw new ApiError(
      402,
      'NOT_ENOUGH_PENNIES',
      `${type.title} needs a balance of ${minimum.toLocaleString('en-US')} pennies.`,
      { needed: minimum, balance },
    );
  }
}

// The least a Creator or Collector keeps in their wallet; 0 for Explorers.
const minimumFor = (typeId) =>
  typeId === 'collector' ? env.COLLECTOR_MIN_WALLET_CENTS : typeId === 'creator' ? env.CREATOR_MIN_WALLET_CENTS : 0;

/**
 * Switches a member's membership, at any time. Each switch to a paid membership charges its first month
 * again in pennies, even if the member had it before; Collector is free. Switching to Creator starts
 * provisional (free until the first Level 1 conversion) unless the member was a full Creator before.
 * Members only. Resolves to { membership, payment }.
 */
async function chooseType(user, typeId) {
  const type = findType(typeId);
  if (!type) throw ApiError.badRequest('UNKNOWN_MEMBERSHIP', 'Choose Explorer, Creator or Collector.');
  if (user.status !== 'member') {
    throw ApiError.forbidden('MEMBERSHIP_REQUIRED', 'Join the collective before choosing a membership.');
  }
  if (user.membershipType === type.id) {
    throw ApiError.conflict('SAME_MEMBERSHIP', `This is already your membership.`);
  }
  assertMinimum(user, type);
  // Back to Collector after losing it: one NFT bought at once, at its auction starting price.
  const rejoined = type.id === 'collector' ? await buyToRejoin(user) : null;
  const payment = await chargeMembership(user, type);
  await db.users.setMembershipType(user.id, type.id);
  await startCollectorGrace(user, type.id);
  if (rejoined) await db.users.update(user.id, { collectorLapsedAt: null });
  if (type.id === 'creator') await db.users.update(user.id, { creatorLapsedAt: null });
  const updated = await db.users.findById(user.id);
  return { membership: await getStatus(updated), payment: payment && toPayment(payment), rejoined };
}

/**
 * Orders a package (PACKAGES), shipped to `address`, for its price plus postage, in real money
 * (PACKAGE_CURRENCY; demo payments only for now). Members only, one package per member. Resolves to
 * { order, payment, membership }.
 */
async function orderStone(user, address, packageId = PACKAGES[0].id) {
  const pkg = findPackage(packageId);
  if (!pkg) throw ApiError.badRequest('UNKNOWN_PACKAGE', 'This package is not on offer.');
  if (user.status !== 'member') {
    throw ApiError.forbidden('MEMBERSHIP_REQUIRED', 'Join the collective before ordering your package.');
  }
  if (await db.market.findStoneOrder(user.id)) {
    throw ApiError.conflict('STONE_ALREADY_ORDERED', 'You have already ordered your package.');
  }
  if (!env.DEMO_PAYMENTS) throw new ApiError(503, 'PAYMENTS_UNAVAILABLE', 'Payments are not available yet.');
  const { totalCents, currency } = packagePrice(pkg);
  const result = await db.market.orderStone(user.id, pkg.id, address, {
    amountCents: totalCents,
    currency,
    provider: 'demo',
    providerRef: `demo_${crypto.randomUUID()}`,
    billing: await billingService.snapshot(user.id),
  });
  // A second request ordered first: nothing was charged twice.
  if (!result) throw ApiError.conflict('STONE_ALREADY_ORDERED', 'You have already ordered your package.');
  return { order: result.order, payment: toPayment(result.payment), membership: await getStatus(user) };
}

/** Who reads retreat applications: RETREAT_APPLICATIONS_EMAIL, else the SMTP account, else MAIL_FROM. */
function retreatInbox() {
  if (env.RETREAT_APPLICATIONS_EMAIL) return env.RETREAT_APPLICATIONS_EMAIL;
  if (env.SMTP_USER && env.SMTP_USER.includes('@')) return env.SMTP_USER;
  const match = env.MAIL_FROM.match(/<([^>]+)>/);
  return (match ? match[1] : env.MAIL_FROM).trim();
}

/** The email the team gets for one application: who applied, how to reach them, and what they wrote. */
const applicationMail = (user, application) => ({
  subject: `Retreat application: ${user.name}`,
  text: [
    'A member has applied for the Château de Puycharnaud retreat.',
    '',
    `Name: ${user.name}`,
    `Email: ${user.email}`,
    `Phone: ${user.phone || 'not given'}`,
    `Member since: ${user.memberSince ? new Date(user.memberSince).toDateString() : 'unknown'}`,
    `Applied: ${new Date(application.createdAt).toUTCString()}`,
    '',
    'Why they would like to come:',
    application.motivation,
    '',
    `Application id: ${application.id}`,
    'Reply to the member by email. To accept or decline, set the status of this application in retreat_applications.',
  ].join('\n'),
});

/**
 * Applies for the Château de Puycharnaud retreat with a few words on why. Members only, once; the team
 * reviews applications and writes to the member. Resolves to { application, membership }.
 */
async function applyForRetreat(user, motivation) {
  if (user.status !== 'member') {
    throw ApiError.forbidden('MEMBERSHIP_REQUIRED', 'Join the collective before applying for the retreat.');
  }
  const application = await db.retreat.apply(user.id, motivation);
  if (!application) throw ApiError.conflict('ALREADY_APPLIED', 'You have already applied for the retreat.');
  // The team reads applications by email. A failed send is logged; the application is saved either way.
  await sendMail({ to: retreatInbox(), ...applicationMail(user, application) }).catch((err) =>
    logger.error('Retreat application mail failed', err),
  );
  return { application, membership: await getStatus(user) };
}

const MIN_DONATION_CENTS = 100;
// Up to 100,000: enough for a gift that makes the giver a Creative Investor.
const MAX_DONATION_CENTS = 10000000;

/**
 * A gift to Papolona from any signed-in user, apprentice or member, in real money (demo payments only for
 * now; not pennies): it goes to the ecosystem like Papolona's share of sales. Resolves to { payment }.
 */
async function donate(user, amountCents) {
  if (!Number.isInteger(amountCents) || amountCents < MIN_DONATION_CENTS || amountCents > MAX_DONATION_CENTS) {
    throw ApiError.badRequest('INVALID_AMOUNT', 'Choose an amount between 1 and 100,000.');
  }
  if (!env.DEMO_PAYMENTS) throw new ApiError(503, 'PAYMENTS_UNAVAILABLE', 'Payments are not available yet.');
  const payment = await db.payments.record(user.id, 'donation', {
    amountCents,
    currency: env.MEMBERSHIP_CURRENCY,
    provider: 'demo',
    providerRef: `demo_${crypto.randomUUID()}`,
    billing: await billingService.snapshot(user.id),
  });
  // Gifts reaching the threshold within 12 months make a member a Creative Investor.
  let creativeInvestor = false;
  if (user.status === 'member' && !isCreativeInvestor(user)) {
    if ((await donatedThisYear(user.id)) >= env.CREATIVE_INVESTOR_CENTS) {
      await grantCreativeInvestor(user, { reason: 'donations' });
      creativeInvestor = true;
    }
  }
  return { payment: toPayment(payment), creativeInvestor };
}

module.exports = {
  getStatus,
  donate,
  creatorStage,
  creativeInvestorStatus,
  grantCreativeInvestor,
  revokeCreativeInvestor,
  contactCreativeInvestor,
  join,
  chooseType,
  activeStatus,
  orderStone,
  applyForRetreat,
  windowMs,
  PACKAGE_IDS,
  MEMBERSHIP_TYPE_IDS,
};
