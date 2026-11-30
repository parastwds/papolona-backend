const db = require('../src/db');
const push = require('../src/modules/push/push.service');
const { setupDB, resetData, teardownDB, api, registerUser, bearer } = require('./helpers');

beforeAll(() => setupDB('push'));
beforeEach(() => {
  push.outbox.length = 0;
  return resetData();
});
afterAll(teardownDB);

const TOKEN = 'ExponentPushToken[abc123]';

async function person(name) {
  const { tokens, user } = await registerUser({ name });
  return { token: tokens.accessToken, id: user.id };
}
const register = (p, token = TOKEN, platform = 'ios') =>
  api().put('/api/v1/push/token').set(bearer(p.token)).send({ token, platform });

/** Replaces Expo's API for one test: `reply(url, body)` answers each POST. */
function mockExpo(reply) {
  const calls = [];
  const real = push.transport.post;
  push.transport.post = async (url, body) => {
    calls.push({ url, body });
    return reply(url, body);
  };
  push.transport.mocked = true;
  return {
    calls,
    restore: () => {
      push.transport.post = real;
      push.transport.mocked = false;
    },
  };
}

describe('push tokens', () => {
  test('a device saves its Expo push token; signing out removes it', async () => {
    const ada = await person('Ada Lovelace');
    expect((await api().put('/api/v1/push/token').send({ token: TOKEN })).status).toBe(401);
    expect((await register(ada, 'not-a-token')).body.error.code).toBe('INVALID_PUSH_TOKEN');
    expect((await register(ada)).body.data).toEqual({ registered: true });
    expect((await db.push.tokensOf(ada.id)).map((t) => t.token)).toEqual([TOKEN]);
    // Saving again is fine; signing in as someone else on the same device takes the token over.
    await register(ada);
    const grace = await person('Grace Hopper');
    await register(grace);
    expect(await db.push.tokensOf(ada.id)).toEqual([]);
    expect((await db.push.tokensOf(grace.id)).length).toBe(1);
    await api().post('/api/v1/auth/logout').set(bearer(grace.token));
    expect(await db.push.tokensOf(grace.id)).toEqual([]);
  });

  test('push settings by category', async () => {
    const ada = await person('Ada Lovelace');
    const res = await api().get('/api/v1/users/me/settings').set(bearer(ada.token));
    expect(res.body.data.settings.push).toEqual({ readings: true, messages: true, market: true, membership: true });
    const saved = await api().patch('/api/v1/users/me/settings').set(bearer(ada.token)).send({ push: { market: false } });
    expect(saved.body.data.settings.push).toMatchObject({ market: false, messages: true });
  });
});

describe('sending', () => {
  test('sends to the devices of users who have the category on, and keeps the tickets', async () => {
    const ada = await person('Ada Lovelace');
    const grace = await person('Grace Hopper');
    await register(ada, 'ExponentPushToken[ada]');
    await register(grace, 'ExponentPushToken[grace]');
    await db.users.update(grace.id, { settings: { push: { market: false } } });
    const expo = mockExpo((url, body) => ({ data: body.map((_, i) => ({ status: 'ok', id: `ticket-${i}` })) }));
    try {
      const result = await push.send([ada.id, grace.id], {
        category: 'market',
        title: 'Your NFT sold',
        body: 'Your share is in your pennies.',
        data: { screen: 'Listing', params: { id: 'x' } },
      });
      expect(result).toEqual({ sent: 1, failed: 0 });
      expect(expo.calls).toHaveLength(1);
      expect(expo.calls[0].body).toEqual([
        expect.objectContaining({
          to: 'ExponentPushToken[ada]',
          title: 'Your NFT sold',
          channelId: 'market',
          data: { screen: 'Listing', params: { id: 'x' }, category: 'market' },
        }),
      ]);
      // Messages are on for Grace.
      expect((await push.send([grace.id], { category: 'messages', title: 'Hi', body: 'Hello' })).sent).toBe(1);
    } finally {
      expo.restore();
    }
  });

  test('a token Expo no longer knows is dropped, from a ticket or from its receipt', async () => {
    const ada = await person('Ada Lovelace');
    await register(ada, 'ExponentPushToken[gone]');
    let expo = mockExpo(() => ({ data: [{ status: 'error', message: 'gone', details: { error: 'DeviceNotRegistered' } }] }));
    try {
      expect((await push.send([ada.id], { category: 'readings', title: 'T', body: 'B' })).failed).toBe(1);
      expect(await db.push.tokensOf(ada.id)).toEqual([]);
    } finally {
      expo.restore();
    }

    await register(ada, 'ExponentPushToken[later]');
    expo = mockExpo((url, body) =>
      url.endsWith('/send')
        ? { data: [{ status: 'ok', id: 'receipt-1' }] }
        : { data: { 'receipt-1': { status: 'error', details: { error: 'DeviceNotRegistered' } } } },
    );
    try {
      const sentAt = new Date(Date.now() - 20 * 60 * 1000);
      await push.send([ada.id], { category: 'readings', title: 'T', body: 'B' }, sentAt);
      expect(await push.checkReceipts()).toEqual({ checked: 1, removed: 1 });
      expect(expo.calls[1].body).toEqual({ ids: ['receipt-1'] });
      expect(await db.push.tokensOf(ada.id)).toEqual([]);
    } finally {
      expo.restore();
    }
  });

  test('a signed-out device gets nothing', async () => {
    const ada = await person('Ada Lovelace');
    await register(ada);
    await api().post('/api/v1/auth/logout-all').set(bearer(ada.token));
    const expo = mockExpo(() => ({ data: [] }));
    try {
      expect(await push.send([ada.id], { category: 'readings', title: 'T', body: 'B' })).toEqual({ sent: 0, failed: 0 });
      expect(expo.calls).toHaveLength(0);
    } finally {
      expo.restore();
    }
  });
});

describe('what sends a push', () => {
  const pushesTo = (id) => push.outbox.filter((p) => p.userIds.includes(id));

  test('message requests, accepting them and messages', async () => {
    const ada = await person('Ada Lovelace');
    const grace = await person('Grace Hopper');
    const sent = await api().post('/api/v1/dms/requests').set(bearer(ada.token)).send({ userId: grace.id, text: 'Hello!' });
    const threadId = sent.body.data.thread.id;
    expect(pushesTo(grace.id)[0]).toMatchObject({
      category: 'messages',
      title: 'Ada L. sent you a message request',
      body: 'Hello!',
      data: { screen: 'Conversation', params: { threadId } },
    });
    await api().post(`/api/v1/dms/${threadId}/accept`).set(bearer(grace.token));
    expect(pushesTo(ada.id)[0]).toMatchObject({ title: 'Grace H. accepted your message request' });
    await api().post(`/api/v1/dms/${threadId}/messages`).set(bearer(grace.token)).send({ text: 'Hi Ada' });
    expect(pushesTo(ada.id)[1]).toMatchObject({ title: 'Grace H.', body: 'Hi Ada' });
  });

  test('profile access requests and approvals', async () => {
    const ada = await person('Ada Lovelace');
    const grace = await person('Grace Hopper');
    await api().post(`/api/v1/members/${ada.id}/access`).set(bearer(grace.token));
    expect(pushesTo(ada.id)[0]).toMatchObject({ title: 'Grace H. asks to see your readings and NFTs', data: { screen: 'Reminders' } });
    const [req] = (await api().get('/api/v1/members/access-requests').set(bearer(ada.token))).body.data.requests;
    await api().post(`/api/v1/members/access-requests/${req.id}/approve`).set(bearer(ada.token));
    expect(pushesTo(grace.id)[0]).toMatchObject({
      title: 'Ada L. let you see their profile',
      data: { screen: 'MemberProfile', params: { userId: ada.id } },
    });
  });

  test('daily reading reminders reach the phone too', async () => {
    const ada = await person('Ada Lovelace');
    // Due: a time zone, and a reminder time already past today.
    await db.users.update(ada.id, { profile: { timezone: 'UTC' }, settings: { reminderTime: '00:00' } });
    const { dispatchDue } = require('../src/modules/reminders/reminders.service');
    await dispatchDue();
    expect(pushesTo(ada.id).find((p) => p.title === 'Your reading is waiting')).toMatchObject({
      category: 'readings',
      data: { screen: 'Journal' },
    });
  });
});
