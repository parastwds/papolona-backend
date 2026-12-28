const env = require('../src/config/env');
const db = require('../src/db');
const { qrng } = require('../src/modules/clue/clue.service');
const judgeAi = require('../src/modules/clue/judge.ai');
const { setupDB, resetData, teardownDB, api, registerUser, bearer, givePennies } = require('./helpers');

beforeAll(() => setupDB('market'));
beforeEach(resetData);
afterAll(teardownDB);

const SAMPLE = ['48656c6c6f2021', '576f726c64'];
const realFetch = qrng.fetchHexStrings;
const realChat = judgeAi.llm.chat;
const saved = {
  qrng: env.QRNG_API_KEY,
  ai: env.ANTHROPIC_API_KEY,
  demo: env.DEMO_PAYMENTS,
};
const reply = JSON.stringify({
  verdict: 'pass',
  parts: [{ part: 'HELL', meaning: 'A hard place.' }],
  feedback: 'Feedback.',
  eeriness: 5,
  satisfaction: 5,
});

beforeEach(() => {
  env.QRNG_API_KEY = 'test-key';
  env.ANTHROPIC_API_KEY = 'test-key';
  env.DEMO_PAYMENTS = true;
  qrng.fetchHexStrings = async () => SAMPLE;
  judgeAi.llm.chat = async () => reply;
});
afterEach(() => {
  qrng.fetchHexStrings = realFetch;
  judgeAi.llm.chat = realChat;
  env.QRNG_API_KEY = saved.qrng;
  env.ANTHROPIC_API_KEY = saved.ai;
  env.DEMO_PAYMENTS = saved.demo;
});

const ADDRESS = {
  recipientName: 'Asha Verma',
  addressLine1: '1 Banyan Road',
  city: 'Pune',
  postcode: '411001',
  country: 'India',
};

async function member(name = 'Asha Verma') {
  const { tokens, user } = await registerUser({ name });
  await db.users.promoteToMember(user.id);
  // Enough pennies for the conversions, the package and the NFTs these tests buy.
  await givePennies(user.id);
  return { token: tokens.accessToken, userId: user.id };
}

async function reading(token) {
  const draw = (await api().post('/api/v1/clue-string').set(bearer(token)).send({ question: 'Today?' })).body.data;
  return (
    await api()
      .post(`/api/v1/clue-string/${draw.id}/interpretation`)
      .set(bearer(token))
      .send({ text: 'HELL-OW: a hard place, then pain. The way through is hard.', source: 'text' })
  ).body.data;
}

async function complete(token, length) {
  expect((await api().post('/api/v1/series').set(bearer(token)).send({ length })).status).toBe(201);
  let judged;
  for (let i = 0; i < length; i += 1) judged = await reading(token);
  return judged.series;
}

const convert = (token, id, body = {}) => api().post(`/api/v1/series/${id}/convert`).set(bearer(token)).send(body);
const orderStone = (token, body = ADDRESS) => api().post('/api/v1/membership/stone').set(bearer(token)).send(body);
const membership = async (token) => (await api().get('/api/v1/membership').set(bearer(token))).body.data;
const list = (token, seriesId, priceCents) =>
  api().post('/api/v1/market/listings').set(bearer(token)).send({ seriesId, priceCents });
const buy = (token, id) => api().post(`/api/v1/market/listings/${id}/buy`).set(bearer(token));

/** A Collector holding `pennies` (a new user's 1,000 included): who buys in the Collectors' auction. */
async function collectorBuyer(name, pennies = 1000) {
  const { tokens, user } = await registerUser({ name });
  await db.users.promoteToMember(user.id, new Date(), 'collector');
  if (pennies > 1000) await givePennies(user.id, pennies - 1000);
  return { token: tokens.accessToken, userId: user.id };
}

/** A member who has ordered the stone and converted a triple: active, with an NFT to sell. */
async function activeSeller(name = 'Asha Verma') {
  const m = await member(name);
  const triple = await complete(m.token, 3);
  expect((await orderStone(m.token)).status).toBe(201);
  expect((await convert(m.token, triple.id)).status).toBe(201);
  return { ...m, nft: triple };
}

describe('conversion and active membership', () => {
  test('series are named Single, Twin, then Level 1 to 4, with conversion prices', async () => {
    const { token } = await member();
    const { options } = (await api().get('/api/v1/series/options').set(bearer(token))).body.data;
    expect(options.map((o) => o.label)).toEqual(['Single', 'Twin', 'Level 1', 'Level 2', 'Level 3', 'Level 4']);
    const triple = await complete(token, 3);
    expect(triple).toMatchObject({ label: 'Level 1', convertedAt: null, acquired: false, listing: null });
    expect(triple.conversionPrice).toEqual({ amountCents: 9000, currency: 'PNY' });
  });

  test('converting charges the conversion price once and makes the emblem an NFT', async () => {
    const { token, userId } = await member();
    const six = await complete(token, 6);
    const [a, b] = await Promise.all([convert(token, six.id, { poc: true }), convert(token, six.id)]);
    expect([a.status, b.status].sort()).toEqual([201, 409]);
    const ok = a.status === 201 ? a : b;
    // Paid in pennies.
    expect(ok.body.data.payment).toMatchObject({ purpose: 'conversion', amountCents: 18000, provider: 'pennies', currency: 'PNY' });
    expect((await db.users.findById(userId)).walletCents).toBe(1000 + 1_000_000 - 6 * env.PENNY_READING_PRICE - 18000);
    expect(ok.body.data.series.convertedAt).toEqual(expect.any(String));
    expect((await db.payments.list(userId)).filter((p) => p.purpose === 'conversion')).toHaveLength(1);
  });

  test('singles and twins cannot be converted', async () => {
    const { token } = await member();
    const twin = await complete(token, 2);
    const res = await convert(token, twin.id);
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('NOT_MINT_ELIGIBLE');
  });

  test('active needs a conversion within the window, not the package', async () => {
    const { token, userId } = await member();
    expect((await membership(token)).active).toMatchObject({ isActive: false, stoneOrdered: false, activeUntil: null });

    const triple = await complete(token, 3);
    await convert(token, triple.id);
    let status = await membership(token);
    // Converted: active, with no package.
    expect(status.active).toMatchObject({ isActive: true, stoneOrdered: false, windowDays: env.ACTIVE_WINDOW_DAYS });
    expect(status.active.activeUntil).toEqual(expect.any(String));

    const ordered = await orderStone(token);
    expect(ordered.status).toBe(201);
    expect(ordered.body.data.payment).toMatchObject({
      purpose: 'stone',
      amountCents: env.PACKAGE_STONE_TRIPTYCH_CENTS + env.STONE_POSTAGE_CENTS,
    });
    // No package named (an app build from before packages): the first one.
    expect(ordered.body.data.order).toMatchObject({ city: 'Pune', addressLine2: '', package: 'stone_triptych' });
    expect(ordered.body.data.membership.active.isActive).toBe(true);
    expect((await orderStone(token)).body.error.code).toBe('STONE_ALREADY_ORDERED');

    // The window closes ACTIVE_WINDOW_DAYS after the last conversion.
    const membershipService = require('../src/modules/membership/membership.service');
    const user = await db.users.findById(userId);
    const later = new Date(Date.now() + (env.ACTIVE_WINDOW_DAYS + 1) * 24 * 60 * 60 * 1000);
    expect((await membershipService.activeStatus(user, later)).isActive).toBe(false);
  });

  test('the Sensitisation Package is the one package on sale, in real money', async () => {
    const { token, userId } = await member();
    const { packages } = await membership(token);
    expect(packages).toHaveLength(1);
    expect(packages[0]).toMatchObject({
      id: 'stone_triptych',
      title: 'Sensitisation Package',
      subtitle: 'Initiation into the Papolona Method',
      totalCents: env.PACKAGE_STONE_TRIPTYCH_CENTS + env.STONE_POSTAGE_CENTS,
      currency: env.PACKAGE_CURRENCY,
    });
    expect(packages[0].includes).toHaveLength(4);
    // The old retreat package is no longer sold: the retreat is by application.
    expect((await orderStone(token, { ...ADDRESS, package: 'retreat' })).status).toBe(400);
    const walletBefore = (await db.users.findById(userId)).walletCents;
    const ordered = await orderStone(token);
    expect(ordered.body.data.payment).toMatchObject({ currency: env.PACKAGE_CURRENCY, provider: 'demo' });
    // Paid in real money: the wallet is untouched.
    expect((await db.users.findById(userId)).walletCents).toBe(walletBefore);
  });

  test('members apply for the retreat once, without paying', async () => {
    const { token, userId } = await member();
    const before = (await membership(token)).retreat;
    expect(before).toMatchObject({
      days: env.RETREAT_DAYS,
      priceFromCents: env.RETREAT_PRICE_FROM_CENTS,
      priceToCents: env.RETREAT_PRICE_TO_CENTS,
      application: null,
    });
    const apply = (body) => api().post('/api/v1/membership/retreat').set(bearer(token)).send(body);
    expect((await apply({ motivation: 'Too short' })).status).toBe(400);
    const motivation = 'I would like a few quiet days to deepen my daily readings.';
    const applied = await apply({ motivation });
    expect(applied.status).toBe(201);
    expect(applied.body.data.application).toMatchObject({ motivation, status: 'pending' });
    expect(applied.body.data.membership.retreat.application.status).toBe('pending');
    // The team is emailed: the SMTP account unless RETREAT_APPLICATIONS_EMAIL is set.
    const { outbox } = require('../src/utils/mailer');
    const mail = outbox.find((m) => /^Retreat application/.test(m.subject));
    expect(mail.text).toContain(motivation);
    expect(mail.text).toContain('Asha Verma');
    expect((await apply({ motivation })).body.error.code).toBe('ALREADY_APPLIED');
    expect(await db.payments.list(userId)).toHaveLength(0);

    const { tokens } = await registerUser({ email: 'apprentice@example.test' });
    const res = await api().post('/api/v1/membership/retreat').set(bearer(tokens.accessToken)).send({ motivation });
    expect(res.body.error.code).toBe('MEMBERSHIP_REQUIRED');
  });

  test('apprentices cannot order the stone', async () => {
    const { tokens } = await registerUser();
    const res = await orderStone(tokens.accessToken);
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('MEMBERSHIP_REQUIRED');
  });
});

describe('billing info', () => {
  const BILLING = {
    fullName: 'Asha Verma',
    email: 'billing@example.test',
    addressLine1: '12 MG Road',
    city: 'Pune',
    postcode: '411001',
    country: 'India',
  };
  const getBilling = async (token) => (await api().get('/api/v1/users/me/billing').set(bearer(token))).body.data;
  const putBilling = (token, body) => api().put('/api/v1/users/me/billing').set(bearer(token)).send(body);

  test('is saved once in Settings, suggested from the account until then', async () => {
    const { token } = await member();
    const before = await getBilling(token);
    expect(before.billing).toBeNull();
    expect(before.suggested.fullName).toBe('Asha Verma');

    expect((await putBilling(token, { ...BILLING, email: 'not-an-email' })).status).toBe(400);
    const saved = await putBilling(token, BILLING);
    expect(saved.status).toBe(200);
    expect(saved.body.data.billing).toMatchObject({ ...BILLING, phone: '', addressLine2: '' });
    const updated = await putBilling(token, { ...BILLING, city: 'Mumbai' });
    expect(updated.body.data.billing.city).toBe('Mumbai');
    expect((await getBilling(token)).billing.city).toBe('Mumbai');
  });

  test('a penny pack (the one real-money payment) keeps the billing info it was paid with', async () => {
    const { token, userId } = await member();
    await putBilling(token, BILLING);
    expect((await api().post('/api/v1/pennies/packs').set(bearer(token)).send({ packId: 'pack_1000' })).status).toBe(201);
    const [paid] = await db.payments.list(userId);
    expect(paid).toMatchObject({ purpose: 'penny_pack', currency: env.PENNY_PACK_CURRENCY, provider: 'demo' });
    expect(paid.billing).toMatchObject({ fullName: 'Asha Verma', city: 'Pune' });
  });
});

describe('marketplace', () => {
  test('only active members sell, NFTs or their own Level 1 to 4 series', async () => {
    const { token } = await member();
    const triple = await complete(token, 3);
    expect((await list(token, triple.id, 36000)).body.error.code).toBe('ACTIVE_MEMBERSHIP_REQUIRED');
    // Converting makes them active: no package needed.
    await convert(token, triple.id);
    expect((await list(token, triple.id, 50)).body.error.code).toBe('INVALID_PRICE');
    // The auction starts where the seller chooses, never below the floor it drops to: twice the conversion
    // price (9,000 for a Level 1); four times is suggested.
    const cheap = await list(token, triple.id, 17999);
    expect(cheap.status).toBe(400);
    expect(cheap.body.error.code).toBe('BELOW_SUGGESTED_PRICE');
    expect(cheap.body.error.details).toMatchObject({ floorPriceCents: 18000, suggestedStartPriceCents: 36000 });
    const listed = await list(token, triple.id, 36000);
    expect(listed.status).toBe(201);
    expect(listed.body.data.listing).toMatchObject({
      priceCents: 36000,
      status: 'active',
      mine: true,
      feeCents: 18000,
      sellerProceedsCents: 18000,
      seller: { name: 'Asha V.' },
    });
    expect((await list(token, triple.id, 40000)).body.error.code).toBe('ALREADY_LISTED');
    // The series carries its listing, and selling it put it on the collective artwork.
    const [own] = (await api().get('/api/v1/series').set(bearer(token))).body.data.series;
    expect(own.listing).toMatchObject({ priceCents: 36000, startPriceCents: 36000, floorPriceCents: 18000 });
    expect(own.publishedAt).toEqual(expect.any(String));
    const wall = (await api().get('/api/v1/artwork/wall').set(bearer(token))).body.data;
    expect(wall.tiles.map((t) => t.id)).toEqual([triple.id]);
  });

  test('a series for sale stays public; once withdrawn it can be made private', async () => {
    const { token, nft } = await activeSeller();
    const listing = (await list(token, nft.id, 36000)).body.data.listing;
    const unpublish = () => api().delete(`/api/v1/series/${nft.id}/publish`).set(bearer(token));

    const refused = await unpublish();
    expect(refused.status).toBe(409);
    expect(refused.body.error.code).toBe('LISTED_FOR_SALE');
    expect((await api().get('/api/v1/artwork/wall').set(bearer(token))).body.data.tiles).toHaveLength(1);

    await api().delete(`/api/v1/market/listings/${listing.id}`).set(bearer(token));
    // Withdrawing the sale leaves it public until the owner says otherwise.
    expect((await api().get('/api/v1/artwork/wall').set(bearer(token))).body.data.tiles).toHaveLength(1);
    expect((await unpublish()).body.data.series).toMatchObject({ publishedAt: null, listing: null });
    expect((await api().get('/api/v1/artwork/wall').set(bearer(token))).body.data.tiles).toEqual([]);
  });

  test('a Collector buys in the auction: the NFT moves to the buyer and the seller gets half', async () => {
    const seller = await activeSeller('Ada Lovelace');
    const listing = (await list(seller.token, seller.nft.id, 36000)).body.data.listing;

    // An apprentice neither sees nor buys it.
    const apprentice = await registerUser({ name: 'Ed Apprentice' });
    const appToken = apprentice.tokens.accessToken;
    expect((await api().get('/api/v1/market/listings').set(bearer(appToken))).body.data.listings).toEqual([]);
    expect((await api().get(`/api/v1/market/listings/${listing.id}`).set(bearer(appToken))).status).toBe(404);
    expect((await buy(appToken, listing.id)).body.error.code).toBe('COLLECTORS_ONLY');

    // A Collector sees the listing, without the seller's split, and buys it.
    const grace = await collectorBuyer('Grace Hopper');
    const token = grace.token;
    const market = (await api().get('/api/v1/market/listings').set(bearer(token))).body.data;
    expect(market.listings).toHaveLength(1);
    expect(market.listings[0].mine).toBe(false);
    expect(market.listings[0].sellerProceedsCents).toBeUndefined();
    expect(market.feePercent).toBe(50);

    expect((await buy(seller.token, listing.id)).body.error.code).toBe('OWN_LISTING');
    // Paid in pennies: the 1,000 a new user has are not enough, and nothing changes hands.
    const short = await buy(token, listing.id);
    expect(short.status).toBe(402);
    expect(short.body.error.code).toBe('NOT_ENOUGH_PENNIES');
    expect((await db.market.findOffer(listing.id)).status).toBe('active');
    await givePennies(grace.userId, 36000);
    const sellerBefore = (await db.users.findById(seller.userId)).walletCents;
    const bought = await buy(token, listing.id);
    expect(bought.status).toBe(201);
    // The buyer paid the price of that moment, 36,000 pennies; the seller's half went into their wallet.
    expect((await db.users.findById(grace.userId)).walletCents).toBe(1000);
    expect((await db.users.findById(seller.userId)).walletCents).toBe(sellerBefore + 18000);
    expect(bought.body.data.payment).toMatchObject({ purpose: 'nft_purchase', amountCents: 36000 });
    expect(bought.body.data.series).toMatchObject({ id: seller.nft.id, acquired: true, listing: null });
    // Its last sale travels with it, with who sold and who bought.
    const [owned] = (await api().get('/api/v1/series').set(bearer(token))).body.data.series;
    expect(owned.lastSale).toEqual({
      priceCents: 36000,
      currency: expect.any(String),
      soldAt: expect.any(String),
      buyer: 'Grace H.',
      seller: 'Ada L.',
    });
    expect(bought.body.data.listing.status).toBe('sold');

    const sale = await db.market.findOffer(listing.id);
    expect(sale).toMatchObject({ buyerId: grace.userId, priceCents: 36000, feeCents: 18000, sellerProceedsCents: 18000 });

    // Now the buyer's, and gone from the seller and the marketplace.
    const buyerSeries = (await api().get('/api/v1/series').set(bearer(token))).body.data.series;
    expect(buyerSeries.map((s) => s.id)).toEqual([seller.nft.id]);
    const sellerSeries = (await api().get('/api/v1/series').set(bearer(seller.token))).body.data.series;
    expect(sellerSeries.map((s) => s.id)).not.toContain(seller.nft.id);

    // It is in the buyer's purchases, with the NFT and who sold it.
    const purchases = (await api().get('/api/v1/users/me/purchases').set(bearer(token))).body.data.purchases;
    expect(purchases).toHaveLength(1);
    expect(purchases[0]).toMatchObject({
      purpose: 'nft_purchase',
      amountCents: 36000,
      seller: 'Ada L.',
      series: { id: seller.nft.id, length: 3 },
    });
    expect(purchases[0].billing).toBeUndefined();
    // The seller's own purchases: the package and the conversion.
    const sellerPurchases = (await api().get('/api/v1/users/me/purchases').set(bearer(seller.token))).body.data
      .purchases;
    expect(sellerPurchases.map((p) => p.purpose).sort()).toEqual(['conversion', 'stone']);
    expect(sellerPurchases.find((p) => p.purpose === 'stone').packageId).toBe('stone_triptych');
    expect((await api().get('/api/v1/market/listings').set(bearer(token))).body.data.listings).toEqual([]);
    const mine = (await api().get('/api/v1/market/mine').set(bearer(seller.token))).body.data.listings;
    expect(mine[0]).toMatchObject({ status: 'sold', sellerProceedsCents: 18000, buyer: { name: 'Grace H.' } });
    // Still on the collective artwork, now under the buyer's name.
    const tile = (await api().get(`/api/v1/artwork/wall/${seller.nft.id}`).set(bearer(token))).body.data.tile;
    expect(tile.owner.id).toBe(grace.userId);
    // Still credited to the member who completed it, and still in their public gallery.
    expect(tile.creator).toEqual({ id: seller.userId, name: 'Ada L.' });
    const made = (await api().get(`/api/v1/artwork/members/${seller.userId}`).set(bearer(token))).body.data;
    expect(made.tiles.map((t) => t.id)).toEqual([seller.nft.id]);
  });

  test('two buyers at once: one gets it, the other pays nothing', async () => {
    const seller = await activeSeller();
    const listing = (await list(seller.token, seller.nft.id, 18000)).body.data.listing;
    const a = await collectorBuyer('Buyer One', 100000);
    const b = await collectorBuyer('Buyer Two', 100000);
    const [x, y] = await Promise.all([buy(a.token, listing.id), buy(b.token, listing.id)]);
    expect([x.status, y.status].sort()).toEqual([201, 409]);
    const purchases = [
      ...(await db.payments.list(a.userId)),
      ...(await db.payments.list(b.userId)),
    ].filter((p) => p.purpose === 'nft_purchase');
    expect(purchases).toHaveLength(1);
  });

  test('a withdrawn listing cannot be bought', async () => {
    const seller = await activeSeller();
    const listing = (await list(seller.token, seller.nft.id, 18000)).body.data.listing;
    const other = await member('Someone Else');
    expect((await api().delete(`/api/v1/market/listings/${listing.id}`).set(bearer(other.token))).status).toBe(404);
    const withdrawn = await api().delete(`/api/v1/market/listings/${listing.id}`).set(bearer(seller.token));
    expect(withdrawn.body.data.listing.status).toBe('cancelled');
    expect((await buy(other.token, listing.id)).body.error.code).toBe('LISTING_CLOSED');
  });

  test('buying is paid in pennies, whether or not real payments are set up', async () => {
    const seller = await activeSeller();
    const listing = (await list(seller.token, seller.nft.id, 18000)).body.data.listing;
    env.DEMO_PAYMENTS = false;
    const buyer = await collectorBuyer('Buyer', 100000);
    expect((await buy(buyer.token, listing.id)).status).toBe(201);
  });
});

describe('reference numbers', () => {
  test('each series gets a reference: membership code, level and a running number', async () => {
    const m = await member('Ada Lovelace');
    const first = await complete(m.token, 3);
    // A member without a membership type is coded ME.
    expect(first.reference).toMatch(/^ME1-\d{5}$/);
    await db.users.update(m.userId, { membershipType: 'creator', creatorConfirmedAt: new Date() });
    const second = await complete(m.token, 6);
    expect(second.reference).toMatch(/^CR2-\d{5}$/);
    const n = (ref) => Number(ref.split('-')[1]);
    expect(n(second.reference)).toBeGreaterThan(n(first.reference));
    // The code is the membership it was made under, even after a change.
    await db.users.update(m.userId, { membershipType: 'explorer' });
    const list = (await api().get('/api/v1/series').set(bearer(m.token))).body.data.series;
    expect(list.map((s) => s.reference).sort()).toEqual([first.reference, second.reference].sort());
  });
});

describe('Collectors’ Dutch auction', () => {
  const bid = (token, id, amountCents) =>
    api().post(`/api/v1/market/listings/${id}/bids`).set(bearer(token)).send({ amountCents });
  const getListing = async (token, id) =>
    (await api().get(`/api/v1/market/listings/${id}`).set(bearer(token))).body.data.listing;

  async function collector(name) {
    const { tokens, user } = await registerUser({ name });
    await db.users.promoteToMember(user.id, new Date(), 'collector');
    await givePennies(user.id, 100000);
    return { token: tokens.accessToken, userId: user.id };
  }

  test('a new listing is a Dutch auction for Collectors for 7 days: its price drops every 60 minutes to the floor', async () => {
    const seller = await activeSeller('Ada Lovelace');
    const listing = (await list(seller.token, seller.nft.id, 36000)).body.data.listing;
    const days = (new Date(listing.auction.collectorsUntil) - Date.now()) / (24 * 60 * 60 * 1000);
    expect(days).toBeGreaterThan(6.9);
    expect(days).toBeLessThanOrEqual(7);
    expect(listing.auction).toMatchObject({
      kind: 'dutch',
      phase: 'collectors',
      startPriceCents: 36000,
      floorPriceCents: 18000,
      currentPriceCents: 36000,
      canBid: false,
      canBuy: false,
    });
    // 7 days of 60-minute steps (168) from 36,000 to 18,000.
    const steps = 7 * 24;
    expect(listing.auction.nextPriceCents).toBe(Math.round(36000 - 18000 / steps));

    const c = await collector('Cora Collector');
    const market = (await api().get('/api/v1/market/listings').set(bearer(c.token))).body.data;
    expect(market.listings.map((l) => l.id)).toEqual([listing.id]);
    expect(market.listings[0].auction).toMatchObject({ phase: 'collectors', canBuy: true, canBid: false });
    expect(market.auctionDays).toBe(7);

    // 150 minutes on: two drops taken, the third due at 180 minutes.
    await db.testing.backdateListing(listing.id, 150);
    const later = await getListing(c.token, listing.id);
    expect(later.priceCents).toBe(Math.round(36000 - (18000 * 2) / steps));
    expect(later.auction.nextPriceCents).toBe(Math.round(36000 - (18000 * 3) / steps));
    expect(new Date(later.auction.nextDropAt) - new Date(later.createdAt)).toBe(180 * 60 * 1000);

    // A non-Collector sees nothing yet and cannot buy; nobody bids in a Dutch auction.
    const explorer = await member('Ed Explorer');
    expect((await api().get('/api/v1/market/listings').set(bearer(explorer.token))).body.data.listings).toEqual([]);
    expect((await buy(explorer.token, listing.id)).body.error.code).toBe('COLLECTORS_ONLY');
    expect((await bid(c.token, listing.id, 36000)).body.error.code).toBe('DUTCH_AUCTION');

    // Halfway, the price is halfway down.
    await db.testing.backdateListing(listing.id, 3.5 * 24 * 60 - 150);
    expect((await getListing(c.token, listing.id)).priceCents).toBe(27000);
  });

  test('the first Collector to buy pays the price of that moment, and the auction ends', async () => {
    const seller = await activeSeller('Ada Lovelace');
    const listing = (await list(seller.token, seller.nft.id, 36000)).body.data.listing;
    await db.testing.backdateListing(listing.id, 150);
    const price = Math.round(36000 - (18000 * 2) / (7 * 24));
    const a = await collector('Cora Collector');
    const b = await collector('Bea Buyer');
    const sellerBefore = (await db.users.findById(seller.userId)).walletCents;

    const [x, y] = await Promise.all([buy(a.token, listing.id), buy(b.token, listing.id)]);
    expect([x.status, y.status].sort()).toEqual([201, 409]);
    const winner = x.status === 201 ? a : b;
    const won = x.status === 201 ? x : y;
    expect(won.body.data.payment).toMatchObject({ purpose: 'nft_purchase', amountCents: price });
    expect((await db.users.findById(winner.userId)).walletCents).toBe(101000 - price);
    const sold = await getListing(seller.token, listing.id);
    expect(sold).toMatchObject({
      status: 'sold',
      priceCents: price,
      feeCents: Math.round(price / 2),
      buyer: { id: winner.userId },
    });
    expect((await db.users.findById(seller.userId)).walletCents).toBe(sellerBefore + price - Math.round(price / 2));
  });

  test('the seller can withdraw it during the auction', async () => {
    const seller = await activeSeller();
    const listing = (await list(seller.token, seller.nft.id, 36000)).body.data.listing;
    const withdrawn = await api().delete(`/api/v1/market/listings/${listing.id}`).set(bearer(seller.token));
    expect(withdrawn.body.data.listing.status).toBe('cancelled');
  });

  test('unsold after 7 days, it is parked: off the marketplace, still its owner’s, open to offers', async () => {
    const seller = await activeSeller();
    const listing = (await list(seller.token, seller.nft.id, 36000)).body.data.listing;
    await db.testing.endAuction(listing.id);
    const c = await collector('Cora Collector');
    // The next read parks it: nobody can buy it.
    expect((await api().get('/api/v1/market/listings').set(bearer(c.token))).body.data.listings).toEqual([]);
    expect((await getListing(seller.token, listing.id)).status).toBe('parked');
    expect((await buy(c.token, listing.id)).body.error.code).toBe('LISTING_CLOSED');
    // Still the seller's, no longer listed: they can list it again.
    const [own] = (await api().get('/api/v1/series').set(bearer(seller.token))).body.data.series;
    expect(own).toMatchObject({ id: seller.nft.id, listing: null });
    expect((await list(seller.token, seller.nft.id, 36000)).status).toBe(201);
  });

  describe('a series auctioned unconverted', () => {
    const ownSeries = async (m, id) =>
      (await api().get('/api/v1/series').set(bearer(m.token))).body.data.series.find((s) => s.id === id);
    const pennies = async (m) => (await db.users.findById(m.userId)).walletCents;
    const makeOffer = (m, seriesId, amount) => api().post('/api/v1/offers').set(bearer(m.token)).send({ seriesId, amount });
    const accept = (m, id) => api().post(`/api/v1/offers/${id}/accept`).set(bearer(m.token));

    test('stays unconverted until a Collector buys it, then is their NFT at no extra cost', async () => {
      const seller = await activeSeller('Ada Lovelace');
      const raw = await complete(seller.token, 3);
      const before = await pennies(seller);
      const listing = (await list(seller.token, raw.id, 36000)).body.data.listing;
      expect(listing.series.convertedAt).toBeNull();
      // Listing it costs nothing, and it isn't an NFT yet; nor can it be converted while it is up.
      expect(await pennies(seller)).toBe(before);
      expect((await ownSeries(seller, raw.id)).convertedAt).toBeNull();
      expect((await convert(seller.token, raw.id)).body.error.code).toBe('LISTED_FOR_SALE');
      expect(await pennies(seller)).toBe(before);

      // Their last conversion was long ago: the sale counts as a new one.
      await db.testing.backdatePayments(seller.userId, 'conversion', new Date(Date.now() - 40 * 24 * 60 * 60 * 1000));
      await db.testing.backdateConversions(seller.userId, 40);
      const c = await collector('Cora Collector');
      const bought = await buy(c.token, listing.id);
      expect(bought.status).toBe(201);
      expect(bought.body.data.series).toMatchObject({ id: raw.id, convertedAt: expect.any(String), acquired: true });
      // Only the price is paid; half of it is the seller's.
      expect(await pennies(c)).toBe(101000 - 36000);
      expect(await pennies(seller)).toBe(before + 18000);
      expect((await db.payments.list(c.userId)).map((p) => p.purpose)).toEqual(['nft_purchase']);
      const last = await db.market.lastConversionAt(seller.userId);
      expect(Date.now() - last.getTime()).toBeLessThan(60 * 1000);
    });

    test('from the apprenticeship (AP), it takes its seller’s code as it sells', async () => {
      const seller = await activeSeller('Ada Lovelace');
      await db.users.update(seller.userId, { membershipType: 'creator' });
      await db.testing.confirmCreator(seller.userId);
      const raw = await complete(seller.token, 3);
      await db.testing.setRefCode(raw.id, 'AP');
      const listing = (await list(seller.token, raw.id, 36000)).body.data.listing;
      expect(listing.series.reference).toMatch(/^AP1-/);
      const c = await collector('Cora Collector');
      expect((await buy(c.token, listing.id)).body.data.series.reference).toMatch(/^CR1-/);
    });

    test('unsold, it is parked unconverted; an accepted offer of at least the floor makes it an NFT', async () => {
      const seller = await activeSeller('Ada Lovelace');
      const raw = await complete(seller.token, 3);
      const c = await collector('Cora Collector');
      // Not yet auctioned: no offers on it.
      expect((await makeOffer(c, raw.id, 20000)).status).toBe(404);
      const listing = (await list(seller.token, raw.id, 36000)).body.data.listing;
      await db.testing.endAuction(listing.id);
      expect((await getListing(seller.token, listing.id)).status).toBe('parked');
      expect(await ownSeries(seller, raw.id)).toMatchObject({ convertedAt: null, parked: true, minOfferCents: 18000, protectedUntil: null });

      const low = await makeOffer(c, raw.id, 17999);
      expect(low.body.error).toMatchObject({ code: 'BELOW_MINIMUM_OFFER', details: { minOfferCents: 18000 } });
      const offer = (await makeOffer(c, raw.id, 18000)).body.data.offer;
      const profile = (await api().get(`/api/v1/members/${seller.userId}`).set(bearer(c.token))).body.data;
      expect(profile.myOffers[raw.id]).toMatchObject({ amount: 18000 });
      const before = await pennies(seller);
      expect((await accept(seller, offer.id)).status).toBe(200);
      expect(await pennies(seller)).toBe(before + 9000);
      expect(await pennies(c)).toBe(101000 - 18000);
      expect(await ownSeries(c, raw.id)).toMatchObject({ convertedAt: expect.any(String), parked: false, acquired: true });
    });

    test('an unfinished, practice or someone else’s series is not auctioned', async () => {
      const seller = await activeSeller('Ada Lovelace');
      const twin = await complete(seller.token, 2);
      expect((await list(seller.token, twin.id, 36000)).body.error.code).toBe('NOT_MINT_ELIGIBLE');
      const open = (await api().post('/api/v1/series').set(bearer(seller.token)).send({ length: 3 })).body.data.series;
      expect((await list(seller.token, open.id, 36000)).body.error.code).toBe('SERIES_NOT_COMPLETED');
      const other = await activeSeller('Bea Other');
      const theirs = await complete(other.token, 3);
      expect((await list(seller.token, theirs.id, 36000)).status).toBe(404);
      // Explorers can't auction one.
      await db.users.update(other.userId, { membershipType: 'explorer' });
      expect((await list(other.token, theirs.id, 36000)).body.error.code).toBe('EXPLORER_CANNOT_PROFIT');
    });
  });

  describe('listings from before the Dutch auction', () => {
    // Listed the old way: an ascending Collectors' auction.
    async function oldListing(seller, priceCents) {
      return db.market.create({
        seriesId: seller.nft.id,
        sellerId: seller.userId,
        priceCents,
        currency: 'PNY',
        collectorsUntil: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000),
      });
    }

    test('each bid must beat the highest; the highest bidder wins when the auction closes', async () => {
      const seller = await activeSeller('Ada Lovelace');
      const listing = await oldListing(seller, 10000);
      const a = await collector('Cora Collector');
      const b = await collector('Bea Bidder');

      expect((await bid(a.token, listing.id, 9999)).body.error).toMatchObject({
        code: 'BID_TOO_LOW',
        details: { minBidCents: 10000 },
      });
      expect((await bid(a.token, listing.id, 10000)).body.data.listing.auction).toMatchObject({
        kind: 'bids',
        bidCount: 1,
        highestBidMine: true,
        minNextBidCents: 10500,
      });
      expect((await bid(b.token, listing.id, 15000)).status).toBe(201);
      expect((await db.users.findById(a.userId)).walletCents).toBe(101000);
      expect((await buy(b.token, listing.id)).body.error.code).toBe('IN_AUCTION');

      await db.testing.endAuction(listing.id);
      const { dispatchDue } = require('../src/modules/reminders/reminders.service');
      expect((await dispatchDue()).auctions).toBe(1);
      expect(await getListing(seller.token, listing.id)).toMatchObject({
        status: 'sold',
        priceCents: 15000,
        buyer: { id: b.userId },
      });
      const { outbox } = require('../src/utils/mailer');
      expect(outbox.some((m) => m.subject === 'You won a Papolona auction')).toBe(true);
    });
  });
});

describe('provisional Creators', () => {
  async function provisional(name = 'Pia Provisional') {
    const { tokens, user } = await registerUser({ name });
    await db.users.promoteToMember(user.id, new Date(), 'creator');
    return { token: tokens.accessToken, userId: user.id };
  }

  test('the Level 1 from the apprenticeship (AP) takes the member’s code as it becomes an NFT', async () => {
    const { tokens, user } = await registerUser({ name: 'Ava Apprentice' });
    const [level1] = await db.testing.addCompletedSeries(user.id, 3, 1);
    await db.users.promoteToMember(user.id, new Date(), 'creator');
    await givePennies(user.id, 9000);
    const before = (await api().get('/api/v1/series').set(bearer(tokens.accessToken))).body.data.series;
    expect(before.find((x) => x.id === level1.id).reference).toMatch(/^AP1-/);
    const converted = await convert(tokens.accessToken, level1.id);
    expect(converted.status).toBe(201);
    expect(converted.body.data.series.reference).toMatch(/^CR1-/);
  });

  test('Single, Twin and Level 1 only, until their first Level 1 conversion makes them full', async () => {
    const p = await provisional();
    expect((await api().post('/api/v1/series').set(bearer(p.token)).send({ length: 6 })).body.error.code).toBe('LEVEL_NOT_ALLOWED');
    const triple = await complete(p.token, 3);
    // The conversion and the first month's fee, in pennies: 1,000 is not enough.
    const short = await convert(p.token, triple.id);
    expect(short.status).toBe(402);
    expect((await membership(p.token)).creatorStage).toBe('provisional');

    await givePennies(p.userId, 9000);
    const before = (await db.users.findById(p.userId)).walletCents;
    const converted = await convert(p.token, triple.id);
    expect(converted.status).toBe(201);
    expect(converted.body.data.creatorConfirmed).toBe(true);
    // Creator has no monthly price: only the conversion is paid.
    expect((await db.users.findById(p.userId)).walletCents).toBe(before - 9000);
    const status = await membership(p.token);
    expect(status).toMatchObject({
      creatorStage: 'full',
      allowedSeriesLengths: [1, 2, 3, 6, 12, 24],
      standing: { required: true, met: true },
    });
    const purposes = (await db.payments.list(p.userId)).map((x) => x.purpose).sort();
    expect(purposes).toEqual(['conversion']);
  });

  test('a provisional Creator converts a Level 1 series first', async () => {
    const p = await provisional();
    await givePennies(p.userId);
    // A Hexa made earlier (as a Creative Investor, say: they read at every level).
    await db.users.update(p.userId, { creativeInvestorUntil: new Date(Date.now() + 24 * 60 * 60 * 1000) });
    const hexa = await complete(p.token, 6);
    await db.users.update(p.userId, { creativeInvestorUntil: null });
    expect((await convert(p.token, hexa.id)).body.error.code).toBe('LEVEL_ONE_FIRST');
    expect((await list(p.token, hexa.id, 72000)).body.error.code).toBe('LEVEL_ONE_FIRST');
  });
});

describe('Collectors and readings', () => {
  test('a Collector may make practice readings only; a Creative Investor Collector reads every level', async () => {
    const c = await member();
    await givePennies(c.userId);
    await db.users.update(c.userId, { membershipType: 'collector' });
    const started = await api().post('/api/v1/series').set(bearer(c.token)).send({ length: 3 });
    expect(started.status).toBe(403);
    expect(started.body.error.code).toBe('COLLECTORS_DONT_READ');
    expect((await membership(c.token)).canRead).toBe(true);
    expect((await membership(c.token)).allowedSeriesLengths).toEqual([1, 2]);
    expect((await api().post('/api/v1/series').set(bearer(c.token)).send({ length: 1 })).status).toBe(201);

    await db.users.update(c.userId, { creativeInvestorUntil: new Date(Date.now() + 24 * 60 * 60 * 1000) });
    expect((await membership(c.token)).allowedSeriesLengths).toEqual([1, 2, 3, 6, 12, 24]);
  });
});

describe('active membership reminder', () => {
  test('emails a member once, a week before their window closes', async () => {
    const seller = await activeSeller();
    const windowMs = env.ACTIVE_WINDOW_DAYS * 24 * 60 * 60 * 1000;
    const nearEnd = new Date(Date.now() + windowMs - 3 * 24 * 60 * 60 * 1000);
    const week = 7 * 24 * 60 * 60 * 1000;
    const first = await db.market.activeReminderCandidates(nearEnd, new Date(nearEnd.getTime() + week), windowMs);
    expect(first.map((u) => u.id)).toEqual([seller.userId]);
    await db.market.markActiveReminder(seller.userId, first[0].activeUntil);
    expect(await db.market.activeReminderCandidates(nearEnd, new Date(nearEnd.getTime() + week), windowMs)).toEqual([]);
  });
});
