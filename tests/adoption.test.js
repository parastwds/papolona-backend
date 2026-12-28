const env = require('../src/config/env');
const db = require('../src/db');
const { qrng } = require('../src/modules/clue/clue.service');
const judgeAi = require('../src/modules/clue/judge.ai');
const push = require('../src/modules/push/push.service');
const adoption = require('../src/modules/adoption/adoption.service');
const { setupDB, resetData, teardownDB, api, registerUser, bearer, givePennies } = require('./helpers');

beforeAll(() => setupDB('adoption'));
beforeEach(resetData);
afterAll(teardownDB);

const DAY = 24 * 60 * 60 * 1000;
const HOUR = 60 * 60 * 1000;

const realFetch = qrng.fetchHexStrings;
const realChat = judgeAi.llm.chat;
const saved = { qrng: env.QRNG_API_KEY, ai: env.ANTHROPIC_API_KEY };
beforeEach(() => {
  env.QRNG_API_KEY = 'test-key';
  env.ANTHROPIC_API_KEY = 'test-key';
  qrng.fetchHexStrings = async () => ['48656c6c6f2021', '576f726c64'];
  judgeAi.llm.chat = async () =>
    JSON.stringify({ verdict: 'pass', parts: [{ part: 'HELL', meaning: 'A hard place.' }], feedback: 'Fine.', eeriness: 5, satisfaction: 5 });
  push.outbox.length = 0;
});
afterEach(() => {
  qrng.fetchHexStrings = realFetch;
  judgeAi.llm.chat = realChat;
  env.QRNG_API_KEY = saved.qrng;
  env.ANTHROPIC_API_KEY = saved.ai;
});

async function person(name, type) {
  const { tokens, user } = await registerUser({ name });
  await db.users.promoteToMember(user.id, new Date(), type);
  await givePennies(user.id);
  return { token: tokens.accessToken, id: user.id };
}
const wallet = async (p) => (await db.users.findById(p.id)).walletCents;

/** A Level 1 series the maker completes, every reading passed, asked about "Will it rain?". */
async function levelOne(maker) {
  expect((await api().post('/api/v1/series').set(bearer(maker.token)).send({ length: 3 })).status).toBe(201);
  let judged;
  for (let i = 0; i < 3; i += 1) {
    const draw = (await api().post('/api/v1/clue-string').set(bearer(maker.token)).send({ question: 'Will it rain?' })).body.data;
    judged = (
      await api()
        .post(`/api/v1/clue-string/${draw.id}/interpretation`)
        .set(bearer(maker.token))
        .send({ text: 'HELL-OW: a hard place, then pain. The way through is hard.', source: 'text' })
    ).body.data;
  }
  expect(judged.series.status).toBe('completed');
  return judged.series;
}

const get = (p, path) => api().get(`/api/v1/adoption${path}`).set(bearer(p.token));
const post = (p, path) => api().post(`/api/v1/adoption${path}`).set(bearer(p.token));
const pushedTo = (p, pattern) => push.outbox.some((m) => m.userIds.includes(p.id) && pattern.test(m.title));

describe('adoption of unconverted series', () => {
  test('protected for 30 days, then its emblems open to Collectors but not its readings', async () => {
    const ada = await person('Ada Lovelace', 'explorer');
    const grace = await person('Grace Hopper', 'collector');
    const series = await levelOne(ada);

    // The maker sees when protection ends.
    const until = new Date(series.protectedUntil).getTime();
    expect(until - new Date(series.completedAt).getTime()).toBe(env.ADOPTION_PROTECTION_DAYS * DAY);

    // Protected: its emblems are public, but it can't be adopted yet.
    expect((await get(grace, '')).body.data.items).toEqual([]);
    expect((await get(grace, `/${series.id}`)).body.data).toMatchObject({ open: false, readings: null, canRequest: false, canAdopt: false });
    expect((await post(grace, `/${series.id}/request`)).body.error.code).toBe('NOT_ADOPTABLE');
    const before = (await api().get(`/api/v1/members/${ada.id}`).set(bearer(grace.token))).body.data;
    expect(before.adoptable).toEqual([]);
    expect(before.emblems.map((s) => s.id)).toEqual([series.id]);

    await db.testing.backdateCompletion(series.id, 31 * DAY);
    const list = (await get(grace, '')).body.data;
    expect(list).toMatchObject({ canAdopt: true, protectionDays: 30, noticeHours: 24, explorerSharePercent: 20 });
    expect(list.items).toHaveLength(1);
    expect(list.items[0]).toMatchObject({ series: { id: series.id }, maker: { id: ada.id, name: 'Ada L.' } });
    // On the maker's profile, for anyone, without their access.
    const profile = (await api().get(`/api/v1/members/${ada.id}`).set(bearer(grace.token))).body.data;
    expect(profile.access).toBe('none');
    expect(profile.adoptable.map((s) => s.id)).toEqual([series.id]);
    // The emblems and the overall judgement, not the readings.
    const seen = (await get(grace, `/${series.id}`)).body.data;
    expect(seen).toMatchObject({
      open: true,
      readings: null,
      judgement: { passed: 3, passedOnContest: 0 },
      conversionPrice: { amountCents: 9000 },
      canRequest: true,
      canAdopt: false,
      request: null,
    });
    // Its maker always reads it.
    expect((await get(ada, `/${series.id}`)).body.data.readings).toHaveLength(3);
  });

  test('notice, a denial, then adoption for the conversion fee', async () => {
    const ada = await person('Ada Lovelace', 'explorer');
    const grace = await person('Grace Hopper', 'collector');
    const rey = await person('Rey Rao', 'creator');
    const series = await levelOne(ada);
    await db.testing.backdateCompletion(series.id, 31 * DAY);

    // Only Collectors (and Creative Investors) adopt.
    expect((await post(rey, `/${series.id}/request`)).body.error.code).toBe('COLLECTORS_ONLY');
    expect((await post(ada, `/${series.id}/request`)).body.error.code).toBe('COLLECTORS_ONLY');
    // Notice first.
    expect((await post(grace, `/${series.id}/adopt`)).body.error.code).toBe('NOTICE_REQUIRED');
    const asked = await post(grace, `/${series.id}/request`);
    expect(asked.status).toBe(201);
    expect(asked.body.data).toMatchObject({ request: { status: 'pending', revealed: false }, canRequest: false, canAdopt: false });
    expect(pushedTo(ada, /Grace H\. would like to adopt your Level 1 series/)).toBe(true);
    expect((await post(grace, `/${series.id}/request`)).body.error.code).toBe('ALREADY_REQUESTED');
    expect((await post(grace, `/${series.id}/adopt`)).body.error.code).toBe('NOTICE_RUNNING');

    // The owner denies: the readings stay hidden, but the Collector may now adopt.
    const { requests } = (await get(ada, '/requests')).body.data;
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({ series: { id: series.id }, collector: { id: grace.id, name: 'Grace H.' } });
    expect((await post(grace, `/requests/${requests[0].id}/deny`)).status).toBe(404);
    expect((await post(ada, `/requests/${requests[0].id}/deny`)).body.data.status).toBe('denied');
    expect(pushedTo(grace, /kept their readings private/)).toBe(true);
    const after = (await get(grace, `/${series.id}`)).body.data;
    expect(after).toMatchObject({ readings: null, canAdopt: true, request: { status: 'denied' } });

    // Short of pennies: nothing changes hands.
    await db.users.addToWallet(grace.id, -(await wallet(grace)));
    expect((await post(grace, `/${series.id}/adopt`)).status).toBe(402);
    await givePennies(grace.id, 9000);
    const before = await wallet(grace);
    const adopted = await post(grace, `/${series.id}/adopt`);
    expect(adopted.status).toBe(200);
    expect(adopted.body.data.series).toMatchObject({ id: series.id, convertedAt: expect.any(String), adoptedAt: expect.any(String), acquired: true });
    expect(adopted.body.data.payment).toMatchObject({ purpose: 'adoption', amountCents: 9000 });
    expect(await wallet(grace)).toBe(before - 9000);
    expect(pushedTo(ada, /Grace H\. adopted your Level 1 series/)).toBe(true);

    // Grace owns it, Ada stays its maker; it is no longer open to adoption.
    const row = await db.series.findById(grace.id, series.id);
    expect(row).toMatchObject({ userId: grace.id, creatorId: ada.id });
    expect((await get(grace, '')).body.data.items).toEqual([]);
    expect((await post(grace, `/${series.id}/adopt`)).body.error.code).toBe('NOT_ADOPTABLE');
    const mine = (await get(grace, `/${series.id}`)).body.data;
    expect(mine).toMatchObject({ mine: true, adopted: true, maker: { id: ada.id } });
    // As its owner now, Grace reads it in full.
    expect(mine.readings).toHaveLength(3);
    // Adopting counts as a conversion for Grace's active membership.
    expect(await db.market.lastConversionAt(grace.id)).toEqual(expect.any(Date));
  });

  test('approving reveals everything, questions included, on the wall too', async () => {
    const ada = await person('Ada Lovelace', 'explorer');
    const grace = await person('Grace Hopper', 'collector');
    const rey = await person('Rey Rao', 'collector');
    const series = await levelOne(ada);
    await db.series.publish(ada.id, series.id);
    await db.testing.backdateCompletion(series.id, 31 * DAY);

    await post(grace, `/${series.id}/request`);
    const [request] = (await get(ada, '/requests')).body.data.requests;
    expect((await post(ada, `/requests/${request.id}/approve`)).body.data.status).toBe('approved');
    expect(pushedTo(grace, /revealed their readings to you/)).toBe(true);
    const seen = (await get(grace, `/${series.id}`)).body.data;
    expect(seen).toMatchObject({ canAdopt: true, request: { status: 'approved', revealed: true } });
    expect(seen.readings).toHaveLength(3);
    expect(seen.readings[0]).toMatchObject({ question: 'Will it rain?', interpretation: expect.stringContaining('HELL-OW') });

    // The wall opens it to Grace only.
    const tile = (p) => api().get(`/api/v1/artwork/wall/${series.id}`).set(bearer(p.token));
    expect((await tile(grace)).body.data).toMatchObject({ readingsHidden: false });
    expect((await tile(grace)).body.data.readings).toHaveLength(3);
    expect((await tile(rey)).body.data).toMatchObject({ readingsHidden: true, readings: [] });
  });

  test('silence for 24 hours counts as no; converting in time keeps it the maker’s', async () => {
    const ada = await person('Ada Lovelace', 'creator');
    const grace = await person('Grace Hopper', 'collector');
    const first = await levelOne(ada);
    await db.testing.backdateCompletion(first.id, 31 * DAY);
    await post(grace, `/${first.id}/request`);
    await db.testing.backdateAdoptionRequests(first.id, env.ADOPTION_NOTICE_HOURS * HOUR + 1000);
    expect((await get(grace, `/${first.id}`)).body.data).toMatchObject({ request: { status: 'expired' }, canAdopt: true, readings: null });
    // Too late to answer.
    expect((await get(ada, '/requests')).body.data.requests).toEqual([]);

    // A second series: the maker converts it while the notice runs.
    const second = await levelOne(ada);
    await db.testing.backdateCompletion(second.id, 31 * DAY);
    await post(grace, `/${second.id}/request`);
    await givePennies(ada.id, 9000);
    expect((await api().put(`/api/v1/series/${second.id}/mint-choice`).set(bearer(ada.token)).send({ choice: 'mint' })).status).toBe(200);
    await db.testing.backdateAdoptionRequests(second.id, env.ADOPTION_NOTICE_HOURS * HOUR + 1000);
    expect((await post(grace, `/${second.id}/adopt`)).body.error.code).toBe('NOT_ADOPTABLE');
    expect((await db.series.findById(ada.id, second.id)).convertedAt).not.toBeNull();
  });

  /** Grace adopts `series` once its notice has run out, its protection over. */
  async function adoptAfterNotice(grace, series) {
    await db.testing.backdateCompletion(series.id, 31 * DAY);
    expect((await post(grace, `/${series.id}/request`)).status).toBe(201);
    await db.testing.backdateAdoptionRequests(series.id, env.ADOPTION_NOTICE_HOURS * HOUR + 1000);
    return post(grace, `/${series.id}/adopt`);
  }

  test('an Explorer gets 20% of the fee when a Collector converts their Level 1, and nothing from later sales', async () => {
    const ada = await person('Ada Lovelace', 'explorer');
    const grace = await person('Grace Hopper', 'collector');
    const bob = await person('Bob Kahn', 'collector');
    const series = await levelOne(ada);
    expect((await get(grace, `/${series.id}`)).body.data).toMatchObject({ ownerShareCents: 1800, explorerSharePercent: 20 });
    const [adaFirst, graceFirst] = [await wallet(ada), await wallet(grace)];
    push.outbox.length = 0;
    expect((await adoptAfterNotice(grace, series)).status).toBe(200);
    // The Collector pays the conversion fee as before; the share comes out of it.
    expect(await wallet(grace)).toBe(graceFirst - 9000);
    expect(await wallet(ada)).toBe(adaFirst + 1800);
    expect(push.outbox.some((m) => m.userIds.includes(ada.id) && /1,800 pennies, 20%/.test(m.body))).toBe(true);
    // Once only.
    expect((await post(grace, `/${series.id}/adopt`)).status).toBe(409);
    expect(await wallet(ada)).toBe(adaFirst + 1800);

    // Grace sells it to Bob: half to Grace, nothing to Ada.
    const offer = (await api().post('/api/v1/offers').set(bearer(bob.token)).send({ seriesId: series.id, amount: 20000 })).body.data.offer;
    const [adaBefore, graceBefore] = [await wallet(ada), await wallet(grace)];
    expect((await api().post(`/api/v1/offers/${offer.id}/accept`).set(bearer(grace.token))).status).toBe(200);
    expect(await wallet(ada)).toBe(adaBefore);
    expect(await wallet(grace)).toBe(graceBefore + 20000 - (20000 * env.MARKET_FEE_PERCENT) / 100);
  });

  test('only Explorers get a share: a Creator’s adopted series pays its maker nothing', async () => {
    const ada = await person('Ada Lovelace', 'creator');
    const grace = await person('Grace Hopper', 'collector');
    const series = await levelOne(ada);
    expect((await get(grace, `/${series.id}`)).body.data.ownerShareCents).toBe(0);
    const before = await wallet(ada);
    expect((await adoptAfterNotice(grace, series)).status).toBe(200);
    expect(await wallet(ada)).toBe(before);
  });

  test('a series put up for auction is not adopted, then or once parked', async () => {
    const ada = await person('Ada Lovelace', 'creator');
    await db.testing.confirmCreator(ada.id);
    const grace = await person('Grace Hopper', 'collector');
    const nft = await levelOne(ada);
    expect((await api().post(`/api/v1/series/${nft.id}/convert`).set(bearer(ada.token)).send({})).status).toBe(201);
    const series = await levelOne(ada);
    await db.testing.backdateCompletion(series.id, 31 * DAY);
    // Grace has asked already; then Ada puts it up for auction.
    expect((await post(grace, `/${series.id}/request`)).status).toBe(201);
    await db.testing.backdateAdoptionRequests(series.id, env.ADOPTION_NOTICE_HOURS * HOUR + 1000);
    const listed = await api().post('/api/v1/market/listings').set(bearer(ada.token)).send({ seriesId: series.id, priceCents: 36000 });
    expect(listed.status).toBe(201);
    const closed = async () => {
      expect((await post(grace, `/${series.id}/adopt`)).body.error.code).toBe('NOT_ADOPTABLE');
      expect((await get(grace, '')).body.data.items).toEqual([]);
      expect((await get(grace, `/${series.id}`)).body.data).toMatchObject({ open: false, canAdopt: false, protectedUntil: null });
    };
    await closed();
    await db.testing.endAuction(listed.body.data.listing.id);
    await require('../src/modules/market/market.service').settleDueAuctions();
    await closed();
  });

  test('the maker is told once, a few days before protection ends', async () => {
    const ada = await person('Ada Lovelace', 'explorer');
    const series = await levelOne(ada);
    await db.testing.backdateCompletion(series.id, 20 * DAY);
    expect((await adoption.remindProtectionEnding()).sent).toBe(0);
    await db.testing.backdateCompletion(series.id, 8 * DAY);
    expect((await adoption.remindProtectionEnding()).sent).toBe(1);
    expect(pushedTo(ada, /opens to adoption in 2 days/)).toBe(true);
    expect((await adoption.remindProtectionEnding()).sent).toBe(0);
  });
});
