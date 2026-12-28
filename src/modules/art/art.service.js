const env = require('../../config/env');
const db = require('../../db');
const ApiError = require('../../utils/ApiError');
const storage = require('../../utils/storage');
const { isCreativeInvestor } = require('../membership/creativeInvestor');
const { publicName } = require('../artwork/artwork.service');
const push = require('../push/push.service');

/**
 * Creator galleries: a full Creator uploads their own artwork and offers it for sale, priced in pennies:
 * one copy only (COPIES). Members who can buy do so from the Creator's profile; the Creator gets the
 * pennies less Papolona's MARKET_FEE_PERCENT, and the artwork is then sold. A Creator can withdraw an
 * artwork that has not sold. Artworks offered as editions of several copies before this count as sold once
 * one has sold; copies sold then stay with their buyers.
 */

const COPIES = 1;

const MIN_PRICE = 100;
const MAX_PRICE = 10_000_000;

// Full Creators, and Creative Investors, offer their own art.
const isFullCreator = (user) =>
  (user.status === 'member' && user.membershipType === 'creator' && Boolean(user.creatorConfirmedAt)) ||
  isCreativeInvestor(user);

const requireFullCreator = async (signedIn) => {
  const user = (await db.users.findById(signedIn.id)) ?? signedIn;
  if (!isFullCreator(user)) {
    throw ApiError.forbidden(
      'FULL_CREATORS_ONLY',
      'Only full Creators can offer their own art: convert your first Level 1 series to become one.',
    );
  }
  return user;
};

/** Artworks as the app sees them, whether they have sold and whether the viewer owns them. */
async function toPublic(artworks, viewer) {
  const ids = artworks.map((a) => a.id);
  const creatorIds = [...new Set(artworks.map((a) => a.creatorId))];
  const [sold, owned, creators] = await Promise.all([
    db.art.soldCounts(ids),
    db.art.ownedNumbers(viewer.id, ids),
    Promise.all(creatorIds.map((id) => db.users.findById(id))),
  ]);
  const names = Object.fromEntries(creators.filter(Boolean).map((u) => [u.id, u.name]));
  return artworks.map((a) => {
    const editionsSold = sold[a.id] ?? 0;
    return {
      id: a.id,
      title: a.title,
      description: a.description,
      imageUrl: storage.artUrl(a.imagePublicId),
      imageWidth: a.imageWidth,
      imageHeight: a.imageHeight,
      editionSize: COPIES,
      editionsSold,
      editionsLeft: Math.max(0, COPIES - editionsSold),
      priceCents: a.priceCents,
      currency: 'PNY',
      status: a.status,
      createdAt: a.createdAt,
      creator: { id: a.creatorId, name: publicName(names[a.creatorId] ?? '') },
      mine: a.creatorId === viewer.id,
      myEditions: owned[a.id] ?? [],
    };
  });
}

/** Uploads an image for a new artwork (full Creators). Resolves to { image: { publicId, url, width, height } }. */
async function uploadImage(signedIn, file) {
  const user = await requireFullCreator(signedIn);
  return { image: await storage.saveArtwork(file.buffer, user.id) };
}

/**
 * Offers an uploaded image for sale, one copy: { title, description, priceCents, image: { publicId, width,
 * height } } (an editionSize from older apps must be 1). Resolves to { artwork }.
 */
async function create(signedIn, { title, description = '', editionSize = COPIES, priceCents, image }) {
  const user = await requireFullCreator(signedIn);
  // Only the Creator's own uploads: the folder is theirs.
  if (!image?.publicId?.startsWith(`${storage.artFolder(user.id)}/`)) {
    throw ApiError.badRequest('INVALID_IMAGE', 'Upload the artwork’s image first.');
  }
  if (editionSize !== COPIES) {
    throw ApiError.badRequest('INVALID_EDITION', 'An artwork is sold as one copy only.');
  }
  if (!Number.isInteger(priceCents) || priceCents < MIN_PRICE || priceCents > MAX_PRICE) {
    throw ApiError.badRequest('INVALID_PRICE', 'Choose a price between 100 and 10,000,000 pennies.');
  }
  const artwork = await db.art.create({
    creatorId: user.id,
    title: title.trim(),
    description: description.trim(),
    imagePublicId: image.publicId,
    imageWidth: image.width ?? null,
    imageHeight: image.height ?? null,
    editionSize,
    priceCents,
  });
  return { artwork: (await toPublic([artwork], user))[0] };
}

/** The user's art: { artworks (theirs as a Creator, withdrawn too), editions (the art they bought) }. */
async function mine(user) {
  const [artworks, editions] = await Promise.all([db.art.byCreator(user.id, { all: true }), db.art.editionsOf(user.id)]);
  const editionArt = await toPublic(
    editions.map((e) => e.artwork),
    user,
  );
  return {
    artworks: await toPublic(artworks, user),
    editions: editions.map((e, i) => ({ id: e.id, number: e.number, priceCents: e.priceCents, createdAt: e.createdAt, artwork: editionArt[i] })),
  };
}

/** A member's published artworks, for their profile. */
async function byCreator(viewer, creatorId) {
  return toPublic(await db.art.byCreator(creatorId), viewer);
}

/** One artwork (a withdrawn one only for its Creator and its buyers). Resolves to { artwork }. */
async function get(viewer, id) {
  const artwork = await db.art.findById(id);
  if (!artwork) throw ApiError.notFound('ARTWORK_NOT_FOUND', 'Artwork not found.');
  const [shown] = await toPublic([artwork], viewer);
  if (artwork.status !== 'published' && !shown.mine && shown.myEditions.length === 0) {
    throw ApiError.notFound('ARTWORK_NOT_FOUND', 'Artwork not found.');
  }
  return { artwork: shown };
}

/** Buys an artwork in pennies. Resolves to { artwork, edition }. */
async function buy(viewer, id, now = new Date()) {
  if (viewer.status === 'member' && require('../series/series.service').isExplorer(viewer)) {
    throw require('../series/series.service').EXPLORERS_CANNOT_BUY();
  }
  const result = await db.art.buyEdition(viewer.id, id, { feePercent: env.MARKET_FEE_PERCENT, copies: COPIES }, now);
  if (!result) throw ApiError.notFound('ARTWORK_NOT_FOUND', 'Artwork not found.');
  if (result.error === 'OWN') throw ApiError.conflict('OWN_ARTWORK', 'This is your own artwork.');
  if (result.error === 'WITHDRAWN') throw ApiError.conflict('ARTWORK_WITHDRAWN', 'This artwork is no longer offered.');
  if (result.error === 'SOLD_OUT') throw ApiError.conflict('SOLD_OUT', 'This artwork has already sold.');
  const artwork = await db.art.findById(id);
  push.notify(artwork.creatorId, {
    category: 'market',
    title: `“${artwork.title}” sold`,
    body: `${publicName(viewer.name)} bought it. Your share is in your pennies.`,
    data: { screen: 'Artwork', params: { id } },
  });
  return { ...(await get(viewer, id)), edition: { id: result.edition.id, number: result.edition.number } };
}

/** The Creator withdraws an artwork. Resolves to { artwork }. */
async function withdraw(user, id, now = new Date()) {
  const artwork = await db.art.withdraw(user.id, id, now);
  if (!artwork) throw ApiError.notFound('ARTWORK_NOT_FOUND', 'Artwork not found.');
  return { artwork: (await toPublic([artwork], user))[0] };
}

module.exports = { uploadImage, create, mine, byCreator, get, buy, withdraw, isFullCreator };
