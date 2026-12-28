const { isCreativeInvestor } = require('../membership/creativeInvestor');

// The membership a series was made under, as its reference code. AP: made during the apprenticeship; it
// takes its maker's own code as it becomes an NFT. CI: made as a Creative Investor.
const REF_CODES = { explorer: 'EX', creator: 'CR', collector: 'CO' };

const refCodeFor = (user, now = new Date()) =>
  user.status === 'probation' ? 'AP' : isCreativeInvestor(user, now) ? 'CI' : REF_CODES[user.membershipType] ?? 'ME';

module.exports = { refCodeFor };
