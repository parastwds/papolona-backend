const crypto = require('crypto');
const env = require('../../config/env');
const db = require('../../db');
const { DuplicateError } = require('../../db/errors');
const ApiError = require('../../utils/ApiError');
const standing = require('../membership/standing');
const { isCreativeInvestor } = require('../membership/creativeInvestor');
const dutch = require('../market/dutch');
const { refCodeFor } = require('./refCode');
const emblems = require('../emblems/emblems.service');

/**
 * Series: after probation, a member may choose a run of 1, 2, 3, 6, 12 or 24 readings (Explorers: 1, 2 and
 * 3). An apprentice doesn't choose: the apprenticeship is made of Singles and then Twins, started for them
 * as they draw (see apprenticeship). Readings are the usual clue, interpretation and journal. In any series each reading the judge passes
 * earns one butterfly emblem, filling one tile of the series' grid in a random
 * order; a fail earns nothing, and the member may resubmit it or move on to the next clue. A reading that
 * fails all its attempts (see clue.service) fails the whole series. The complete set of emblems is one NFT;
 * emblems of an abandoned or failed series stay in the gallery but can never be converted.
 * Each reading must be completed (passed) within READING_WINDOW_HOURS of its draw; a reading left
 * unfinished past that fails the series too. There is no limit on the time between readings.
 *
 * Rewards: singles and twins are practice: they earn emblems, kept in the gallery, but never become NFTs. A Triple (3), Hexa (6), Dozen (12) or Double
 * Dozen (24) earns a butterfly emblem whose rarity rises with the length (common, epic, mythic,
 * legendary). The member keeps it in the gallery or converts it into an NFT for the length's conversion
 * price (demo payments for now; no on-chain minting yet), optionally joining the POC ecosystem. Each
 * conversion keeps a member active for a while (see membership). Converted NFTs can be sold on the
 * marketplace; a completed series can also be auctioned as it is, and becomes an NFT when it sells (see
 * market.service). Putting one up for sale also places it on the public collective artwork, free. Badges are no longer
 * awarded; ones earned before stay in user_badges.
 */

// Every grid is three wide and grows lengthwise (3: 1 x 3, 6: 2 x 3, 12: 4 x 3, 24: 8 x 3).
const OPTIONS = [
  { length: 1, label: 'Single', rows: 1, cols: 1, rarity: 'common', badge: null, nftEligible: false },
  { length: 2, label: 'Twin', rows: 1, cols: 2, rarity: 'common', badge: null, nftEligible: false },
  { length: 3, label: 'Level 1', rows: 1, cols: 3, rarity: 'common', badge: null, nftEligible: true },
  { length: 6, label: 'Level 2', rows: 2, cols: 3, rarity: 'epic', badge: null, nftEligible: true },
  { length: 12, label: 'Level 3', rows: 4, cols: 3, rarity: 'mythic', badge: null, nftEligible: true },
  { length: 24, label: 'Level 4', rows: 8, cols: 3, rarity: 'legendary', badge: null, nftEligible: true },
];
// What converting each level's set of emblems into an NFT costs, in Papolona pennies (the client's
// provisional prices). Prices are set per level, as a class, so they change together; the same values are
// the recommended minimum resale prices for now.
const PENNIES = 'PNY';
const CONVERSION_PRICE_CENTS = { 3: 9000, 6: 18000, 12: 54000, 24: 216000 };
const conversionPrice = (length) =>
  CONVERSION_PRICE_CENTS[length] ? { amountCents: CONVERSION_PRICE_CENTS[length], currency: PENNIES } : null;
const LENGTHS = OPTIONS.map((o) => o.length);
// Explorers may read singles, twins and Level 1 (3) only; full Creators any length. Collectors may make
// practice readings (singles and twins), if they wish: nothing they can convert.
const EXPLORER_LENGTHS = [1, 2, 3];
const COLLECTOR_LENGTHS = [1, 2];
// A Creative Investor can do everything: never limited as an Explorer or a provisional Creator.
const isExplorer = (user) => user.membershipType === 'explorer' && !isCreativeInvestor(user);
/**
 * A Creator who has not converted their first Level 1 series yet: they read like an Explorer (singles,
 * twins, Level 1) and become a full Creator with that first conversion (see convert).
 */
const isProvisionalCreator = (user) =>
  user.membershipType === 'creator' && !user.creatorConfirmedAt && !isCreativeInvestor(user);
/** A Collector (not a Creative Investor): their readings are practice only. */
const isCollectorOnly = (user) =>
  user.status === 'member' && user.membershipType === 'collector' && !isCreativeInvestor(user);
/** Whether the user may do readings: everyone (a Collector's are practice: Singles and Twins). */
const canRead = () => true;
const COLLECTORS_DONT_READ = () =>
  ApiError.forbidden(
    'COLLECTORS_DONT_READ',
    'As a Collector you may make practice readings (Singles and Twins). Switch to Explorer or Creator for the levels.',
  );
/** Explorers buy no other member's work (NFTs, Creators' art, offers): they upgrade first. */
const EXPLORERS_CANNOT_BUY = () =>
  ApiError.forbidden(
    'EXPLORERS_CANNOT_BUY',
    "Explorers can't buy other members' art. Upgrade to Creator or Collector to buy.",
  );
/** The series lengths this member may start. */
const allowedLengths = (user) =>
  isCollectorOnly(user) ? COLLECTOR_LENGTHS : isExplorer(user) || isProvisionalCreator(user) ? EXPLORER_LENGTHS : LENGTHS;
const optionFor = (length) => OPTIONS.find((o) => o.length === length);

// The demo butterfly artworks bundled in the app (assets/collection/butterflies), for every series.
// Practice series started before singles and twins earned emblems have NO_ARTWORK. Series started before
// the butterflies keep their old artwork_N keys, which the app still maps.
const ARTWORK_COUNT = 15;
const ARTWORK_KEYS = Array.from({ length: ARTWORK_COUNT }, (_, i) => `butterfly_${String(i + 1).padStart(2, '0')}`);
const NO_ARTWORK = 'none';
// The lengths whose emblem can become an NFT. Any completed series, Singles and Twins too, can be submitted
// to the collective artwork.
const EMBLEM_LENGTHS = OPTIONS.filter((o) => o.nftEligible).map((o) => o.length);


const HOUR = 60 * 60 * 1000;
const windowMs = () => env.READING_WINDOW_HOURS * HOUR;
// A series that ended without completing: its emblems stay in the gallery but it is lost.
const LOST_STATUSES = ['abandoned', 'failed'];

/** Fisher-Yates with crypto randomness: the order the tiles will be revealed in. */
function shuffledTiles(length) {
  const tiles = Array.from({ length }, (_, i) => i);
  for (let i = tiles.length - 1; i > 0; i -= 1) {
    const j = crypto.randomInt(i + 1);
    [tiles[i], tiles[j]] = [tiles[j], tiles[i]];
  }
  return tiles;
}

// collectorsUntil: when its Collectors' auction closes (null for listings from before auctions).
// Its price now: a Dutch auction's drops (see market/dutch.js), and where it starts and ends.
const toPublicListing = (l) =>
  l && {
    id: l.id,
    priceCents: dutch.currentPrice(l),
    startPriceCents: l.startPriceCents ?? null,
    floorPriceCents: dutch.isDutch(l) ? l.priceCents : null,
    currency: l.currency,
    createdAt: l.createdAt,
    collectorsUntil: l.collectorsUntil ?? null,
  };

/**
 * What the app sees: never the reveal order, so the tiles still to come stay hidden. `listing` is its open
 * marketplace listing, if any.
 */
/** "CR3-00042": membership code, level (P for a practice single or twin), running number. */
function referenceOf(series) {
  if (series.refSeq == null) return null;
  const level = { 3: '1', 6: '2', 12: '3', 24: '4' }[series.length] ?? 'P';
  return `${series.refCode ?? 'ME'}${level}-${String(series.refSeq).padStart(5, '0')}`;
}

/** "Ada L." from "Ada Lovelace", as everywhere members are named to others. */
const shortName = (name = '') => {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (parts.length < 2) return parts[0] ?? 'Member';
  return `${parts[0]} ${parts[parts.length - 1][0].toUpperCase()}.`;
};

// The latest sale of a series, for the app: { priceCents, currency, soldAt, buyer, seller }.
const toPublicSale = (sale) =>
  sale && {
    priceCents: sale.priceCents,
    currency: sale.currency,
    soldAt: sale.soldAt,
    buyer: sale.buyerName ? shortName(sale.buyerName) : null,
    seller: shortName(sale.sellerName),
  };

/**
 * When a completed emblem series stops being protected and opens to adoption (see adoption), or null:
 * practice series, unfinished ones, converted ones and ones bought from others have no protection.
 */
function protectionEnds(series) {
  if (!series || series.status !== 'completed' || !series.completedAt || series.convertedAt) return null;
  if (!optionFor(series.length)?.nftEligible) return null;
  if (series.creatorId && series.creatorId !== series.userId) return null;
  return new Date(new Date(series.completedAt).getTime() + env.ADOPTION_PROTECTION_DAYS * 24 * HOUR);
}

const toPublicSeries = (series, badges = [], listing = null, lastSale = null, parked = false, images = []) =>
  series && {
    id: series.id,
    reference: referenceOf(series),
    length: series.length,
    rows: series.rows,
    cols: series.cols,
    rarity: series.rarity,
    label: optionFor(series.length)?.label ?? `${series.length}`,
    status: series.status,
    artworkKey: series.artworkKey,
    revealedTiles: series.revealedTiles,
    // The butterfly made for each reading that passed (see emblems.service); a tile without one shows the
    // app's own.
    emblems: images,
    revealedCount: series.revealedTiles.length,
    startedAt: series.startedAt,
    lastReadingAt: series.lastReadingAt,
    deadlineAt: series.status === 'active' ? series.deadlineAt : null,
    completedAt: series.completedAt,
    failedAt: series.failedAt ?? null,
    nftEligible: Boolean(optionFor(series.length)?.nftEligible),
    badges,
    publishedAt: series.publishedAt ?? null,
    mintChoice: series.mintChoice ?? null,
    // Converted into an NFT (then it can be sold), and what converting costs.
    convertedAt: series.convertedAt ?? null,
    conversionPrice: conversionPrice(series.length),
    // Papolona's recommended minimum resale price for the level (the seller may ask more, never less).
    suggestedResalePrice: conversionPrice(series.length),
    // A Dutch auction for it: the suggested starting price, and the floor its price drops to.
    auctionPrices: conversionPrice(series.length) && {
      suggestedStartCents: dutch.pricesFor(conversionPrice(series.length).amountCents).suggestedStartCents,
      floorCents: dutch.pricesFor(conversionPrice(series.length).amountCents).floorCents,
      currency: PENNIES,
    },
    // Bought on the marketplace rather than made by its owner.
    acquired: Boolean(series.creatorId && series.creatorId !== series.userId),
    listing: toPublicListing(listing),
    // Auctioned unconverted without a buyer: it takes offers from minOfferCents, and becomes an NFT when
    // its owner accepts one.
    parked: parked && !series.convertedAt,
    minOfferCents:
      parked && !series.convertedAt ? dutch.pricesFor(conversionPrice(series.length).amountCents).floorCents : null,
    // Its latest marketplace sale, if it has changed hands.
    lastSale: toPublicSale(lastSale),
    // Unconverted: protected until then, after which Collectors may adopt it (null when it can't be, as
    // once it has been put up for auction).
    protectedUntil: listing || parked ? null : protectionEnds(series),
    // Adopted by its owner from its maker, for its conversion fee.
    adoptedAt: series.adoptedAt ?? null,
  };

/** Many series for the app, each with its badges and open listing. */
async function withBadges(list) {
  const completed = list.filter((s) => s.status === 'completed').map((s) => s.id);
  const [byId, listings, sales, parked, images] = await Promise.all([
    db.badges.bySeries(completed),
    db.market.activeBySeries(completed),
    db.market.lastSalesBySeries(completed),
    db.market.parkedAmong(completed),
    emblems.bySeries(list.map((s) => s.id)),
  ]);
  return list.map((s) =>
    toPublicSeries(s, byId[s.id] ?? [], listings[s.id] ?? null, sales[s.id] ?? null, parked.has(s.id), images[s.id]),
  );
}

const withBadgesOne = async (series) => (series ? (await withBadges([series]))[0] : null);

/** Fails the user's active series if its latest reading ran out of time. */
const failIfExpired = (userId, now) => db.series.failIfExpired(userId, now, new Date(now.getTime() - windowMs()));

/** The user's active series, after failing it if its latest reading ran out of time. */
async function findActive(userId, now = new Date()) {
  await failIfExpired(userId, now);
  return db.series.findActive(userId);
}

/** The series picker: the lengths, their grids, rarities and rewards. */
function options() {
  return OPTIONS.map((o) => ({ ...o, minDays: o.length }));
}

/**
 * Publishing is free now (an NFT put up for sale joins the collective artwork by itself). price stays, at
 * zero, for app builds that still show it; demoPayments says whether demo payments are on.
 */
const publishInfo = () => ({
  price: { amountCents: 0, currency: PENNIES },
  free: true,
  demoPayments: env.DEMO_PAYMENTS,
});

async function getActive(userId) {
  return withBadgesOne(await findActive(userId));
}

/**
 * Active and completed series, newest first, and abandoned or failed series that earned emblems: the
 * member keeps those emblems in the gallery, but an unfinished series can never be converted into an NFT.
 */
async function list(userId) {
  await failIfExpired(userId, new Date());
  const all = await db.series.list(userId);
  // A failed series is kept even without emblems: its failed reading shows as a placeholder.
  return withBadges(
    all.filter(
      (s) =>
        !LOST_STATUSES.includes(s.status) ||
        (s.artworkKey !== NO_ARTWORK && (s.revealedTiles.length > 0 || s.status === 'failed')),
    ),
  );
}

/**
 * A full Creator who lost Creator for missing a conversion is a Creator again as they start a new
 * non-practice series (Level 1 to 4) with the minimum balance. Resolves to the user as they now are, and
 * whether they rejoined.
 */
async function rejoinLapsedCreator(user, option, now) {
  if (!user.creatorLapsedAt || user.membershipType !== 'explorer' || !option.nftEligible) return { user, rejoined: false };
  if ((user.walletCents ?? 0) < env.CREATOR_MIN_WALLET_CENTS) return { user, rejoined: false };
  await db.users.setMembershipType(user.id, 'creator', now);
  await db.users.update(user.id, { creatorLapsedAt: null });
  require('../push/push.service').notify(user.id, {
    category: 'membership',
    title: 'You are a Creator again',
    body: `Your new ${option.label} series makes you a full Creator again. Convert a series into an NFT every ${env.STANDING_PERIOD_DAYS} days to keep it.`,
    data: { screen: 'Membership' },
  });
  return { user: await db.users.findById(user.id), rejoined: true };
}

/** Starts a series of `length` readings. Members only, one at a time. */
async function start(signedIn, { length }, now = new Date()) {
  // A Creator or Collector who missed their terms is an Explorer from here on.
  const enforced = (await standing.enforce(signedIn, now)).user;
  if (enforced.status !== 'member') {
    throw ApiError.forbidden('MEMBERSHIP_REQUIRED', 'Finish probation and join the collective to start a series.');
  }
  const option = optionFor(length);
  if (!option) throw ApiError.badRequest('INVALID_SERIES_LENGTH', `Choose ${LENGTHS.join(', ')} readings.`);
  // A lapsed full Creator with the minimum is a Creator again with this series.
  const { user } = await rejoinLapsedCreator(enforced, option, now);
  if (!allowedLengths(user).includes(length)) {
    if (isCollectorOnly(user)) throw COLLECTORS_DONT_READ();
    throw ApiError.forbidden(
      'LEVEL_NOT_ALLOWED',
      isProvisionalCreator(user)
        ? 'Convert your first Level 1 series into an NFT to become a full Creator and open every level.'
        : 'Explorers can read singles, twins and Level 1 series. Upgrade to Creator for the other levels.',
    );
  }

  if (await findActive(user.id, now)) {
    throw ApiError.conflict('SERIES_ACTIVE', 'Finish your current series before starting another.');
  }

  try {
    return toPublicSeries(await create(user, option, now));
  } catch (err) {
    // A second request started one first.
    if (err instanceof DuplicateError) {
      throw ApiError.conflict('SERIES_ACTIVE', 'Finish your current series before starting another.');
    }
    throw err;
  }
}

/** Saves a new active series of `option`'s length. Throws DuplicateError when the user already has one. */
const create = (user, option, now) =>
  db.series.create(user.id, {
    length: option.length,
    rows: option.rows,
    cols: option.cols,
    rarity: option.rarity,
    artworkKey: ARTWORK_KEYS[crypto.randomInt(ARTWORK_KEYS.length)],
    revealOrder: shuffledTiles(option.length),
    startedAt: now,
    refCode: refCodeFor(user),
    // Set again as each reading is drawn: that reading's deadline.
    deadlineAt: new Date(now.getTime() + windowMs()),
  });

// The series the apprenticeship is made of, in order: its Singles, its Twins, then (after the
// questionnaire) one Level 1.
const APPRENTICE_LENGTHS = { single: 1, twin: 2, level1: 3 };
const DAY = 24 * HOUR;

/** When the apprentice's clock started: their last restart, else sign-up. */
const apprenticeSince = (user, now) => new Date(user.apprenticeStartedAt ?? user.createdAt ?? now);

/** An apprentice's last activity: their latest reading, or when their apprenticeship (re)started. */
const lastApprenticeActivity = (user, lastDrawAt, now = new Date()) =>
  new Date(Math.max(apprenticeSince(user, now).getTime(), lastDrawAt ? new Date(lastDrawAt).getTime() : 0));

/**
 * Restarts the apprenticeship of an apprentice whose Singles and Twins were not done within APPRENTICE_DAYS:
 * they count from zero again from `now`, and are told so. Resolves to the user as they now are.
 */
async function restartLateApprenticeship(user, now) {
  if (!(await db.users.restartApprenticeship(user.id, user.apprenticeStartedAt, now))) {
    return (await db.users.findById(user.id)) ?? user;
  }
  const body = `Your ${env.APPRENTICE_SINGLES} Singles and ${env.APPRENTICE_TWINS} Twins were not done within ${env.APPRENTICE_DAYS} days, so your apprenticeship starts again from zero today.`;
  require('../push/push.service').notify(user.id, {
    category: 'membership',
    title: 'Your apprenticeship starts again',
    body,
    data: { screen: 'Home' },
  });
  const { sendMail } = require('../../utils/mailer');
  sendMail({
    to: user.email,
    subject: 'Your Papolona apprenticeship starts again',
    text: [`Hello ${user.name || 'there'},`, '', body, '', `You have ${env.APPRENTICE_DAYS} days from today to complete them.`, '', 'Papolona'].join('\n'),
  }).catch(() => {});
  return { ...user, apprenticeStartedAt: now };
}

/**
 * The apprenticeship (probation), in stages:
 * - 'single', then 'twin': APPRENTICE_SINGLES Single series completed, then APPRENTICE_TWINS Twins, within
 *   APPRENTICE_DAYS of starting (sign-up, or the last restart). Not done by then, the apprenticeship starts
 *   again from zero (see restartLateApprenticeship); only series completed since the start count.
 * - 'questionnaire': the opening questionnaire, answered now rather than at sign-up (no clues until then).
 * - 'level1': one Level 1 series (three readings) completed, every reading approved.
 * - 'complete': they choose a membership (the graduation email goes out as they join). A Creator then
 *   starts provisional, and converting a Level 1 into an NFT makes them a full Creator.
 * Each clue an apprentice draws goes into their open Single, Twin or Level 1, or starts the next (see
 * seriesForNewDraw). A reading that fails, or runs out of time, fails its series, which then starts over; a
 * contest that passes the reading restores it. Resolves to { stage, singlesDone, singlesRequired, twinsDone,
 * twinsRequired, practiceDays, practiceStartedAt, practiceEndsAt, practiceLate, restarted,
 * questionnaireDone, level1Done, current, complete }, where current is the series in progress
 * ({ id, length, label, readingsDone }) or null, and restarted says this call started it again.
 */
async function apprenticeship(signedIn, now = new Date()) {
  let user = signedIn;
  const isMember = user.status === 'member';
  const countSince = async () => {
    const done = await db.series.countCompletedByLength(user.id, isMember ? null : apprenticeSince(user, now));
    const singles = Math.min(done[1] ?? 0, env.APPRENTICE_SINGLES);
    const twins = Math.min(done[2] ?? 0, env.APPRENTICE_TWINS);
    return { done, singles, twins, practiceDone: singles >= env.APPRENTICE_SINGLES && twins >= env.APPRENTICE_TWINS };
  };
  let counts = await countSince();
  const endsAt = () => new Date(apprenticeSince(user, now).getTime() + env.APPRENTICE_DAYS * DAY);
  // Not done in time: back to zero.
  let restarted = false;
  if (!isMember && !counts.practiceDone && now > endsAt()) {
    user = await restartLateApprenticeship(user, now);
    restarted = true;
    counts = await countSince();
  }
  const { done, singles: singlesDone, twins: twinsDone } = counts;
  const active = isMember ? null : await findActive(user.id, now);
  const singlesRequired = env.APPRENTICE_SINGLES;
  const twinsRequired = env.APPRENTICE_TWINS;
  const questionnaireDone = Boolean(user.questionnaireSubmission);
  const level1Done = (done[3] ?? 0) >= 1;
  let stage = 'complete';
  if (!isMember) {
    if (singlesDone < singlesRequired) stage = 'single';
    else if (twinsDone < twinsRequired) stage = 'twin';
    else if (!questionnaireDone) stage = 'questionnaire';
    else if (!level1Done) stage = 'level1';
  }
  const current =
    active && Object.values(APPRENTICE_LENGTHS).includes(active.length)
      ? { id: active.id, length: active.length, label: optionFor(active.length).label, readingsDone: active.revealedTiles.length }
      : null;
  return {
    stage,
    singlesDone,
    singlesRequired,
    twinsDone,
    twinsRequired,
    practiceDays: env.APPRENTICE_DAYS,
    practiceStartedAt: apprenticeSince(user, now),
    practiceEndsAt: endsAt(),
    // Kept for app builds that flag a late apprenticeship: it restarts instead now, so never late.
    practiceLate: false,
    restarted,
    questionnaireDone,
    level1Done,
    current,
    complete: stage === 'complete',
  };
}

/**
 * Called as a clue is drawn: the active series the new reading belongs to (abandoning a late one first),
 * or null. An apprentice without one starts the Single or Twin their apprenticeship is at. Call recordDraw
 * once the draw is saved.
 */
async function seriesForNewDraw(user, now) {
  const active = await findActive(user.id, now);
  if (active || user.status !== 'probation') return active;
  const length = APPRENTICE_LENGTHS[(await apprenticeship(user, now)).stage];
  // A finished apprenticeship: readings until they join stand alone.
  if (!length) return null;
  try {
    return await create(user, optionFor(length), now);
  } catch (err) {
    // A second request started it first.
    if (err instanceof DuplicateError) return findActive(user.id, now);
    throw err;
  }
}

/** The draw was saved in the series: it must be completed within the window. */
async function recordDraw(seriesId, { at }) {
  const updated = await db.series.recordDraw(seriesId, { at, deadlineAt: new Date(at.getTime() + windowMs()) });
  return withBadgesOne(updated);
}

/**
 * Called once a reading is judged. A pass in an active series reveals its next tile. A fail that used the
 * reading's last attempt (`outOfAttempts`) fails the active series, a member's or an apprentice's. Resolves
 * to { series, tileIndex } for the app (series null when the reading wasn't in one; tileIndex null when
 * nothing was revealed).
 */
async function onJudged(userId, draw, { outOfAttempts = false } = {}, now = new Date()) {
  if (!draw.seriesId) return { series: null, tileIndex: null };
  if (draw.interpretation?.verdict === 'pass') {
    const revealed = await db.series.revealNext(draw.seriesId, draw.id, now);
    if (revealed) {
      await emblems.onRevealed(draw.seriesId, revealed.tileIndex);
      return { series: await withBadgesOne(revealed.series), tileIndex: revealed.tileIndex };
    }
  } else if (outOfAttempts) {
    const failed = await db.series.fail(draw.seriesId, now);
    if (failed) return { series: await withBadgesOne(failed), tileIndex: null };
  }
  return { series: await withBadgesOne(await db.series.findById(userId, draw.seriesId)), tileIndex: null };
}

/**
 * Called once a failed reading passes on contest. In a series it now counts as the pass it is: its tile is
 * revealed (completing the series with its last), and a failed series is failed no more (active again, or
 * unfinished when another series has been started since). Resolves to { series, tileIndex } like onJudged.
 */
async function onContestPassed(userId, draw, now = new Date()) {
  if (!draw.seriesId) return { series: null, tileIndex: null };
  const restored = await db.series.restoreWithPass(draw.seriesId, draw.id, now);
  if (restored) {
    await emblems.onRevealed(draw.seriesId, restored.tileIndex);
    return { series: await withBadgesOne(restored.series), tileIndex: restored.tileIndex };
  }
  return { series: await withBadgesOne(await db.series.findById(userId, draw.seriesId)), tileIndex: null };
}

/** The user's own series, or 404. */
async function ownSeries(userId, id) {
  const series = await db.series.findById(userId, id);
  if (!series) throw ApiError.notFound('SERIES_NOT_FOUND', 'Series not found.');
  return series;
}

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
 * Places a completed emblem series on the collective artwork, free: its emblems and overall judgement are
 * seen by everyone, its readings only by those adoption allows (see adoption.service). Putting an NFT up for sale does this by itself; app builds from before still call it.
 * Resolves to { series, payment: null }.
 */
async function publish(user, id, now = new Date()) {
  const series = await ownSeries(user.id, id);
  if (series.status !== 'completed') {
    throw ApiError.conflict('SERIES_NOT_COMPLETED', 'Complete the series before publishing it.');
  }
  // Any completed series may join it, Singles and Twins too (they still never become NFTs).
  if (series.publishedAt) throw ApiError.conflict('ALREADY_PUBLISHED', 'This series is already published.');
  const result = await db.series.publish(user.id, id, now);
  if (!result) throw ApiError.conflict('ALREADY_PUBLISHED', 'This series is already published.');
  return { series: await withBadgesOne(result.series), payment: null };
}

/**
 * Makes a series private again: off the collective artwork, its readings' meanings no longer shown. Not
 * while it is up for sale (409 LISTED_FOR_SALE): selling keeps it public. Already private is a no-op.
 * Resolves to { series }.
 */
async function unpublish(user, id, now = new Date()) {
  const series = await ownSeries(user.id, id);
  if (!series.publishedAt) return { series: await withBadgesOne(series) };
  const listing = (await db.market.activeBySeries([id]))[id];
  if (listing) {
    throw ApiError.conflict('LISTED_FOR_SALE', 'A series for sale stays on the collective artwork. Withdraw it from sale first.');
  }
  const result = await db.series.unpublish(user.id, id, now);
  // Listed in the meantime: still public.
  if (!result) {
    const current = await ownSeries(user.id, id);
    if (current.publishedAt) {
      throw ApiError.conflict('LISTED_FOR_SALE', 'A series for sale stays on the collective artwork. Withdraw it from sale first.');
    }
    return { series: await withBadgesOne(current) };
  }
  return { series: await withBadgesOne(result.series) };
}

/** The user's completed emblem series, or the reason it can't be converted. */
async function convertible(signedIn, id) {
  const { user } = await standing.enforce(signedIn);
  if (isExplorer(user)) {
    throw ApiError.forbidden(
      'EXPLORER_CANNOT_PROFIT',
      'Explorers cannot convert emblems into NFTs. Upgrade to Creator or Collector to convert and sell.',
    );
  }
  const series = await ownSeries(user.id, id);
  if (series.status !== 'completed') throw ApiError.conflict('SERIES_NOT_COMPLETED', 'Complete the series first.');
  if (isProvisionalCreator(user) && series.length !== 3 && !series.convertedAt) {
    throw ApiError.forbidden(
      'LEVEL_ONE_FIRST',
      'As a provisional Creator, convert a Level 1 series first: it makes you a full Creator.',
    );
  }
  if (!optionFor(series.length)?.nftEligible) {
    throw ApiError.forbidden('NOT_MINT_ELIGIBLE', 'Only Level 1 to 4 series can be converted into NFTs.');
  }
  return series;
}

/**
 * Converts a completed emblem series into an NFT for its conversion price in pennies, with or without
 * joining the POC ecosystem. Keeps the member active (see membership). A provisional Creator's first
 * Level 1 conversion also makes them a full Creator (paying MEMBERSHIP_CREATOR_CENTS with it, free now). A
 * series made during the apprenticeship (AP) takes the member's code as it converts. 402 NOT_ENOUGH_PENNIES when short. Resolves to { series, payment, creatorConfirmed }.
 */
async function convert(signedIn, id, { poc = false } = {}, now = new Date()) {
  const series = await convertible(signedIn, id);
  if (series.convertedAt) throw ApiError.conflict('ALREADY_CONVERTED', 'This emblem is already an NFT.');
  // In an auction it converts by itself when it sells, at no extra cost.
  const listed = () =>
    ApiError.conflict('LISTED_FOR_SALE', 'This series is in an auction: it becomes an NFT when it sells. Withdraw it from sale to convert it yourself.');
  if ((await db.market.activeBySeries([id]))[id]) throw listed();
  const user = (await db.users.findById(signedIn.id)) ?? signedIn;
  const confirmCreator = isProvisionalCreator(user) && series.length === 3;
  const result = await db.series.convert(
    user.id,
    id,
    poc ? 'mint_poc' : 'mint',
    {
      price: conversionPrice(series.length).amountCents,
      confirmCreator,
      membershipFee: confirmCreator ? env.MEMBERSHIP_CREATOR_CENTS : 0,
      // AP marks a series made during the apprenticeship; as an NFT it carries the member's own code
      // (EX, CR, CO or CI), the codes the marketplace shows.
      refCode: series.refCode === 'AP' ? refCodeFor(user) : null,
    },
    now,
  );
  if (result?.error === 'LISTED') throw listed();
  // A second request converted it first: nothing was charged twice.
  if (!result) throw ApiError.conflict('ALREADY_CONVERTED', 'This emblem is already an NFT.');
  return {
    series: await withBadgesOne(result.series),
    payment: toPayment(result.payment),
    creatorConfirmed: confirmCreator,
  };
}

/**
 * Records what the member wants for an emblem: 'keep' it in the gallery, or 'mint' / 'mint_poc', which
 * converts it (paid, see convert). A converted emblem stays an NFT.
 */
async function setMintChoice(user, id, choice, now = new Date()) {
  if (choice !== 'keep') return (await convert(user, id, { poc: choice === 'mint_poc' }, now)).series;
  const series = await convertible(user, id);
  if (series.convertedAt) throw ApiError.conflict('ALREADY_CONVERTED', 'This emblem is already an NFT.');
  return withBadgesOne(await db.series.setMintChoice(user.id, id, choice, now));
}

module.exports = {
  OPTIONS,
  allowedLengths,
  canRead,
  COLLECTORS_DONT_READ,
  EXPLORERS_CANNOT_BUY,
  isExplorer,
  isCollectorOnly,
  isProvisionalCreator,
  ARTWORK_KEYS,
  NO_ARTWORK,
  EMBLEM_LENGTHS,
  options,
  publishInfo,
  publish,
  unpublish,
  setMintChoice,
  convert,
  conversionPrice,
  withBadges,
  ownSeries,
  toPayment,
  getActive,
  list,
  start,
  apprenticeship,
  lastApprenticeActivity,
  seriesForNewDraw,
  recordDraw,
  onJudged,
  onContestPassed,
  toPublicSeries,
  shuffledTiles,
  protectionEnds,
};
