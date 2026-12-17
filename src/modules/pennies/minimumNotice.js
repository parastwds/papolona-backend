const db = require('../../db');
const logger = require('../../utils/logger');
const { sendMail } = require('../../utils/mailer');
const push = require('../push/push.service');

/**
 * A payment refused because it would take a member below their membership's minimum balance (see
 * pennies.spendIn): they are told by email and push, besides the refusal in the app. At most once every
 * THROTTLE_MS per member, so repeated taps send one email.
 */

const THROTTLE_MS = 10 * 60 * 1000;
const lastSent = new Map();
const pennies = (n) => `${n.toLocaleString('en-US')} pennies`;

/** Sends the notice without waiting; failures are logged. */
function send(userId, { type, minimum, needed, balance }, now = Date.now()) {
  const last = lastSent.get(userId);
  if (last && now - last < THROTTLE_MS) return;
  lastSent.set(userId, now);
  (async () => {
    const user = await db.users.findById(userId);
    if (!user) return;
    const body = `A payment was refused: as a ${type} you keep at least ${pennies(minimum)}, and it would have taken your balance (${pennies(balance)}) below that. Top up to ${pennies(needed)} to make it.`;
    push.notify(userId, { category: 'membership', title: 'Payment refused: minimum balance', body, data: { screen: 'Wallet' } });
    await sendMail({
      to: user.email,
      subject: 'Payment refused: your minimum balance',
      text: [`Hello ${user.name || 'there'},`, '', body, '', 'Papolona'].join('\n'),
    });
  })().catch((err) => logger.error(`Minimum balance notice for ${userId} failed`, err.message));
}

module.exports = { send };
