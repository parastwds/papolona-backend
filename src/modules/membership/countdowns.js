const env = require('../../config/env');
const db = require('../../db');
const logger = require('../../utils/logger');
const { sendMail } = require('../../utils/mailer');
const push = require('../push/push.service');
const { isCreativeInvestor } = require('./creativeInvestor');

/**
 * The terms' reminders the dispatcher sends (see reminders.dispatchDue):
 * - Explorers: each of the last TERMS_COUNTDOWN_DAYS days before their Level 1 is due, how many are left.
 * - Apprentices: Singles and Twins not done within APPRENTICE_DAYS start again from zero (series.apprenticeship
 *   does it, and tells them); after APPRENTICE_INACTIVE_DAYS without a reading, they are advised once to
 *   start again.
 * Collectors' own reminders are in collectorTerms.js.
 */

const DAY = 24 * 60 * 60 * 1000;
// Each countdown day is told once: not again within this long.
const ONCE_A_DAY = 20 * 60 * 60 * 1000;
const formatDay = (date) =>
  new Intl.DateTimeFormat('en-GB', { dateStyle: 'long', timeZone: 'UTC' }).format(new Date(date));
const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

async function tell(user, { title, body, subject, screen = 'Membership' }, result) {
  push.notify(user.id, { category: 'membership', title, body, data: { screen } });
  try {
    await sendMail({ to: user.email, subject: subject ?? title, text: [`Hello ${user.name || 'there'},`, '', body, '', 'Papolona'].join('\n') });
    result.sent += 1;
  } catch (err) {
    result.failed += 1;
    logger.error(`Terms reminder for ${user.id} failed`, err.message);
  }
}

/** Explorers in the last days before their Level 1 is due. Resolves to { sent, failed }. */
async function remindExplorers(now = new Date()) {
  const standing = require('./standing');
  const result = { sent: 0, failed: 0 };
  for (const user of await db.users.membersOfType('explorer')) {
    if (isCreativeInvestor(user, now)) continue;
    if (user.explorerRemindedAt && now.getTime() - new Date(user.explorerRemindedAt).getTime() < ONCE_A_DAY) continue;
    const terms = await standing.standing(user, now);
    if (!terms.required || terms.countdown === null) continue;
    await db.users.update(user.id, { explorerRemindedAt: now });
    const left = terms.countdown;
    await tell(
      user,
      {
        title: `Explorer: ${plural(left, 'day')} left`,
        body: `As an Explorer you complete a Level 1 series at least once every ${env.EXPLORER_PERIOD_DAYS} days. Complete one by ${formatDay(terms.dueBy)}: ${plural(left, 'day')} left.`,
        subject: `${plural(left, 'day')} left to complete your Level 1`,
        screen: 'Home',
      },
      result,
    );
  }
  return result;
}

/**
 * Apprentices: restarts the ones past their APPRENTICE_DAYS (told by series.apprenticeship), and advises
 * the ones inactive for APPRENTICE_INACTIVE_DAYS to start again, once each time. Resolves to
 * { sent, failed, restarted }.
 */
async function checkApprentices(now = new Date()) {
  const series = require('../series/series.service');
  const result = { sent: 0, failed: 0, restarted: 0 };
  for (const { user, lastDrawAt } of await db.users.apprenticesWithLastDraw()) {
    try {
      // Restarted just now: that is a new start, not inactivity.
      if ((await series.apprenticeship(user, now)).restarted) {
        result.restarted += 1;
        continue;
      }
    } catch (err) {
      logger.error(`Apprenticeship check for ${user.id} failed`, err.message);
    }
    const lastActiveAt = series.lastApprenticeActivity(user, lastDrawAt, now);
    if (now.getTime() - lastActiveAt.getTime() < env.APPRENTICE_INACTIVE_DAYS * DAY) continue;
    // Advised once for this inactive spell.
    if (user.apprenticeInactiveRemindedAt && new Date(user.apprenticeInactiveRemindedAt) > lastActiveAt) continue;
    await db.users.update(user.id, { apprenticeInactiveRemindedAt: now });
    await tell(
      user,
      {
        title: 'Start your apprenticeship again?',
        body: `You have not made a reading in ${env.APPRENTICE_INACTIVE_DAYS} days. We advise returning to the start of your apprenticeship: open Papolona and choose Start again on Home.`,
        subject: 'Return to the start of your Papolona apprenticeship',
        screen: 'Home',
      },
      result,
    );
  }
  return result;
}

module.exports = { remindExplorers, checkApprentices };
