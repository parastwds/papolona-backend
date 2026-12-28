const env = require('../../config/env');
const db = require('../../db');
const { DuplicateError } = require('../../db/errors');
const ApiError = require('../../utils/ApiError');
const logger = require('../../utils/logger');
const series = require('../series/series.service');
const standing = require('../membership/standing');
const { isCreativeInvestor } = require('../membership/creativeInvestor');
const push = require('../push/push.service');

/**
 * Adoption: what happens to a completed emblem series its maker does not convert.
 * - Protection: for ADOPTION_PROTECTION_DAYS (30) after it is completed, nobody else sees it. Its maker can
 *   convert it (then sell it in the Collectors' auction, readings and all) or leave it.
 * - Open to adoption: once protection ends, its emblems show on its maker's profile and to Collectors
 *   (Collector members and Creative Investors). Its questions and interpretations stay hidden.
 * - Notice: a Collector asks to see its readings. The owner has ADOPTION_NOTICE_HOURS (24) to answer;
 *   silence counts as no. Converting it in that time keeps it theirs.
 * - Adoption: once the owner has answered (yes or no) or the time is up, the Collector may pay its
 *   conversion fee, and the series becomes their NFT. Its maker stays its creator. An Explorer whose Level 1
 *   is converted this way gets EXPLORER_SHARE_PERCENT of the fee at once.
 * - Auction: a series its maker put up for auction (see market) is never adopted: it is bought there, or by
 *   an offer once it is parked unsold.
 */

const DAY = 24 * 60 * 60 * 1000;
const HOUR = 60 * 60 * 1000;

const isCollector = (user) =>
  (user.status === 'member' && user.membershipType === 'collector') || isCreativeInvestor(user);

/** Series completed before this are protected no more. */
const protectedBefore = (now) => new Date(now.getTime() - env.ADOPTION_PROTECTION_DAYS * DAY);

/** When a series' protection ends, or null when it has none (practice, unfinished, converted, bought). */
const protectedUntil = (s) => series.protectionEnds(s);

const isOpen = async (s, now) => {
  const until = protectedUntil(s);
  return Boolean(until && until <= now) && !(await db.adoption.isAuctioned(s.id));
};

/** What its owner gets when a Collector converts this series by adopting it: an Explorer's Level 1 only. */
const ownerShare = (s, owner) =>
  owner && s.length === 3 && series.isExplorer(owner)
    ? Math.floor((series.conversionPrice(s.length).amountCents * env.EXPLORER_SHARE_PERCENT) / 100)
    : 0;

const shortName = (name = '') => {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (parts.length < 2) return parts[0] ?? 'Member';
  return `${parts[0]} ${parts[parts.length - 1][0].toUpperCase()}.`;
};

const levelName = (length) => ({ 3: 'Level 1', 6: 'Level 2', 12: 'Level 3', 24: 'Level 4' }[length] ?? 'series');

const toRequest = (r) =>
  r && {
    id: r.id,
    status: r.status,
    revealed: r.revealed,
    expiresAt: r.expiresAt,
    answeredAt: r.answeredAt,
    createdAt: r.createdAt,
  };

/** The rules, for the app's explanations. */
const rules = () => ({
  protectionDays: env.ADOPTION_PROTECTION_DAYS,
  noticeHours: env.ADOPTION_NOTICE_HOURS,
  explorerSharePercent: env.EXPLORER_SHARE_PERCENT,
});

/**
 * A series' passed readings, and what everyone may know about them: the overall judgement (how many
 * readings passed, and how many on contest).
 */
async function readingsOf(seriesId) {
  const rows = await db.series.readings(seriesId);
  const readings = rows.map((r) => ({
    id: r.id,
    clue: r.clue,
    question: r.question ?? '',
    interpretation: r.interpretation,
    parts: r.judgement?.parts ?? [],
    feedback: r.judgement?.feedback ?? null,
    tileIndex: r.tileIndex,
    generatedAt: r.generatedAt,
  }));
  const judgement = {
    passed: rows.length,
    passedOnContest: rows.filter((r) => (r.contestAttempts ?? 0) > 0).length,
  };
  return { readings, judgement };
}

/**
 * Whether `viewer` may read a series' readings in full: its owner and its maker always; anyone while it
 * is up for sale (the Collectors' auction shows everything); a Collector the owner said yes to.
 */
async function canReadAll(viewer, s) {
  if (!viewer) return false;
  if (s.userId === viewer.id || (s.creatorId ?? s.userId) === viewer.id) return true;
  if (await db.adoption.isListed(s.id)) return true;
  return db.adoption.revealedTo(s.id, viewer.id);
}

/** Hidden from each other when either has blocked the other. */
async function blockedBetween(a, b) {
  if (a === b) return false;
  const { byX, byY } = await db.dms.blocksBetween(a, b);
  return Boolean(byX || byY);
}

/** One open series for a list: its emblems, its maker, and when its protection ended. */
const toAvailable = async (rows) => {
  const shaped = await series.withBadges(rows.map((r) => r.series ?? r));
  return shaped.map((s, i) => {
    const row = rows[i];
    const raw = row.series ?? row;
    return {
      series: s,
      maker: row.ownerId ? { id: row.ownerId, name: shortName(row.ownerName) } : null,
      openSince: protectedUntil(raw),
    };
  });
};

/**
 * Series open to adoption, the most recently completed first: { items, nextBefore, canAdopt, ...rules }.
 * Anyone signed in sees them; only Collectors can adopt.
 */
async function available(user, { before = null, limit = 30 } = {}, now = new Date()) {
  const rows = await db.adoption.available({ protectedBefore: protectedBefore(now), excludeUserId: user.id, before, limit });
  const visible = [];
  for (const row of rows) {
    if (!(await blockedBetween(user.id, row.ownerId))) visible.push(row);
  }
  return {
    items: await toAvailable(visible),
    nextBefore: rows.length === limit ? rows[rows.length - 1].series.completedAt : null,
    canAdopt: isCollector(user),
    ...rules(),
  };
}

/** A member's series open to adoption, for their profile. */
async function openOnProfile(ownerId, now = new Date()) {
  const rows = await db.adoption.availableByOwner(ownerId, protectedBefore(now));
  return series.withBadges(rows);
}

/**
 * One series as adoption sees it: { series, maker, owner, open, protectedUntil, conversionPrice, request,
 * canRequest, canAdopt, adopted, readings, judgement, ...rules }. readings is null unless the viewer may
 * read them all. Any set with an emblem earned can be seen (emblems are public); 404 otherwise, and
 * between members who have blocked each other.
 */
async function detail(viewer, seriesId, now = new Date()) {
  const found = await db.adoption.findSeries(seriesId);
  if (!found) throw ApiError.notFound('SERIES_NOT_FOUND', 'Series not found.');
  const s = found.series;
  const mine = s.userId === viewer.id;
  const adoptedByMe = mine && Boolean(s.adoptedAt) && s.creatorId !== viewer.id;
  const [open, auctioned, owner] = await Promise.all([
    isOpen(s, now),
    db.adoption.isAuctioned(s.id),
    db.users.findById(s.userId),
  ]);
  const request = mine ? null : await db.adoption.findRequest(s.id, viewer.id);
  // Emblems are public: any set with an emblem earned opens here; only open ones can be adopted.
  if (!mine && !request && (!s.revealedTiles?.length || s.artworkKey === series.NO_ARTWORK)) {
    throw ApiError.notFound('SERIES_NOT_FOUND', 'Series not found.');
  }
  if (!mine && (await blockedBetween(viewer.id, s.userId))) throw ApiError.notFound('SERIES_NOT_FOUND', 'Series not found.');

  const makerId = s.creatorId ?? s.userId;
  const maker = makerId === s.userId ? { id: s.userId, name: found.ownerName } : await db.users.findById(makerId);
  const collector = isCollector(viewer);
  const waiting = request?.status === 'pending' && new Date(request.expiresAt) > now;
  const answered = request && (['approved', 'denied'].includes(request.status) || (request.status === 'pending' && !waiting));
  const { readings, judgement } = await readingsOf(s.id);
  const full = await canReadAll(viewer, s);

  return {
    series: (await series.withBadges([s]))[0],
    maker: maker ? { id: maker.id, name: shortName(maker.name) } : null,
    owner: { id: s.userId, name: shortName(found.ownerName) },
    mine,
    adopted: adoptedByMe,
    open,
    protectedUntil: auctioned ? null : protectedUntil(s),
    conversionPrice: series.conversionPrice(s.length),
    // Of that fee, what goes to its owner if it is adopted (an Explorer's Level 1), in pennies.
    ownerShareCents: s.convertedAt ? 0 : ownerShare(s, owner),
    request: request && {
      ...toRequest(request),
      // Silence past the deadline counts as no.
      status: request.status === 'pending' && !waiting ? 'expired' : request.status,
    },
    canRequest: open && !mine && collector && !request,
    canAdopt: open && !mine && collector && Boolean(answered),
    isCollector: collector,
    readings: full ? readings : null,
    judgement,
    ...rules(),
  };
}

/**
 * A Collector gives notice on an open series: they ask its owner to reveal its readings. The owner has
 * ADOPTION_NOTICE_HOURS to answer. Resolves to the series as detail shows it.
 */
async function requestReveal(signedIn, seriesId, now = new Date()) {
  const { user } = await standing.enforce(signedIn, now);
  if (!isCollector(user)) {
    throw ApiError.forbidden('COLLECTORS_ONLY', 'Only Collector members and Creative Investors can adopt a series.');
  }
  const found = await db.adoption.findSeries(seriesId);
  if (!found || (await blockedBetween(user.id, found.series.userId))) {
    throw ApiError.notFound('SERIES_NOT_FOUND', 'Series not found.');
  }
  const s = found.series;
  if (s.userId === user.id) throw ApiError.conflict('OWN_SERIES', 'This is your own series.');
  if (!(await isOpen(s, now))) throw ApiError.conflict('NOT_ADOPTABLE', 'This series is not open to adoption.');
  try {
    await db.adoption.create(
      { seriesId, collectorId: user.id, ownerId: s.userId, expiresAt: new Date(now.getTime() + env.ADOPTION_NOTICE_HOURS * HOUR) },
      now,
    );
  } catch (err) {
    if (err instanceof DuplicateError) throw ApiError.conflict('ALREADY_REQUESTED', 'You have already asked about this series.');
    throw err;
  }
  push.notify(s.userId, {
    category: 'market',
    title: `${shortName(user.name)} would like to adopt your ${levelName(s.length)} series`,
    body: `They ask to see its readings. Answer within ${env.ADOPTION_NOTICE_HOURS} hours; after that they can adopt it for its conversion fee, unless you convert it first.`,
    data: { screen: 'Reminders' },
  });
  return detail(user, seriesId, now);
}

/** Requests on the user's series waiting for an answer: { requests: [{ id, expiresAt, series, collector }] }. */
async function pendingForOwner(owner, now = new Date()) {
  const rows = await db.adoption.pendingForOwner(owner.id, now);
  const shaped = await series.withBadges(rows.map((r) => r.series));
  return {
    requests: rows.map((r, i) => ({
      id: r.id,
      createdAt: r.createdAt,
      expiresAt: r.expiresAt,
      series: shaped[i],
      collector: { id: r.collector.id, name: shortName(r.collector.name), avatarUrl: r.collector.avatarUrl },
      ownerShareCents: ownerShare(r.series, owner),
    })),
    ...rules(),
  };
}

/** The owner reveals the readings to the Collector (approve) or keeps them hidden. Resolves to { status }. */
async function answer(owner, requestId, approve, now = new Date()) {
  const updated = await db.adoption.answer(owner.id, requestId, approve, now);
  if (!updated) throw ApiError.notFound('REQUEST_NOT_FOUND', 'This request is no longer waiting for an answer.');
  push.notify(updated.collectorId, {
    category: 'market',
    title: approve ? `${shortName(owner.name)} revealed their readings to you` : `${shortName(owner.name)} kept their readings private`,
    body: approve
      ? 'Read them, then adopt the series for its conversion fee if you wish.'
      : 'You can still adopt the series for its conversion fee, from its emblems and overall judgement.',
    data: { screen: 'Adoption', params: { seriesId: updated.seriesId } },
  });
  return { status: updated.status };
}

/**
 * A Collector adopts an open series once its owner has answered their notice or the time is up: they pay
 * its conversion fee and it becomes their NFT. Resolves to { series, payment }.
 */
async function adopt(signedIn, seriesId, now = new Date()) {
  const { user } = await standing.enforce(signedIn, now);
  if (!isCollector(user)) {
    throw ApiError.forbidden('COLLECTORS_ONLY', 'Only Collector members and Creative Investors can adopt a series.');
  }
  const found = await db.adoption.findSeries(seriesId);
  if (!found || (await blockedBetween(user.id, found.series.userId))) {
    throw ApiError.notFound('SERIES_NOT_FOUND', 'Series not found.');
  }
  const price = series.conversionPrice(found.series.length);
  if (!price) throw ApiError.conflict('NOT_ADOPTABLE', 'This series is not open to adoption.');
  const ownerShareCents = ownerShare(found.series, await db.users.findById(found.series.userId));
  const result = await db.adoption.adopt(
    user.id,
    seriesId,
    { price: price.amountCents, protectedBefore: protectedBefore(now), ownerShareCents },
    now,
  );
  switch (result.error) {
    case undefined:
      break;
    case 'NO_REQUEST':
      throw ApiError.conflict('NOTICE_REQUIRED', 'Ask to see its readings first: its owner has time to answer before it can be adopted.');
    case 'WAITING':
      throw ApiError.conflict('NOTICE_RUNNING', 'Its owner still has time to answer your request.');
    default:
      throw ApiError.conflict('NOT_ADOPTABLE', 'This series is no longer open to adoption.');
  }
  push.notify(result.ownerId, {
    category: 'market',
    title: `${shortName(user.name)} adopted your ${levelName(found.series.length)} series`,
    body: ownerShareCents
      ? `It is now their NFT. You receive ${ownerShareCents.toLocaleString('en-US')} pennies, ${env.EXPLORER_SHARE_PERCENT}% of its conversion fee, and stay its maker.`
      : 'It is now their NFT. You stay its maker.',
    data: { screen: 'Collect' },
  });
  return {
    series: (await series.withBadges([result.series]))[0],
    payment: series.toPayment(result.payment),
  };
}

/** Tells makers, once, ADOPTION_REMINDER_DAYS before a series' protection ends. Resolves to { sent, failed }. */
async function remindProtectionEnding(now = new Date()) {
  const result = { sent: 0, failed: 0 };
  const candidates = await db.adoption.protectionReminderCandidates({
    protectedBefore: protectedBefore(now),
    endsBefore: new Date(protectedBefore(now).getTime() + env.ADOPTION_REMINDER_DAYS * DAY),
  });
  for (const s of candidates) {
    if (!(await db.adoption.claimProtectionReminder(s.id, now))) continue;
    try {
      const days = Math.max(1, Math.ceil((protectedUntil({ ...s, status: 'completed' }) - now) / DAY));
      await push.notify(s.userId, {
        category: 'market',
        title: `Your ${levelName(s.length)} series opens to adoption in ${days} ${days === 1 ? 'day' : 'days'}`,
        body: 'Convert it, or put it up for auction, to keep it yours. After that, Collectors can see its emblems and adopt it for its conversion fee.',
        data: { screen: 'SeriesDetail', params: { seriesId: s.id } },
      });
      result.sent += 1;
    } catch (err) {
      result.failed += 1;
      logger.error(`Adoption reminder for series ${s.id} failed`, err.message);
    }
  }
  return result;
}

module.exports = {
  available,
  openOnProfile,
  detail,
  requestReveal,
  pendingForOwner,
  answer,
  adopt,
  remindProtectionEnding,
  readingsOf,
  canReadAll,
  protectedUntil,
  isCollector,
};
