const env = require('../../config/env');
const db = require('../../db');
const { DuplicateError } = require('../../db/errors');
const ApiError = require('../../utils/ApiError');
const logger = require('../../utils/logger');
const { sendMail } = require('../../utils/mailer');
const { publicName } = require('../artwork/artwork.service');
const membership = require('../membership/membership.service');
const series = require('../series/series.service');
const standing = require('../membership/standing');
const push = require('../push/push.service');
const dutch = require('../market/dutch');
const { isCreativeInvestor } = require('../membership/creativeInvestor');

/**
 * Offers on a member's NFTs, made from their profile (where the viewer can see the NFTs once the member
 * has let them, or when the NFT is public on the collective artwork). An offer holds the buyer's pennies
 * until the owner accepts it (the NFT changes hands, the owner gets the pennies less Papolona's
 * MARKET_FEE_PERCENT) or declines it, or the buyer withdraws it. An NFT on the marketplace takes no offers:
 * it is bought there; putting it up for sale cancels its offers. A series auctioned unconverted and parked
 * without a buyer takes offers too, of at least the auction's floor: accepting one makes it an NFT. Like any sale, accepting is for active
 * members who can profit (not Explorers).
 */

// 100 to 10,000,000 pennies, as on the marketplace.
const MIN_OFFER = 100;
const MAX_OFFER = 10_000_000;

const person = (id, name) => ({ id, name: publicName(name ?? '') });

async function toPublic(rows) {
  const withBadges = await series.withBadges(rows.map((r) => r.series));
  const byId = Object.fromEntries(withBadges.map((s) => [s.id, s]));
  return rows.map((r) => ({
    id: r.id,
    amount: r.amount,
    message: r.message,
    status: r.status,
    createdAt: r.createdAt,
    answeredAt: r.answeredAt,
    series: byId[r.series.id],
    buyer: person(r.buyerId, r.buyerName),
    owner: person(r.ownerId, r.ownerName),
  }));
}

const notify = async (mail) => {
  try {
    await sendMail(mail);
  } catch (err) {
    logger.error('Offer email failed', err.message);
  }
};

/**
 * An Explorer's Level 1 series is open to an investor's offer (a Collector's or a Creative Investor's) to
 * commercialise it before it is an NFT: completed, made by them, unconverted. The Explorer cannot profit
 * from it until they upgrade to Creator and convert it (see accept).
 */
async function isCommissionable(s, buyer, now = new Date()) {
  if (s.length !== 3 || s.status !== 'completed' || s.convertedAt) return false;
  if (s.creatorId && s.creatorId !== s.userId) return false;
  if (!isInvestor(buyer, now)) return false;
  const owner = await db.users.findById(s.userId);
  return Boolean(owner) && series.isExplorer(owner);
}

/** An unconverted series that went through an auction without a buyer, whose owner can sell it. */
async function isParked(s) {
  if (s.convertedAt || s.status !== 'completed') return false;
  if (!(await db.market.parkedAmong([s.id])).has(s.id)) return false;
  const owner = await db.users.findById(s.userId);
  return Boolean(owner) && !series.isExplorer(owner);
}

const isInvestor = (user, now = new Date()) =>
  isCreativeInvestor(user, now) || (user.status === 'member' && user.membershipType === 'collector');

/**
 * Makes an offer on another member's NFT: { seriesId, amount, message }. Resolves to { offer }. 404 when
 * the NFT can't be seen, 409 OWN_NFT / LISTED_FOR_SALE (with its listingId) / OFFER_PENDING, 402 when short.
 */
async function make(buyer, { seriesId, amount, message = '' }, now = new Date()) {
  if (series.isExplorer(buyer)) throw series.EXPLORERS_CANNOT_BUY();
  const nft = await db.offers.seriesById(seriesId);
  if (!nft) throw ApiError.notFound('NFT_NOT_FOUND', 'NFT not found.');
  if (nft.userId === buyer.id) throw ApiError.conflict('OWN_NFT', 'This NFT is already yours.');
  // Auctioned unconverted without a buyer: offers start at the auction's floor.
  const parked = await isParked(nft);
  if (!nft.convertedAt && !parked && !(await isCommissionable(nft, buyer, now))) {
    throw ApiError.notFound('NFT_NOT_FOUND', 'NFT not found.');
  }
  const blocks = await db.dms.blocksBetween(buyer.id, nft.userId);
  if (blocks.byX || blocks.byY) throw ApiError.notFound('NFT_NOT_FOUND', 'NFT not found.');
  // NFTs are public on their owner's profile: anyone signed in may make an offer.
  const listingId = await db.offers.activeListingId(seriesId);
  if (listingId) {
    throw new ApiError(409, 'LISTED_FOR_SALE', 'This NFT is for sale on the marketplace: buy or bid there.', { listingId });
  }
  if (!Number.isInteger(amount) || amount < MIN_OFFER || amount > MAX_OFFER) {
    throw ApiError.badRequest('INVALID_AMOUNT', 'Offer between 100 and 10,000,000 pennies.');
  }
  if (parked) {
    const { floorCents } = dutch.pricesFor(series.conversionPrice(nft.length).amountCents);
    if (amount < floorCents) {
      throw ApiError.badRequest('BELOW_MINIMUM_OFFER', `Offer at least ${floorCents.toLocaleString('en-US')} pennies for this level.`, {
        minOfferCents: floorCents,
      });
    }
  }
  let offer;
  try {
    offer = await db.offers.create(
      { seriesId, buyerId: buyer.id, ownerId: nft.userId, amount, message: message.trim() },
      now,
    );
  } catch (err) {
    if (err instanceof DuplicateError) {
      throw ApiError.conflict('OFFER_PENDING', 'You already have an offer waiting on this NFT.');
    }
    throw err;
  }
  // An Explorer's Level 1: they may accept once they are a Creator and have converted it.
  const what = nft.convertedAt ? 'NFT' : parked ? 'series' : 'Level 1 series';
  const upgrade = nft.convertedAt ? '' : parked ? ' Accepting turns it into an NFT, at no cost to you.' : ' To accept it, upgrade to Creator and convert the series into an NFT.';
  push.notify(nft.userId, {
    category: 'market',
    title: `${publicName(buyer.name)} offers ${amount.toLocaleString('en-US')} pennies for your ${what}`,
    body: (offer.message || 'Accept or decline the offer.') + upgrade,
    data: { screen: 'Reminders' },
  });
  const owner = await db.users.findById(nft.userId);
  if (owner) {
    await notify({
      to: owner.email,
      subject: `An offer on your ${what}`,
      text: `Hello ${owner.name},\n\n${publicName(buyer.name)} offers ${amount.toLocaleString('en-US')} pennies for your ${what}${
        offer.message ? `:\n\n"${offer.message}"` : '.'
      }${upgrade ? `\n\n${upgrade.trim()}` : ''}\n\nOpen Papolona (Profile > Notifications) to accept or decline it.\n\nPapolona`,
    });
  }
  return { offer: (await toPublic([{ ...offer, series: nft, buyerName: buyer.name, ownerName: owner?.name }]))[0] };
}

/** The user's offers: { received (pending, on their NFTs), sent (their latest) }. */
async function list(user) {
  const [received, sent] = await Promise.all([db.offers.receivedBy(user.id), db.offers.sentBy(user.id)]);
  return { received: await toPublic(received), sent: await toPublic(sent) };
}

/**
 * The owner accepts an offer: the NFT goes to the buyer, the pennies (less Papolona's share) to the owner.
 * Active members who can profit only. Resolves to { offer }.
 */
async function accept(signedIn, id, now = new Date()) {
  const { user } = await standing.enforce(signedIn);
  const offer = await db.offers.findById(id);
  if (!offer || offer.ownerId !== user.id) throw ApiError.notFound('OFFER_NOT_FOUND', 'Offer not found.');
  if (series.isExplorer(user)) {
    throw ApiError.forbidden(
      'EXPLORER_CANNOT_PROFIT',
      'Explorers can receive offers but cannot profit from them. Upgrade to Creator, convert this Level 1 into an NFT, then accept.',
    );
  }
  const nft = await db.offers.seriesById(offer.seriesId);
  if (nft && nft.userId === user.id && !nft.convertedAt && !(await isParked(nft))) {
    throw ApiError.conflict('CONVERT_FIRST', 'Convert this series into an NFT first, then accept the offer.');
  }
  if (!(await membership.activeStatus(user, now)).isActive) {
    throw ApiError.forbidden(
      'ACTIVE_MEMBERSHIP_REQUIRED',
      'Only active members can sell: convert an NFT you made to become active.',
    );
  }
  const result = await db.offers.accept(user.id, id, { feePercent: env.MARKET_FEE_PERCENT }, now);
  if (!result) throw ApiError.conflict('OFFER_CLOSED', 'This offer is no longer waiting.');
  if (result.error === 'LISTED') {
    throw ApiError.conflict('LISTED_FOR_SALE', 'This NFT is for sale on the marketplace: take it off sale first.');
  }
  if (result.error === 'NOT_CONVERTED') {
    throw ApiError.conflict('CONVERT_FIRST', 'Convert this series into an NFT first, then accept the offer.');
  }
  if (result.error === 'NOT_OWNED') throw ApiError.conflict('NOT_YOURS', 'This NFT is no longer yours.');
  push.notify(offer.buyerId, {
    category: 'market',
    title: 'Your offer was accepted',
    body: `${publicName(user.name)} sold you the NFT for ${offer.amount.toLocaleString('en-US')} pennies.`,
    data: { screen: 'SeriesDetail', params: { seriesId: offer.seriesId } },
  });
  const buyer = await db.users.findById(offer.buyerId);
  if (buyer) {
    await notify({
      to: buyer.email,
      subject: 'Your offer was accepted',
      text: `Hello ${buyer.name},\n\n${publicName(user.name)} accepted your offer of ${offer.amount.toLocaleString(
        'en-US',
      )} pennies. The NFT is now yours and waits in your Gallery, under Bought.\n\nPapolona`,
    });
  }
  return list(user);
}

/** The owner declines: the buyer's pennies go back. Resolves to the user's offers. */
async function decline(user, id, now = new Date()) {
  const offer = await db.offers.decline(user.id, id, now);
  if (!offer) throw ApiError.notFound('OFFER_NOT_FOUND', 'Offer not found.');
  push.notify(offer.buyerId, {
    category: 'market',
    title: 'Your offer was declined',
    body: `${publicName(user.name)} kept their NFT. Your ${offer.amount.toLocaleString('en-US')} pennies are back.`,
    data: { screen: 'Reminders' },
  });
  return list(user);
}

/** The buyer withdraws their offer: their pennies come back. Resolves to the user's offers. */
async function withdraw(user, id, now = new Date()) {
  const offer = await db.offers.withdraw(user.id, id, now);
  if (!offer) throw ApiError.notFound('OFFER_NOT_FOUND', 'Offer not found.');
  return list(user);
}

module.exports = { make, list, accept, decline, withdraw, isCommissionable };
