const crypto = require('crypto');
const env = require('../src/config/env');
const db = require('../src/db');
const { setupDB, resetData, teardownDB, api, registerUser, bearer, givePennies } = require('./helpers');

beforeAll(() => setupDB('offers_art'));
beforeEach(resetData);
afterAll(teardownDB);

const ADDRESS = { recipientName: 'Ada', addressLine1: '1 Road', city: 'Pune', postcode: '411001', country: 'India' };
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(64)]);

async function person(name, type = null) {
  const { tokens, user } = await registerUser({ name });
  if (type) await db.users.promoteToMember(user.id, new Date(), type);
  return { token: tokens.accessToken, id: user.id };
}
const wallet = async (p) => (await db.users.findById(p.id)).walletCents;

/** A converted Level 1 NFT for `owner` (pennies for it given first). */
async function nftFor(owner) {
  await givePennies(owner.id, 9000);
  const now = new Date();
  const s = await db.series.create(owner.id, {
    length: 3, rows: 1, cols: 3, rarity: 'common', artworkKey: 'butterfly_01',
    revealOrder: [0, 1, 2], revealedTiles: [], nftEligible: true,
    startedAt: now, deadlineAt: now, lastReadingAt: now,
  });
  for (let i = 0; i < 3; i += 1) await db.series.revealNext(s.id, crypto.randomUUID(), now);
  await db.series.convert(owner.id, s.id, 'mint', { price: 9000 }, now);
  return s.id;
}

/** Makes the owner an active member: the package ordered (their NFT's conversion keeps them active). */
async function makeActive(owner) {
  await givePennies(owner.id, 16500);
  await db.market.orderStone(owner.id, 'stone_triptych', ADDRESS, { amountCents: 16500 });
}

async function letIn(owner, viewer) {
  await api().post(`/api/v1/members/${owner.id}/access`).set(bearer(viewer.token));
  const [req] = (await api().get('/api/v1/members/access-requests').set(bearer(owner.token))).body.data.requests;
  await api().post(`/api/v1/members/access-requests/${req.id}/approve`).set(bearer(owner.token));
}

const offer = (p, body) => api().post('/api/v1/offers').set(bearer(p.token)).send(body);
const offers = async (p) => (await api().get('/api/v1/offers').set(bearer(p.token))).body.data;

describe('offers from a member’s gallery', () => {
  test('an offer holds the buyer’s pennies; the owner accepts and the NFT changes hands', async () => {
    const ada = await person('Ada Lovelace', 'creator');
    const grace = await person('Grace Hopper', 'collector');
    const seriesId = await nftFor(ada);

    // NFTs are public on their owner's profile: no access needed to offer (1,000 pennies: short).
    expect((await offer(grace, { seriesId, amount: 20000 })).status).toBe(402);
    await letIn(ada, grace);
    expect((await offer(ada, { seriesId, amount: 20000 })).body.error.code).toBe('OWN_NFT');
    expect((await offer(grace, { seriesId, amount: 50 })).body.error.code).toBe('INVALID_AMOUNT');
    // 1,000 pennies to start with: short.
    expect((await offer(grace, { seriesId, amount: 20000 })).status).toBe(402);

    await givePennies(grace.id, 20000);
    const made = await offer(grace, { seriesId, amount: 20000, message: 'I love this one.' });
    expect(made.status).toBe(201);
    expect(made.body.data.offer).toMatchObject({ amount: 20000, status: 'pending', message: 'I love this one.' });
    expect(await wallet(grace)).toBe(1000);
    expect((await offer(grace, { seriesId, amount: 21000 })).body.error.code).toBe('OFFER_PENDING');
    // The owner is emailed, and sees it; the buyer sees it on the profile too.
    const { outbox } = require('../src/utils/mailer');
    expect(outbox.some((m) => m.subject === 'An offer on your NFT')).toBe(true);
    const received = (await offers(ada)).received;
    expect(received).toHaveLength(1);
    expect(received[0]).toMatchObject({ buyer: { name: 'Grace H.' }, series: { id: seriesId } });
    const profile = (await api().get(`/api/v1/members/${ada.id}`).set(bearer(grace.token))).body.data;
    expect(profile.myOffers[seriesId]).toMatchObject({ amount: 20000 });

    // Selling is for active members: converting the NFT made Ada one.
    const adaBefore = await wallet(ada);
    expect((await api().post(`/api/v1/offers/${received[0].id}/accept`).set(bearer(grace.token))).status).toBe(404);
    const accepted = await api().post(`/api/v1/offers/${received[0].id}/accept`).set(bearer(ada.token));
    expect(accepted.status).toBe(200);
    // The NFT is Grace's; Ada got half; it shows as a sale with its price.
    expect((await db.offers.seriesById(seriesId)).userId).toBe(grace.id);
    expect(await wallet(ada)).toBe(adaBefore + 20000 * (1 - env.MARKET_FEE_PERCENT / 100));
    expect(await wallet(grace)).toBe(1000);
    const [owned] = (await api().get('/api/v1/series').set(bearer(grace.token))).body.data.series;
    expect(owned).toMatchObject({ id: seriesId, acquired: true, lastSale: { priceCents: 20000, seller: 'Ada L.', buyer: 'Grace H.' } });
    expect((await offers(grace)).sent[0].status).toBe('accepted');
  });

  test('declined, withdrawn and cancelled offers give the pennies back', async () => {
    const ada = await person('Ada Lovelace', 'creator');
    const grace = await person('Grace Hopper', 'collector');
    const seriesId = await nftFor(ada);
    await db.series.publish(ada.id, seriesId);
    await givePennies(grace.id, 30000);

    // A public NFT (on the collective artwork) takes offers without the profile opened.
    const first = (await offer(grace, { seriesId, amount: 10000 })).body.data.offer;
    await api().post(`/api/v1/offers/${first.id}/decline`).set(bearer(ada.token));
    expect(await wallet(grace)).toBe(31000);

    const second = (await offer(grace, { seriesId, amount: 10000 })).body.data.offer;
    expect((await api().post(`/api/v1/offers/${second.id}/withdraw`).set(bearer(ada.token))).status).toBe(404);
    await api().post(`/api/v1/offers/${second.id}/withdraw`).set(bearer(grace.token));
    expect(await wallet(grace)).toBe(31000);

    // Put up for sale: its offers are cancelled, and offers are refused while it is listed.
    await offer(grace, { seriesId, amount: 10000 });
    await makeActive(ada);
    await api().post('/api/v1/market/listings').set(bearer(ada.token)).send({ seriesId, priceCents: 36000 });
    expect(await wallet(grace)).toBe(31000);
    expect((await offers(grace)).sent[0].status).toBe('cancelled');
    expect((await offer(grace, { seriesId, amount: 10000 })).body.error.code).toBe('LISTED_FOR_SALE');
  });
});

describe('Creator galleries: art sold as one copy', () => {
  const upload = (p) => api().post('/api/v1/art/images').set(bearer(p.token)).attach('image', PNG, 'art.png');
  const create = (p, body) => api().post('/api/v1/art').set(bearer(p.token)).send(body);

  test('full Creators only upload and offer their art', async () => {
    const provisional = await person('Pia Provisional', 'creator');
    expect((await upload(provisional)).body.error.code).toBe('FULL_CREATORS_ONLY');
    const collector = await person('Cora Collector', 'collector');
    expect((await upload(collector)).status).toBe(403);
  });

  test('one member buys it in pennies; then it is sold, unless it is withdrawn first', async () => {
    const ada = await person('Ada Lovelace', 'creator');
    await db.testing.confirmCreator(ada.id);
    const image = (await upload(ada)).body.data.image;
    expect(image.publicId).toMatch(new RegExp(`/${ada.id}/`));
    // Only the Creator's own upload.
    expect((await create(ada, { title: 'Prism', priceCents: 5000, image: { publicId: 'papolona/art/someone/x' } })).body.error.code).toBe(
      'INVALID_IMAGE',
    );
    // One copy only.
    expect((await create(ada, { title: 'Prism', priceCents: 5000, editionSize: 10, image })).body.error.code).toBe('INVALID_EDITION');
    const made = await create(ada, { title: 'Prism', description: 'Oil on canvas.', priceCents: 5000, image });
    expect(made.status).toBe(201);
    const artwork = made.body.data.artwork;
    expect(artwork).toMatchObject({ title: 'Prism', editionSize: 1, editionsLeft: 1, priceCents: 5000, mine: true, currency: 'PNY' });

    // On Ada's profile for anyone, without asking to see it.
    const grace = await person('Grace Hopper');
    const profile = (await api().get(`/api/v1/members/${ada.id}`).set(bearer(grace.token))).body.data;
    expect(profile.art.map((a) => a.id)).toEqual([artwork.id]);

    const buy = (p) => api().post(`/api/v1/art/${artwork.id}/buy`).set(bearer(p.token));
    expect((await buy(ada)).body.error.code).toBe('OWN_ARTWORK');
    expect((await buy(grace)).status).toBe(402);
    await givePennies(grace.id, 50000);
    const bob = await person('Bob Kahn');
    await givePennies(bob.id, 50000);
    const adaBefore = await wallet(ada);
    const first = await buy(grace);
    expect(first.status).toBe(201);
    expect(first.body.data).toMatchObject({ edition: { number: 1 }, artwork: { editionsLeft: 0, myEditions: [1] } });
    expect(await wallet(ada)).toBe(adaBefore + 5000 * (1 - env.MARKET_FEE_PERCENT / 100));
    expect((await buy(grace)).body.error.code).toBe('SOLD_OUT');
    expect((await buy(bob)).body.error.code).toBe('SOLD_OUT');
    expect(await wallet(bob)).toBe(51000);
    const mine = (await api().get('/api/v1/art/mine').set(bearer(grace.token))).body.data;
    expect(mine.editions).toHaveLength(1);

    // An artwork offered as ten copies before: sold once one has sold.
    const old = await db.art.create({ creatorId: ada.id, title: 'Old', imagePublicId: image.publicId, editionSize: 10, priceCents: 1000 });
    const buyOld = (p) => api().post(`/api/v1/art/${old.id}/buy`).set(bearer(p.token));
    const both = await Promise.all([buyOld(bob), buyOld(grace)]);
    expect(both.map((r) => r.status).sort()).toEqual([201, 409]);

    // Withdrawn: no longer for sale, and gone from the profile.
    const other = (await create(ada, { title: 'Second', priceCents: 1000, image })).body.data.artwork;
    await api().delete(`/api/v1/art/${other.id}`).set(bearer(ada.token));
    expect((await api().post(`/api/v1/art/${other.id}/buy`).set(bearer(grace.token))).body.error.code).toBe('ARTWORK_WITHDRAWN');
    const after = (await api().get(`/api/v1/members/${ada.id}`).set(bearer(grace.token))).body.data;
    expect(after.art.map((a) => a.id).sort()).toEqual([artwork.id, old.id].sort());
  });
});

describe('Explorers', () => {
  /** A completed, unconverted Level 1 series for `owner`. */
  async function level1For(owner) {
    const now = new Date();
    const s = await db.series.create(owner.id, {
      length: 3, rows: 1, cols: 3, rarity: 'common', artworkKey: 'butterfly_01',
      revealOrder: [0, 1, 2], revealedTiles: [], startedAt: now, deadlineAt: now, lastReadingAt: now,
    });
    for (let i = 0; i < 3; i += 1) await db.series.revealNext(s.id, crypto.randomUUID(), now);
    return s.id;
  }

  test("can't buy other members' art: no offers, no marketplace, no editions", async () => {
    const ada = await person('Ada Lovelace', 'creator');
    const eve = await person('Eve Explorer', 'explorer');
    await givePennies(eve.id, 50000);
    const seriesId = await nftFor(ada);
    const made = await offer(eve, { seriesId, amount: 20000 });
    expect(made.status).toBe(403);
    expect(made.body.error.code).toBe('EXPLORERS_CANNOT_BUY');
    expect((await api().post(`/api/v1/art/${crypto.randomUUID()}/buy`).set(bearer(eve.token))).body.error.code).toBe(
      'EXPLORERS_CANNOT_BUY',
    );
  });

  test("receive an investor's offer on a Level 1, but profit only once a Creator with it converted", async () => {
    const eve = await person('Eve Explorer', 'explorer');
    const grace = await person('Grace Hopper', 'collector');
    const ada = await person('Ada Lovelace', 'creator');
    await givePennies(grace.id, 20000);
    await givePennies(ada.id, 20000);
    const seriesId = await level1For(eve);
    // An investor sees it on the Explorer's profile; a Creator doesn't, and can't offer on it.
    const profile = (await api().get(`/api/v1/members/${eve.id}`).set(bearer(grace.token))).body.data;
    expect(profile.commissionable.map((s) => s.id)).toEqual([seriesId]);
    expect((await api().get(`/api/v1/members/${eve.id}`).set(bearer(ada.token))).body.data.commissionable).toEqual([]);
    expect((await offer(ada, { seriesId, amount: 15000 })).status).toBe(404);

    const made = await offer(grace, { seriesId, amount: 15000 });
    expect(made.status).toBe(201);
    const { outbox } = require('../src/utils/mailer');
    expect(outbox.some((m) => m.subject === 'An offer on your Level 1 series')).toBe(true);
    const [received] = (await offers(eve)).received;
    // An Explorer can't profit from it yet.
    const refused = await api().post(`/api/v1/offers/${received.id}/accept`).set(bearer(eve.token));
    expect(refused.body.error.code).toBe('EXPLORER_CANNOT_PROFIT');
    // A Creator now: convert it first, then accept.
    await db.users.setMembershipType(eve.id, 'creator');
    expect((await api().post(`/api/v1/offers/${received.id}/accept`).set(bearer(eve.token))).body.error.code).toBe('CONVERT_FIRST');
    await givePennies(eve.id, 9000);
    expect((await api().post(`/api/v1/series/${seriesId}/convert`).set(bearer(eve.token)).send({})).status).toBe(201);
    expect((await api().post(`/api/v1/offers/${received.id}/accept`).set(bearer(eve.token))).status).toBe(200);
    expect((await db.offers.seriesById(seriesId)).userId).toBe(grace.id);
  });
});
