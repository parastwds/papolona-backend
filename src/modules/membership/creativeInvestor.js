const env = require('../../config/env');

/**
 * Creative Investor: the fourth membership (the client first called it Universal). It is earned, not
 * chosen: a member who gives at least CREATIVE_INVESTOR_CENTS to Papolona within 12 months (counted here),
 * or buys Mark Dolamore original art (an Enigma Prism original, say) worth as much (confirmed and granted
 * by the Papolona team), is a Creative Investor for CREATIVE_INVESTOR_MONTHS. One person per company or
 * institution: its CEO, founder or chair.
 *
 * While it lasts they can do everything every other membership can: read at every level, convert and sell
 * NFTs, offer their own art as editions, bid in the Collectors' auctions, buy and make offers; with no
 * monthly fee, no provisional stage and no two-monthly terms. And they have priority for collaborating
 * with Papolona (a company or an institution running the Papolona experiment, say). Their membership
 * underneath stays as it was and returns when the status ends.
 *
 * This module has no dependencies on other services, so every service can use it.
 */

/** Whether the user is a Creative Investor at `now`. */
const isCreativeInvestor = (user, now = new Date()) =>
  !!user &&
  user.status === 'member' &&
  !!user.creativeInvestorUntil &&
  new Date(user.creativeInvestorUntil) > now;

/** When a status earned at `from` ends: CREATIVE_INVESTOR_MONTHS later. */
const untilFrom = (from) => {
  const until = new Date(from);
  until.setUTCMonth(until.getUTCMonth() + env.CREATIVE_INVESTOR_MONTHS);
  return until;
};

module.exports = { isCreativeInvestor, untilFrom };
