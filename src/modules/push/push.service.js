const env = require('../../config/env');
const db = require('../../db');
const ApiError = require('../../utils/ApiError');
const logger = require('../../utils/logger');

/**
 * Push notifications through Expo's push service (https://docs.expo.dev/push-notifications/sending-notifications/),
 * called over HTTPS directly: POST /push/send takes up to 100 messages, POST /push/getReceipts up to 1000
 * ticket ids. A 429 or 5xx is retried with backoff; a 4xx is not. Each "ok" ticket is kept and its receipt
 * checked about 15 minutes later; a DeviceNotRegistered token (the app was uninstalled) is dropped at once
 * from a ticket, or from its receipt.
 *
 * Every push has a category the user can turn off in their settings (readings, messages, market,
 * membership), and carries { screen, params } in its data: the app opens that screen when it is tapped.
 * Pushes never hold up a request: notify() sends in the background and only logs a failure. In tests
 * nothing is sent; pushes go to `outbox`.
 */

const SEND_URL = 'https://exp.host/--/api/v2/push/send';
const RECEIPTS_URL = 'https://exp.host/--/api/v2/push/getReceipts';
const CATEGORIES = ['readings', 'messages', 'market', 'membership'];
const SEND_CHUNK = 100;
const RECEIPT_CHUNK = 1000;
const RECEIPT_DELAY_MS = 15 * 60 * 1000;
const MAX_TRIES = 3;

// Tests read pushes here instead of sending them.
const outbox = [];

const isExpoPushToken = (token) =>
  typeof token === 'string' && /^(ExponentPushToken|ExpoPushToken)\[[^\]]+\]$/.test(token);

const chunk = (list, size) => {
  const out = [];
  for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size));
  return out;
};

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** The HTTP call, on an object so tests can replace it. */
const transport = {
  async post(url, body) {
    for (let attempt = 1; ; attempt += 1) {
      let response;
      try {
        response = await fetch(url, {
          method: 'POST',
          headers: {
            accept: 'application/json',
            'accept-encoding': 'gzip, deflate',
            'content-type': 'application/json',
            ...(env.EXPO_ACCESS_TOKEN ? { authorization: `Bearer ${env.EXPO_ACCESS_TOKEN}` } : {}),
          },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(10000),
        });
      } catch (err) {
        if (attempt >= MAX_TRIES) throw err;
        await sleep(500 * 2 ** attempt);
        continue;
      }
      if ((response.status === 429 || response.status >= 500) && attempt < MAX_TRIES) {
        await sleep(500 * 2 ** attempt);
        continue;
      }
      const payload = await response.json().catch(() => null);
      if (!response.ok) {
        throw new Error(`Expo push ${response.status}: ${JSON.stringify(payload?.errors ?? payload)}`);
      }
      return payload;
    }
  },
};

/**
 * Sends `push` ({ title, body, data, category, badge?, sound? }) to every device of these users that has
 * its category on. Resolves to { sent, failed }.
 */
async function send(userIds, push, now = new Date()) {
  const ids = [...new Set(userIds.filter(Boolean))];
  if (!ids.length) return { sent: 0, failed: 0 };
  if (!CATEGORIES.includes(push.category)) throw new Error(`Unknown push category: ${push.category}`);
  const recipients = (await db.push.recipients(ids, push.category, now)).filter((r) => isExpoPushToken(r.token));
  if (!recipients.length) return { sent: 0, failed: 0 };

  const messages = recipients.map((r) => ({
    to: r.token,
    title: push.title,
    body: push.body,
    data: { ...(push.data ?? {}), category: push.category },
    sound: push.sound ?? 'default',
    priority: 'high',
    channelId: push.category,
    ...(push.badge !== undefined ? { badge: push.badge } : {}),
  }));
  const tickets = [];
  const gone = [];
  let failed = 0;
  for (const part of chunk(messages, SEND_CHUNK)) {
    const result = await transport.post(SEND_URL, part);
    (result?.data ?? []).forEach((ticket, i) => {
      const token = part[i].to;
      if (ticket.status === 'ok') {
        tickets.push({ id: ticket.id, token });
      } else {
        failed += 1;
        if (ticket.details?.error === 'DeviceNotRegistered') gone.push(token);
        else logger.error(`Push to ${token} failed`, ticket.message);
      }
    });
  }
  await db.push.saveTickets(tickets, now);
  await db.push.removeTokens(gone);
  return { sent: tickets.length, failed };
}

/**
 * Sends a push in the background: never throws, never holds up the caller. In tests, records it in
 * `outbox` (with the users it was for) and sends nothing.
 */
function notify(userIds, push) {
  const ids = (Array.isArray(userIds) ? userIds : [userIds]).filter(Boolean);
  if (!ids.length) return;
  if (env.NODE_ENV === 'test') {
    outbox.push({ userIds: ids, ...push });
    return;
  }
  send(ids, push).catch((err) => logger.error(`Push "${push.title}" failed`, err.message));
}

/**
 * Checks the receipts of tickets sent about 15 minutes ago: tokens whose app was uninstalled are
 * dropped. Run by the dispatcher every minute. Resolves to { checked, removed }.
 */
async function checkReceipts(now = new Date()) {
  if (env.NODE_ENV === 'test' && !transport.mocked) return { checked: 0, removed: 0 };
  const due = await db.push.dueTickets(new Date(now.getTime() - RECEIPT_DELAY_MS));
  if (!due.length) return { checked: 0, removed: 0 };
  const tokenOf = Object.fromEntries(due.map((t) => [t.id, t.token]));
  const gone = [];
  const done = [];
  for (const ids of chunk(Object.keys(tokenOf), RECEIPT_CHUNK)) {
    const result = await transport.post(RECEIPTS_URL, { ids });
    const receipts = result?.data ?? {};
    for (const id of ids) {
      const receipt = receipts[id];
      // A receipt not ready yet is asked again next time; Expo keeps them for 24 hours.
      if (!receipt) continue;
      done.push(id);
      if (receipt.status === 'error') {
        if (receipt.details?.error === 'DeviceNotRegistered') gone.push(tokenOf[id]);
        else logger.error(`Push receipt ${id}: ${receipt.details?.error ?? receipt.message}`);
      }
    }
  }
  await db.push.removeTokens([...new Set(gone)]);
  await db.push.removeTickets(done);
  // Past Expo's 24-hour window no receipt will come: let those tickets go.
  const expired = await db.push.dueTickets(new Date(now.getTime() - 24 * 60 * 60 * 1000));
  await db.push.removeTickets(expired.map((t) => t.id));
  return { checked: done.length, removed: gone.length };
}

/** Saves this device's Expo push token for the signed-in session. Resolves to { registered }. */
async function register(user, sessionId, { token, platform }) {
  if (!isExpoPushToken(token)) throw ApiError.badRequest('INVALID_PUSH_TOKEN', 'That is not an Expo push token.');
  await db.push.saveToken({ userId: user.id, sessionId, token, platform: platform ?? null });
  return { registered: true };
}

/** Forgets this device's token (signing out, or push turned off on it). */
async function unregister(user, token) {
  await db.push.removeToken(user.id, token);
  return { registered: false };
}

module.exports = { send, notify, checkReceipts, register, unregister, isExpoPushToken, transport, outbox, CATEGORIES };
