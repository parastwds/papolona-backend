const env = require('../src/config/env');
const db = require('../src/db');
const { outbox } = require('../src/utils/mailer');
const remindersService = require('../src/modules/reminders/reminders.service');
const { setupDB, resetData, teardownDB, api, registerUser, bearer } = require('./helpers');

beforeAll(() => setupDB('creative_investor'));
beforeEach(resetData);
afterAll(teardownDB);

const DAY = 24 * 60 * 60 * 1000;

async function member(type = 'explorer') {
  const { tokens, user } = await registerUser();
  await db.users.update(user.id, { status: 'member', membershipType: type, memberSince: new Date() });
  return { token: tokens.accessToken, userId: user.id, email: user.email };
}

const status = (token) => api().get('/api/v1/membership').set(bearer(token));
const donate = (token, amountCents) =>
  api().post('/api/v1/membership/donation').set(bearer(token)).send({ amountCents });

describe('Creative Investor', () => {
  test('gifts reaching the threshold within 12 months make a member one, with every right', async () => {
    const { token, email } = await member('explorer');
    const before = (await status(token)).body.data;
    expect(before.creativeInvestor).toMatchObject({
      active: false,
      until: null,
      thresholdCents: env.CREATIVE_INVESTOR_CENTS,
      donatedCents: 0,
      currency: env.MEMBERSHIP_CURRENCY,
      months: 12,
    });
    expect(before.canOfferArt).toBe(false);

    const first = await donate(token, 3000000);
    expect(first.status).toBe(201);
    expect(first.body.data.creativeInvestor).toBe(false);
    expect((await status(token)).body.data.creativeInvestor).toMatchObject({ active: false, donatedCents: 3000000 });

    const second = await donate(token, 2000000);
    expect(second.body.data.creativeInvestor).toBe(true);
    const after = (await status(token)).body.data;
    expect(after.creativeInvestor.active).toBe(true);
    const until = new Date(after.creativeInvestor.until).getTime();
    expect(until).toBeGreaterThan(Date.now() + 360 * DAY);
    expect(until).toBeLessThan(Date.now() + 370 * DAY);
    // An Explorer without the package or a conversion: active, and can offer art, as a Creative Investor.
    expect(after.active.isActive).toBe(true);
    expect(after.canOfferArt).toBe(true);
    expect(after.creatorStage).toBeNull();
    expect(outbox.some((m) => m.to === email && /Creative Investor/.test(m.subject))).toBe(true);

    // A further gift does not grant it again.
    expect((await donate(token, 100)).body.data.creativeInvestor).toBe(false);
  });

  test('an apprentice giving as much does not become one', async () => {
    const { tokens } = await registerUser();
    const res = await donate(tokens.accessToken, env.CREATIVE_INVESTOR_CENTS);
    expect(res.status).toBe(201);
    expect(res.body.data.creativeInvestor).toBe(false);
    expect((await status(tokens.accessToken)).body.data.creativeInvestor.active).toBe(false);
  });

  test('donations above 100,000 are refused', async () => {
    const { token } = await member();
    expect((await donate(token, 10000001)).status).toBe(400);
  });

  test('the team grants it (art purchases) and revokes it; others cannot', async () => {
    const admin = await member();
    const buyer = await member('collector');
    const grant = (token, body) => api().post('/api/v1/admin/creative-investors').set(bearer(token)).send(body);

    expect((await grant(admin.token, { email: buyer.email })).status).toBe(403);
    await db.users.update(admin.userId, { role: 'admin' });

    const res = await grant(admin.token, { email: buyer.email, reason: 'Enigma Prism original' });
    expect(res.status).toBe(201);
    expect(res.body.data.user.email).toBe(buyer.email);
    expect((await status(buyer.token)).body.data.creativeInvestor.active).toBe(true);

    // Earned a year and a half ago: already over.
    const old = await grant(admin.token, { email: buyer.email, from: new Date(Date.now() - 540 * DAY).toISOString() });
    expect(old.status).toBe(400);

    const { tokens: appTokens, user: apprentice } = await registerUser();
    expect((await grant(admin.token, { email: apprentice.email })).status).toBe(400);
    expect((await grant(admin.token, { email: 'nobody@example.com' })).status).toBe(404);
    expect(appTokens).toBeTruthy();

    const revoked = await api().delete('/api/v1/admin/creative-investors').set(bearer(admin.token)).send({ email: buyer.email });
    expect(revoked.status).toBe(200);
    expect((await status(buyer.token)).body.data.creativeInvestor.active).toBe(false);
  });

  test('has the Creative Investor role, and an ended status counts for nothing', async () => {
    const ci = await member('explorer');
    const other = await member('collector');
    await db.users.update(ci.userId, { creativeInvestorUntil: new Date(Date.now() + 100 * DAY) });
    const profile = await api().get(`/api/v1/members/${ci.userId}`).set(bearer(other.token));
    expect(profile.body.data.member?.role ?? profile.body.data.role).toBe('Creative Investor');

    await db.users.update(ci.userId, { creativeInvestorUntil: new Date(Date.now() - DAY) });
    const data = (await status(ci.token)).body.data;
    expect(data.creativeInvestor.active).toBe(false);
    expect(data.canOfferArt).toBe(false);
  });

  test('is reminded once, 30 days before the status ends', async () => {
    const ci = await member();
    await db.users.update(ci.userId, { creativeInvestorUntil: new Date(Date.now() + 40 * DAY) });
    expect((await remindersService.dispatchDue()).creativeInvestors.sent).toBe(0);

    await db.users.update(ci.userId, { creativeInvestorUntil: new Date(Date.now() + 20 * DAY) });
    expect((await remindersService.dispatchDue()).creativeInvestors.sent).toBe(1);
    expect(outbox.some((m) => m.to === ci.email && /ends soon/.test(m.subject))).toBe(true);
    expect((await remindersService.dispatchDue()).creativeInvestors.sent).toBe(0);

    // Renewed: the new end is reminded in its turn.
    await db.users.update(ci.userId, { creativeInvestorUntil: new Date(Date.now() + 25 * DAY) });
    expect((await remindersService.dispatchDue()).creativeInvestors.sent).toBe(1);
  });

  test('contact: interest from a member, a priority proposal from a Creative Investor', async () => {
    const m = await member();
    const send = (token) =>
      api()
        .post('/api/v1/membership/creative-investor/contact')
        .set(bearer(token))
        .send({ organisation: 'Acme Labs', role: 'CEO', message: 'We would like to run the Papolona experiment with our executives.' });

    expect((await send(m.token)).status).toBe(201);
    expect(outbox.at(-1).subject).toBe('Creative Investor interest: Acme Labs');

    await db.users.update(m.userId, { creativeInvestorUntil: new Date(Date.now() + 100 * DAY) });
    expect((await send(m.token)).status).toBe(201);
    expect(outbox.at(-1).subject).toMatch(/^PRIORITY collaboration proposal/);

    const short = await api()
      .post('/api/v1/membership/creative-investor/contact')
      .set(bearer(m.token))
      .send({ organisation: 'A', message: 'hi' });
    expect(short.status).toBe(400);
  });
});
