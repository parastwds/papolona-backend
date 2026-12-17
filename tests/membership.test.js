const env = require('../src/config/env');
const db = require('../src/db');
const { setupDB, resetData, teardownDB, api, registerUser, bearer, givePennies } = require('./helpers');

beforeAll(() => setupDB('membership'));
beforeEach(resetData);
afterAll(teardownDB);

// `singles`: Singles completed; `graduated`: the whole apprenticeship (its Singles, then its Twins).
async function signedIn({ singles = 0, graduated = false } = {}) {
  const { tokens, user } = await registerUser();
  if (graduated) await db.testing.completeApprenticeship(user.id);
  else if (singles) await db.testing.addCompletedSeries(user.id, 1, singles);
  return { token: tokens.accessToken, userId: user.id };
}

const status = (token) => api().get('/api/v1/membership').set(bearer(token));
const join = (token, body) => api().post('/api/v1/membership/join').set(bearer(token)).send(body ?? {});
const choose = (token, type) => api().put('/api/v1/membership/type').set(bearer(token)).send({ type });

describe('membership', () => {
  test('requires a signed-in user', async () => {
    expect((await api().get('/api/v1/membership')).status).toBe(401);
    expect((await api().post('/api/v1/membership/join')).status).toBe(401);
  });

  test('during probation: free, but cannot join yet', async () => {
    const { token } = await signedIn({ singles: 1 });
    const res = await status(token);
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({
      status: 'probation',
      isMember: false,
      memberSince: null,
      probation: { stage: 'single', singlesDone: 1, singlesRequired: 10, twinsDone: 0, complete: false },
      free: true,
      price: null,
      canJoin: false,
    });

    const joined = await join(token, { type: 'explorer' });
    expect(joined.status).toBe(403);
    expect(joined.body.error.code).toBe('PROBATION_INCOMPLETE');
  });

  test('after probation: joining as a Collector is free and makes the user a member', async () => {
    const { token, userId } = await signedIn({ graduated: true });
    expect((await status(token)).body.data.canJoin).toBe(true);
    // A membership is compulsory.
    const without = await join(token);
    expect(without.status).toBe(400);
    expect((await status(token)).body.data.isMember).toBe(false);

    const joined = await join(token, { type: 'collector' });
    expect(joined.status).toBe(201);
    expect(joined.body.data.membership).toMatchObject({ status: 'member', isMember: true, canJoin: false });
    expect(joined.body.data.membership.memberSince).toEqual(expect.any(String));

    const me = await api().get('/api/v1/users/me').set(bearer(token));
    expect(me.body.data.user).toMatchObject({ status: 'member', memberSince: expect.any(String) });
    // Nothing is charged.
    expect(await db.payments.list(userId)).toHaveLength(0);
  });

  test('joining twice: the second is refused', async () => {
    const { token } = await signedIn({ graduated: true });
    const [first, second] = await Promise.all([join(token, { type: 'collector' }), join(token, { type: 'collector' })]);
    expect([first.status, second.status].sort()).toEqual([201, 409]);
    const again = await join(token, { type: 'collector' });
    expect(again.body.error.code).toBe('ALREADY_MEMBER');
  });

  test('the three memberships, and the one the cohort suggests', async () => {
    const { token, userId } = await signedIn({ graduated: true });
    const data = (await status(token)).body.data;
    expect(data.membershipType).toBeNull();
    // Priced in Papolona pennies.
    expect(data.membershipTypes.map((t) => [t.id, t.priceCents, t.currency])).toEqual([
      ['explorer', env.MEMBERSHIP_EXPLORER_CENTS, 'PNY'],
      ['creator', env.MEMBERSHIP_CREATOR_CENTS, 'PNY'],
      ['collector', env.MEMBERSHIP_COLLECTOR_CENTS, 'PNY'],
    ]);
    // The test questionnaire answers make an artist: the creator cohort suggests Creator.
    expect((await db.users.findById(userId)).cohort).toBe('creator');
    expect(data.suggestedType).toBe('creator');
  });

  test('a new Creator starts provisional: free, Single, Twin and Level 1 only; Collector is free', async () => {
    const creator = await signedIn({ graduated: true });
    expect((await join(creator.token, { type: 'castle' })).status).toBe(400);
    const joined = await join(creator.token, { type: 'creator' });
    expect(joined.status).toBe(201);
    expect(joined.body.data).toMatchObject({
      payment: null,
      membership: {
        membershipType: 'creator',
        creatorStage: 'provisional',
        allowedSeriesLengths: [1, 2, 3],
        canProfit: true,
        // A provisional Creator has no two-month terms yet.
        standing: { required: false },
        wallet: { balanceCents: 1000, currency: 'PNY' },
      },
    });
    const me = await api().get('/api/v1/users/me').set(bearer(creator.token));
    expect(me.body.data.user.membershipType).toBe('creator');

    const collector = await signedIn({ graduated: true });
    const free = await join(collector.token, { type: 'collector' });
    expect(free.body.data).toMatchObject({ payment: null, membership: { membershipType: 'collector' } });
    expect(await db.payments.list(collector.userId)).toHaveLength(0);
  });

  test('members choose or change their membership later', async () => {
    const { token, userId } = await signedIn({ graduated: true });
    expect((await choose(token, 'explorer')).body.error.code).toBe('MEMBERSHIP_REQUIRED');
    await join(token, { type: 'collector' });
    // Collectors are invited to create.
    expect((await status(token)).body.data.creatorInvite).toBe(true);
    // Switching to Creator starts provisional, and free.
    const chosen = await choose(token, 'creator');
    expect(chosen.status).toBe(200);
    expect(chosen.body.data.membership).toMatchObject({ membershipType: 'creator', creatorStage: 'provisional' });
    expect(chosen.body.data.payment).toBeNull();
    expect((await choose(token, 'creator')).body.error.code).toBe('SAME_MEMBERSHIP');
    // A full Creator (their first Level 1 conversion, see market tests) who leaves and comes back is full at
    // once. Creator has no monthly price.
    await db.testing.confirmCreator(userId);
    await givePennies(userId, 5000);
    // Explorer is free after graduation, and limited: singles, twins and Level 1, no profit.
    const explorer = await choose(token, 'explorer');
    expect(explorer.body.data).toMatchObject({
      payment: null,
      membership: { membershipType: 'explorer', allowedSeriesLengths: [1, 2, 3], canProfit: false },
    });
    // Switching back to Creator, once a full Creator: nothing charged, every level at once.
    const back = await choose(token, 'creator');
    expect(back.body.data.payment).toBeNull();
    expect(back.body.data.membership).toMatchObject({
      creatorStage: 'full',
      allowedSeriesLengths: [1, 2, 3, 6, 12, 24],
      canProfit: true,
      wallet: { balanceCents: 1000 + 5000 },
    });
    expect(await db.payments.list(userId)).toHaveLength(0);
  });

  test('the old checkout route joins too, with a membership', async () => {
    const { token, userId } = await signedIn({ graduated: true });
    const res = await api().post('/api/v1/membership/checkout').set(bearer(token)).send({ type: 'collector' });
    expect(res.status).toBe(201);
    expect(res.body.data).toMatchObject({ payment: null, membership: { status: 'member' } });
    expect(await db.payments.list(userId)).toHaveLength(0);
  });
});

describe('standing: Creators and Collectors keep their membership by meeting its terms', () => {
  const DAY = 24 * 60 * 60 * 1000;
  const realDemo = env.DEMO_PAYMENTS;
  beforeEach(() => {
    env.DEMO_PAYMENTS = true;
  });
  afterAll(() => {
    env.DEMO_PAYMENTS = realDemo;
  });

  async function memberAs(type) {
    const member = await signedIn({ graduated: true });
    await join(member.token, { type });
    return member;
  }
  // Moves the start of the member's current period back past its end.
  // A Collector's period is a month, a Creator's two: past both.
  const periodOver = (userId) =>
    db.users.update(userId, { membershipTypeSince: new Date(Date.now() - (env.STANDING_PERIOD_DAYS + 1) * DAY) });
  const recordPurchase = (userId) =>
    db.payments.record(userId, 'nft_purchase', { amountCents: 9000, currency: 'USD', provider: 'demo' });

  test('an Explorer completes a Level 1 every 30 days; a new Collector has the whole first period', async () => {
    const explorer = await memberAs('explorer');
    const terms = (await status(explorer.token)).body.data.standing;
    expect(terms).toMatchObject({ required: true, type: 'explorer', met: true, periodDays: 30, countdown: null });
    // In the last 3 days, a countdown; a Level 1 completed starts a new 30 days.
    await db.users.update(explorer.userId, { membershipTypeSince: new Date(Date.now() - 28 * DAY) });
    // The apprenticeship's Level 1 was long before.
    await db.testing.backdateCompletedSeries(explorer.userId, 40);
    expect((await status(explorer.token)).body.data.standing).toMatchObject({ met: true, countdown: 2 });
    const countdowns = require('../src/modules/membership/countdowns');
    expect((await countdowns.remindExplorers()).sent).toBe(1);
    expect((await countdowns.remindExplorers()).sent).toBe(0);
    await db.testing.addCompletedSeries(explorer.userId, 3, 1);
    expect((await status(explorer.token)).body.data.standing).toMatchObject({ met: true, countdown: null });
    // Overdue: shown, but an Explorer stays an Explorer.
    await db.testing.backdateCompletedSeries(explorer.userId, 31);
    await db.users.update(explorer.userId, { membershipTypeSince: new Date(Date.now() - 40 * DAY) });
    expect((await status(explorer.token)).body.data).toMatchObject({ membershipType: 'explorer', standing: { met: false } });

    const collector = await memberAs('collector');
    const res = (await status(collector.token)).body.data;
    expect(res.standing).toMatchObject({ required: true, type: 'collector', met: true, periodDays: env.COLLECTOR_PERIOD_DAYS });
    expect(new Date(res.standing.dueBy).getTime()).toBeGreaterThan(Date.now() + (env.COLLECTOR_PERIOD_DAYS - 1) * DAY);
    expect(new Date(res.standing.dueBy).getTime()).toBeLessThan(Date.now() + (env.COLLECTOR_PERIOD_DAYS + 1) * DAY);
  });

  test('past the month with nothing in the Collectors’ auction, a Collector stays: the deadline waits', async () => {
    const { token, userId } = await memberAs('collector');
    await periodOver(userId);
    const res = (await status(token)).body.data;
    expect(res).toMatchObject({ membershipType: 'collector', standing: { met: true, awaitingListing: true } });
    // The old Collector fee is gone.
    expect((await api().post('/api/v1/membership/collector-fee').set(bearer(token)).send({})).status).toBe(404);
  });

  test('a member NFT bought in the last month keeps a Collector until a month after it', async () => {
    const { token, userId } = await memberAs('collector');
    await recordPurchase(userId);
    await db.testing.backdatePayments(userId, 'nft_purchase', new Date(Date.now() - 10 * DAY));
    await periodOver(userId);
    const res = (await status(token)).body.data;
    expect(res).toMatchObject({ membershipType: 'collector', standing: { met: true, awaitingListing: false } });
    expect(new Date(res.standing.dueBy).getTime()).toBeLessThan(Date.now() + (env.COLLECTOR_PERIOD_DAYS - 9) * DAY);
  });

  describe('a Collector who misses the month', () => {
    const MIN = 100000;
    const { outbox } = require('../src/utils/mailer');
    beforeEach(() => {
      env.COLLECTOR_MIN_WALLET_CENTS = MIN;
    });
    afterEach(() => {
      env.COLLECTOR_MIN_WALLET_CENTS = 0;
    });

    // A Collector holding `pennies` (a new user's 1,000 included).
    async function collectorWith(pennies) {
      const member = await signedIn({ graduated: true });
      await givePennies(member.userId, Math.max(MIN, pennies) - 1000);
      expect((await join(member.token, { type: 'collector' })).status).toBe(201);
      const balance = (await db.users.findById(member.userId)).walletCents;
      if (balance > pennies) await db.pennies.spend(member.userId, balance - pennies, 'message_request').catch(() => {});
      return member;
    }
    // Another member's Level 1 NFT in the Collectors' Dutch auction, starting at `startCents`.
    async function auctioned(startCents, minutesAgo = 0) {
      const { user } = await registerUser({ name: 'Sam Seller' });
      const [nft] = await db.testing.addCompletedSeries(user.id, 3, 1, { converted: true });
      const listedAt = new Date(Date.now() - minutesAgo * 60 * 1000);
      const listing = await db.market.create(
        {
          seriesId: nft.id,
          sellerId: user.id,
          priceCents: 18000,
          startPriceCents: startCents,
          currency: 'PNY',
          collectorsUntil: new Date(listedAt.getTime() + 7 * DAY),
        },
        listedAt,
      );
      return { listing, seriesId: nft.id, sellerId: user.id };
    }

    test('is allocated the oldest NFT they can cover, at its starting price', async () => {
      const dear = await auctioned(80000, 60);
      const cheap = await auctioned(36000, 30);
      const c = await collectorWith(MIN + 50000);
      await periodOver(c.userId);

      const res = (await status(c.token)).body.data;
      // The older one would take them below the minimum: the next one is bought for them.
      expect(res).toMatchObject({
        membershipType: 'collector',
        allocated: { listingId: cheap.listing.id, seriesId: cheap.seriesId, priceCents: 36000 },
        standing: { met: true },
      });
      expect(res.wallet.balanceCents).toBe(MIN + 50000 - 36000);
      expect(new Date(res.standing.dueBy).getTime()).toBeGreaterThan(Date.now() + (env.COLLECTOR_PERIOD_DAYS - 1) * DAY);
      // Now theirs.
      expect(await db.series.findById(c.userId, cheap.seriesId)).toMatchObject({ id: cheap.seriesId });
      expect((await db.market.findOffer(dear.listing.id)).status).toBe('active');
      expect(outbox.some((m) => m.subject === 'Papolona bought you an NFT')).toBe(true);
      // Once: the next look changes nothing.
      expect((await status(c.token)).body.data.allocated).toBeNull();
    });

    test('unable to cover one, forfeits their pennies and returns to Explorer; rejoining needs one NFT bought at once', async () => {
      await auctioned(36000);
      const c = await collectorWith(MIN + 1000);
      await periodOver(c.userId);

      const res = (await status(c.token)).body.data;
      expect(res).toMatchObject({
        membershipType: 'explorer',
        demotedFrom: 'collector',
        forfeitedCents: MIN + 1000,
        collectorLapsed: true,
      });
      expect(res.wallet.balanceCents).toBe(0);
      expect(outbox.some((m) => m.subject === 'Your Collector membership has ended')).toBe(true);

      // Back to Collector: the minimum, and one NFT at its starting price.
      await givePennies(c.userId, MIN);
      const short = await choose(c.token, 'collector');
      expect(short.status).toBe(402);
      expect(short.body.error.details).toMatchObject({ needed: MIN + 36000 });
      await givePennies(c.userId, 36000);
      const back = await choose(c.token, 'collector');
      expect(back.status).toBe(200);
      expect(back.body.data.rejoined).toMatchObject({ priceCents: 36000 });
      expect(back.body.data.membership).toMatchObject({ membershipType: 'collector', collectorLapsed: false });
      expect(back.body.data.membership.wallet.balanceCents).toBe(MIN);
    });

    test('the dispatcher reminds them before the deadline, once, and settles them after it', async () => {
      const { dispatchDue } = require('../src/modules/reminders/reminders.service');
      await auctioned(36000);
      const c = await collectorWith(MIN + 1000);
      await db.users.update(c.userId, { membershipTypeSince: new Date(Date.now() - (env.COLLECTOR_PERIOD_DAYS - 2) * DAY) });
      expect((await dispatchDue()).collectorReminders.sent).toBe(1);
      // Their pennies can't cover one while keeping the minimum: they are told to top up.
      expect(outbox.some((m) => m.subject === 'Top up your pennies to keep Collector')).toBe(true);
      expect((await dispatchDue()).collectorReminders.sent).toBe(0);

      await periodOver(c.userId);
      expect((await dispatchDue()).collectorTerms).toMatchObject({ forfeited: 1 });
      expect((await db.users.findById(c.userId)).membershipType).toBe('explorer');
    });
  });

  test('Creator is free but keeps a minimum balance: joining needs it, and spends stay above it', async () => {
    env.CREATOR_MIN_WALLET_CENTS = 2500;
    const { outbox } = require('../src/utils/mailer');
    try {
      const member = await signedIn({ graduated: true });
      // A new user's 1,000 pennies are not enough.
      const short = await join(member.token, { type: 'creator' });
      expect(short.status).toBe(402);
      expect(short.body.error.details).toMatchObject({ needed: 2500, balance: 1000 });
      await givePennies(member.userId, 2000);
      const joined = await join(member.token, { type: 'creator' });
      expect(joined.status).toBe(201);
      expect(joined.body.data.payment).toBeNull();
      expect(joined.body.data.membership).toMatchObject({ creatorMinWalletCents: 2500, wallet: { balanceCents: 3000 } });
      await expect(db.pennies.spend(member.userId, 501, 'message_request')).rejects.toMatchObject({
        code: 'MINIMUM_BALANCE',
        details: { minimum: 2500, needed: 3001, balance: 3000 },
      });
      // They are told by email too.
      await new Promise((r) => setTimeout(r, 50));
      expect(outbox.some((m) => m.subject === 'Payment refused: your minimum balance')).toBe(true);
      await db.pennies.spend(member.userId, 500, 'message_request');
    } finally {
      env.CREATOR_MIN_WALLET_CENTS = 0;
    }
  });

  describe('the Collector minimum balance', () => {
    const MIN = 100000;
    beforeEach(() => {
      env.COLLECTOR_MIN_WALLET_CENTS = MIN;
    });
    afterEach(() => {
      env.COLLECTOR_MIN_WALLET_CENTS = 0;
    });

    test('Collector has 7 days to fund the minimum; a spend may then not take them below it', async () => {
      const member = await signedIn({ graduated: true });
      // Short: they join, with 7 days to fund it.
      expect((await join(member.token, { type: 'collector' })).status).toBe(201);
      const funding = (await status(member.token)).body.data;
      expect(funding).toMatchObject({ membershipType: 'collector', collectorGrace: { daysLeft: 7 }, standing: { fundDaysLeft: 7, fundCountdown: null } });
      // Within those days the minimum does not hold them yet.
      await db.pennies.spend(member.userId, 10, 'reading');

      await givePennies(member.userId, MIN);
      expect((await status(member.token)).body.data.collectorGrace).toBe(null);
      expect((await db.users.findById(member.userId)).collectorFundBy).toBe(null);
      const balance = (await status(member.token)).body.data.wallet.balanceCents;
      expect((await status(member.token)).body.data.standing).toMatchObject({ minWalletCents: MIN, walletOk: true });

      // Anything that would take them below the minimum is refused, with what to top up to.
      const spent = db.pennies.spend(member.userId, balance - MIN + 1, 'message_request');
      await expect(spent).rejects.toMatchObject({
        status: 402,
        code: 'MINIMUM_BALANCE',
        details: { needed: balance + 1, balance },
      });
      await db.pennies.spend(member.userId, balance - MIN, 'message_request');
    });
  });

  test('a lapsed full Creator is a Creator again by starting a non-practice series with the minimum', async () => {
    env.CREATOR_MIN_WALLET_CENTS = 5000;
    try {
      const startSeries = (token, length) => api().post('/api/v1/series').set(bearer(token)).send({ length });
      const { token, userId } = await signedIn({ graduated: true });
      await givePennies(userId, 5000);
      await join(token, { type: 'creator' });
      await db.testing.confirmCreator(userId);
      await periodOver(userId);
      await db.users.update(userId, { creatorConfirmedAt: new Date(Date.now() - (env.STANDING_PERIOD_DAYS + 1) * DAY) });
      expect((await status(token)).body.data).toMatchObject({ membershipType: 'explorer', creatorLapsed: true });

      // A practice series does not bring them back.
      const single = (await startSeries(token, 1)).body.data.series;
      expect((await status(token)).body.data.membershipType).toBe('explorer');
      await db.series.fail(single.id, new Date());
      // Below the minimum, a Level 1 doesn't either.
      await db.pennies.spend(userId, 2000, 'message_request');
      const short = (await startSeries(token, 3)).body.data.series;
      expect((await status(token)).body.data.membershipType).toBe('explorer');
      await db.series.fail(short.id, new Date());
      // With the minimum, a Level 2 does: a full Creator again, every level open.
      await givePennies(userId, 2000);
      expect((await startSeries(token, 6)).status).toBe(201);
      expect((await status(token)).body.data).toMatchObject({ membershipType: 'creator', creatorStage: 'full', creatorLapsed: false });
    } finally {
      env.CREATOR_MIN_WALLET_CENTS = 0;
    }
  });

  test('a Collector who does not fund the minimum within 7 days returns to Explorer, keeping their pennies', async () => {
    env.COLLECTOR_MIN_WALLET_CENTS = 100000;
    try {
      const { token, userId } = await memberAs('collector');
      const { outbox } = require('../src/utils/mailer');
      const countdown = require('../src/modules/membership/collectorTerms');
      // In the last 3 days, a countdown each day.
      await db.users.update(userId, { collectorFundBy: new Date(Date.now() + 2.5 * DAY) });
      expect((await status(token)).body.data.standing).toMatchObject({ fundCountdown: 3 });
      expect((await countdown.remindFunding()).sent).toBe(1);
      expect((await countdown.remindFunding()).sent).toBe(0);
      expect(outbox.some((m) => m.subject === 'Collector: 3 days left to fund your minimum')).toBe(true);
      // Past it, unfunded: an Explorer, pennies kept.
      await db.users.update(userId, { collectorFundBy: new Date(Date.now() - 1000) });
      const res = (await status(token)).body.data;
      expect(res).toMatchObject({ membershipType: 'explorer', demotedFrom: 'collector', collectorUnfunded: true, wallet: { balanceCents: 1000 } });
      // Still told on the next visit (another screen may have seen the move first).
      expect((await status(token)).body.data).toMatchObject({ demotedFrom: null, collectorUnfunded: true });
    } finally {
      env.COLLECTOR_MIN_WALLET_CENTS = 0;
    }
  });

  test('a Creative Investor keeps 100,000 pennies', async () => {
    env.CREATIVE_INVESTOR_MIN_WALLET_CENTS = 100000;
    try {
      const { token, userId } = await memberAs('explorer');
      await db.users.update(userId, { creativeInvestorUntil: new Date(Date.now() + 30 * DAY) });
      await givePennies(userId, 100000);
      expect((await status(token)).body.data.creativeInvestor).toMatchObject({
        minWalletCents: 100000,
        thresholdCents: 5000000,
        artThresholdCents: 5000000,
      });
      await expect(db.pennies.spend(userId, 1001, 'message_request')).rejects.toMatchObject({
        code: 'MINIMUM_BALANCE',
        details: { minimum: 100000 },
      });
      await db.pennies.spend(userId, 1000, 'message_request');
    } finally {
      env.CREATIVE_INVESTOR_MIN_WALLET_CENTS = 0;
    }
  });

  test('a provisional Creator has no terms; a full Creator who converted nothing in the period returns to Explorer', async () => {
    const { token, userId } = await memberAs('creator');
    await periodOver(userId);
    expect((await status(token)).body.data).toMatchObject({
      membershipType: 'creator',
      creatorStage: 'provisional',
      standing: { required: false },
    });
    await db.testing.confirmCreator(userId);
    expect((await status(token)).body.data.standing).toMatchObject({ required: true, met: true });
    await db.users.update(userId, { creatorConfirmedAt: new Date(Date.now() - (env.STANDING_PERIOD_DAYS + 1) * DAY) });
    const res = (await status(token)).body.data;
    expect(res).toMatchObject({ membershipType: 'explorer', demotedFrom: 'creator' });
  });

  test('Collectors are reminded now and then that they can start creating', async () => {
    const { userId } = await memberAs('collector');
    const { dispatchDue } = require('../src/modules/reminders/reminders.service');
    const { outbox } = require('../src/utils/mailer');
    const sent = () => outbox.filter((m) => m.subject === 'You can start creating too').length;
    const before = sent();
    // Not in their first days as a Collector.
    await dispatchDue();
    expect(sent()).toBe(before);
    // A Collector for a while: once, then not again until COLLECTOR_NUDGE_DAYS have passed.
    await db.users.update(userId, { membershipTypeSince: new Date(Date.now() - (env.COLLECTOR_NUDGE_DAYS + 1) * DAY) });
    await dispatchDue();
    await dispatchDue();
    expect(sent()).toBe(before + 1);
  });

});

describe('donations', () => {
  const realDemo = env.DEMO_PAYMENTS;
  afterAll(() => {
    env.DEMO_PAYMENTS = realDemo;
  });
  const donate = (token, amountCents) =>
    api().post('/api/v1/membership/donation').set(bearer(token)).send({ amountCents });

  test('anyone signed in can give, apprentices too; it shows among their purchases', async () => {
    env.DEMO_PAYMENTS = true;
    expect((await api().post('/api/v1/membership/donation').send({ amountCents: 1000 })).status).toBe(401);
    const { token, userId } = await signedIn();
    expect((await donate(token, 50)).body.error.code).toBe('INVALID_AMOUNT');
    expect((await donate(token, 10000001)).body.error.code).toBe('INVALID_AMOUNT');
    // Real money (demo), not pennies: the wallet is untouched.
    const res = await donate(token, 2500);
    expect(res.status).toBe(201);
    expect(res.body.data.payment).toMatchObject({
      purpose: 'donation',
      amountCents: 2500,
      currency: env.MEMBERSHIP_CURRENCY,
      provider: 'demo',
    });
    expect((await db.users.findById(userId)).walletCents).toBe(1000);
    const purchases = await api().get('/api/v1/users/me/purchases').set(bearer(token));
    expect(purchases.body.data.purchases.map((p) => p.purpose)).toContain('donation');
    expect(await db.payments.list(userId)).toHaveLength(1);
  });

  test('no payments set up: nothing is charged', async () => {
    env.DEMO_PAYMENTS = false;
    const { token } = await signedIn();
    expect((await donate(token, 1000)).status).toBe(503);
  });
});
