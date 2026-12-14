/**
 * Demo data for the client: one account at each tier, each filled with realistic sample data so every
 * screen has something to try, in the database in DATABASE_URL.
 *
 *   Apprentice  "Ada Apprentice"  apprentice@papolona.test  Apprentice123
 *     19 days in: all 10 Singles and 3 of 10 Twins done, one Single and one Twin failed on the way, with
 *     journal notes and ratings.
 *   Explorer    "Eli Explorer"    explorer@papolona.test    Explorer123
 *     Apprenticeship done; a Single, a Twin and a protected Triple; one NFT bought on the marketplace;
 *     a message request and a profile request sent to Kai.
 *   Collector   "Cora Collector"  collector2@papolona.test  Collector123
 *     No readings of her own since joining; one NFT bought, a bid in Kai's auction, an offer on Kai's NFT,
 *     an edition of Kai's art, a request to adopt Kai's open series, and a chat with Kai.
 *   Creator     "Kai Creator"     creator@papolona.test     Creator123
 *     Full Creator and active member: an NFT kept, an NFT in the Collectors' auction, a series open to
 *     adoption, a protected series, two artworks for editions, the Sensitisation Package ordered.
 *
 * Every account also has a profile (bio, country, time zone), billing details, journal notes and two
 * reminders.
 *
 *   node scripts/seed-client-demo.js
 *
 * Re-running deletes and recreates the four accounts (and anything they made), so it always starts from
 * the same state. Other members are untouched, except that Eli and Cora each buy one NFT another member
 * has open on the marketplace. No email is sent. Refuses to run in production.
 */

process.env.SMTP_HOST = '';
process.env.BREVO_API_KEY = '';
process.env.RATE_LIMIT_ENABLED = 'false';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const request = require('supertest');
const { and, eq, lt, inArray, notInArray, desc } = require('drizzle-orm');
const env = require('../src/config/env');
const db = require('../src/db');
const { db: drizzle } = require('../src/db/postgres/connection');
const S = require('../src/db/postgres/schema');
const { createApp } = require('../src/app');
const storage = require('../src/utils/storage');
const series = require('../src/modules/series/series.service');
const market = require('../src/modules/market/market.service');
const offers = require('../src/modules/offers/offers.service');
const art = require('../src/modules/art/art.service');
const dms = require('../src/modules/dms/dms.service');
const members = require('../src/modules/members/members.service');
const billing = require('../src/modules/billing/billing.service');
const reminders = require('../src/modules/reminders/reminders.service');
const membership = require('../src/modules/membership/membership.service');
const adoption = require('../src/modules/adoption/adoption.service');

const MIN = 60 * 1000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const NOW = Date.now();
const daysAgo = (d, hour = 9) => {
  const t = new Date(NOW - d * DAY);
  t.setHours(hour, 0, 0, 0);
  return t;
};
const ARTWORK_DIR = path.join(__dirname, '../../papolona-app/assets/collection/butterflies');

const ACCOUNTS = {
  apprentice: {
    name: 'Ada Apprentice', email: 'apprentice@papolona.test', password: 'Apprentice123', phone: '+919000007721',
    bio: 'Illustrator in London, three weeks into the Papolona apprenticeship.',
    country: 'GB', timezone: 'Europe/London',
    address: { addressLine1: '14 Rosebery Avenue', city: 'London', postcode: 'EC1R 4SX', country: 'United Kingdom' },
  },
  explorer: {
    name: 'Eli Explorer', email: 'explorer@papolona.test', password: 'Explorer123', phone: '+919000007722',
    bio: 'Software engineer in Pune. I read most mornings before work.',
    country: 'IN', timezone: 'Asia/Kolkata',
    address: { addressLine1: '22 Koregaon Park Road', city: 'Pune', postcode: '411001', country: 'India' },
  },
  collector: {
    name: 'Cora Collector', email: 'collector2@papolona.test', password: 'Collector123', phone: '+919000007723',
    bio: 'Gallery owner in Lyon. I collect emblems from the Hexa level up.',
    country: 'FR', timezone: 'Europe/Paris',
    address: { addressLine1: '8 Rue Mercière', city: 'Lyon', postcode: '69002', country: 'France' },
  },
  creator: {
    name: 'Kai Creator', email: 'creator@papolona.test', password: 'Creator123', phone: '+919000007724',
    bio: 'Painter in Brooklyn. Butterflies, wings and the light between them.',
    country: 'US', timezone: 'America/New_York',
    address: { addressLine1: '310 Bedford Avenue', city: 'Brooklyn', postcode: '11249', country: 'United States' },
  },
};

const ANSWERS = [
  { questionKey: 'role', optionKey: 'artist' },
  { questionKey: 'goal', optionKeys: ['sell_nfts'] },
  { questionKey: 'outcome', optionKey: 'revenue' },
  { questionKey: 'timeline', optionKey: '1_3_months' },
  { questionKey: 'resources', optionKeys: ['portfolio', 'audience'] },
  { questionKey: 'engagement', optionKey: 'guided' },
  { questionKey: 'risk', optionKey: 'balanced' },
  { questionKey: 'project', optionKey: 'yes' },
];

// [question, clue, [[part, meaning]...], what it answers]
const READINGS = [
  ['What should I focus on this week?', 'SLOWEA', [['SLOW', 'slowing down'], ['EA', 'earth, being grounded']], 'slow down and stay grounded in small daily tasks'],
  ['How can I be more patient with my family?', 'KINRES', [['KIN', 'family'], ['RES', 'rest, a pause']], 'pause before I answer the people closest to me'],
  ['Where is my creative energy going?', 'ARTFLO', [['ART', 'my art'], ['FLO', 'flow']], 'my energy wants to go back into making, not planning'],
  ['Should I take the new job offer?', 'GOLEAP', [['GO', 'go ahead'], ['LEAP', 'a leap']], 'it is a leap worth taking'],
  ['What is keeping me awake at night?', 'MINDOF', [['MIND', 'a busy mind'], ['OF', 'switching off']], 'I need a way to switch my mind off before bed'],
  ['How do I start the conversation I keep avoiding?', 'TALKIN', [['TALK', 'speaking'], ['IN', 'from within']], 'speak from how I feel, not from what I rehearsed'],
  ['What do I need to let go of?', 'OLDGON', [['OLD', 'the old'], ['GON', 'gone']], 'old habits are already gone, I only need to accept it'],
  ['How can I bring more joy into my days?', 'PLAYUP', [['PLAY', 'play'], ['UP', 'lifting up']], 'make room for play and my mood lifts'],
  ['What is my next step with the project?', 'PLANIT', [['PLAN', 'a plan'], ['IT', 'the work itself']], 'write the plan, then do the work itself'],
  ['Where should I travel next?', 'SEAWAY', [['SEA', 'the sea'], ['WAY', 'a path']], 'my next trip should follow the coast'],
  ['How do I deal with self-doubt?', 'IAMOKE', [['IAM', 'I am'], ['OKE', 'okay']], 'remind myself that I am okay as I am'],
  ['What does my body need right now?', 'WALKSU', [['WALK', 'walking'], ['SU', 'sun']], 'walks in the sun'],
  ['How can I support my friend?', 'HEARYO', [['HEAR', 'listening'], ['YO', 'you']], 'just listen to them'],
  ['What will help me save money?', 'KEEPCO', [['KEEP', 'keeping'], ['CO', 'coins']], 'keep small amounts aside every week'],
];
const FEEDBACK = [
  'You split the clue into clear parts and tied them to your question.',
  'A clean split, and the meaning answers what you asked.',
  'Both parts are read well and joined into one message.',
  'Good: the parts are distinct and the conclusion follows from them.',
];
const FAIL_FEEDBACK = 'The parts are there, but the interpretation does not answer your question. Tie them to what you asked.';
const NOTES = [
  'Woke up early and sat with the question before opening the app.',
  'Long day. The clue from this morning kept coming back while I worked.',
  'Wrote three pages before breakfast. Calmer than yesterday.',
  'Talked to my sister about the reading. She laughed, then agreed.',
  'Walked by the river at lunch. Noticed how much I rush everything.',
  'Not sure about today\'s split. Will look at it again tonight.',
  'Small win: finished the sketch I had left for two weeks.',
  'Felt the meaning of yesterday\'s clue only this evening.',
  'Slept badly. Kept the question simple today.',
  'Grateful for a quiet morning and a good coffee.',
];

let readingIndex = 0;
const nextTemplate = () => READINGS[readingIndex++ % READINGS.length];

async function createAccount(app, { name, email, password, phone }) {
  const existing = await db.users.findByEmail(email);
  if (existing) await db.users.remove(existing.id);
  const questionnaire = await request(app).get('/api/v1/onboarding/questionnaire');
  const version = questionnaire.body?.data?.version ?? 3;
  const submission = await request(app).post('/api/v1/onboarding/questionnaire/submit').send({ version, answers: ANSWERS });
  if (submission.status >= 300) throw new Error(`questionnaire failed: ${JSON.stringify(submission.body)}`);
  const res = await request(app)
    .post('/api/v1/auth/register')
    .send({ name, email, password, phone, questionnaireSubmissionId: submission.body.data.submissionId });
  if (res.status !== 201) throw new Error(`register failed for ${email}: ${JSON.stringify(res.body)}`);
  return res.body.data.user.id;
}

/** One judged reading at `at`, rated by the reader; in `seriesId` if given. Resolves to the draw. */
async function reading(userId, at, { verdict = 'pass', seriesId = null } = {}) {
  const [question, clue, parts, answer] = nextTemplate();
  const draw = await db.clueDraws.create({
    userId, clue, question, generatedAt: at, nextAvailableAt: new Date(at.getTime() + DAY), seriesId,
  });
  const judgedAt = new Date(at.getTime() + 15 * MIN);
  await db.clueDraws.saveJudgement(userId, draw.id, {
    attempt: 1,
    text: `${parts.map(([p, m]) => `${p} is ${m}`).join(', ')}. Together they answer my question: ${answer}.`,
    source: 'text',
    verdict,
    parts: parts.map(([part, meaning]) => ({ part, meaning })),
    feedback: verdict === 'pass' ? FEEDBACK[readingIndex % FEEDBACK.length] : FAIL_FEEDBACK,
    eeriness: 5 + (readingIndex % 4),
    satisfaction: verdict === 'pass' ? 6 + (readingIndex % 4) : 3,
    model: 'client-demo-seed',
    judgedAt,
  });
  await drizzle()
    .update(S.clueDraws)
    .set({ userSatisfaction: verdict === 'pass' ? 6 + 2 * (readingIndex % 3) : 4, ratedAt: new Date(judgedAt.getTime() + MIN) })
    .where(eq(S.clueDraws.id, draw.id));
  return { ...draw, judgedAt };
}

/** A journal note written `minutesBefore` a reading, sealed with it. */
async function note(userId, draw, text, minutesBefore = 40) {
  await drizzle().insert(S.journalEntries).values({
    userId,
    text,
    source: 'text',
    clientId: crypto.randomUUID(),
    clueDrawId: draw.id,
    createdAt: new Date(draw.generatedAt.getTime() - minutesBefore * MIN),
  });
}

/**
 * The apprenticeship as the app runs it, one reading a day from `fromDaysAgo` down to `toDaysAgo`, a note
 * on some days: Singles, then Twins (APPRENTICE_SINGLES, APPRENTICE_TWINS), each started as its first clue
 * is drawn. Readings on `fails` days fail, and fail the Single or Twin they are in. Readings after it is
 * complete stand alone.
 */
async function apprenticeship(userId, fromDaysAgo, toDaysAgo, { fails = [] } = {}) {
  let n = 0;
  const done = { 1: 0, 2: 0 };
  let current = null;
  for (let d = fromDaysAgo; d >= toDaysAgo; d -= 1) {
    if (!current) {
      const length =
        done[1] < env.APPRENTICE_SINGLES ? 1 : done[2] < env.APPRENTICE_TWINS ? 2 : null;
      if (length) current = await newSeries(userId, length, daysAgo(d, 7), 'AP');
    }
    const verdict = fails.includes(d) ? 'fail' : 'pass';
    const draw = await reading(userId, daysAgo(d, 8), { verdict, seriesId: current?.id ?? null });
    if (n % 2 === 0) await note(userId, draw, NOTES[n % NOTES.length]);
    n += 1;
    if (!current) continue;
    if (verdict === 'fail') {
      await db.series.fail(current.id, draw.judgedAt);
      current = null;
    } else {
      const { series: after } = await db.series.revealNext(current.id, draw.id, draw.judgedAt);
      if (after.status === 'completed') {
        done[after.length] += 1;
        current = null;
      }
    }
  }
}

/** A new active series of `length`, started at `startedAt`. */
function newSeries(userId, length, startedAt, refCode) {
  const option = series.OPTIONS.find((o) => o.length === length);
  return db.series.create(userId, {
    length,
    rows: option.rows,
    cols: option.cols,
    rarity: option.rarity,
    artworkKey: series.ARTWORK_KEYS[Math.floor(Math.random() * series.ARTWORK_KEYS.length)],
    revealOrder: series.shuffledTiles(length),
    startedAt,
    refCode,
    deadlineAt: new Date(startedAt.getTime() + 12 * HOUR),
  });
}

/** A series of `length` passed readings, one a day, the last on `completedDaysAgo`. Resolves to its id. */
async function completedSeries(userId, length, completedDaysAgo, refCode) {
  const firstDay = completedDaysAgo + length - 1;
  const s = await newSeries(userId, length, daysAgo(firstDay, 7), refCode);
  for (let i = 0; i < length; i += 1) {
    const draw = await reading(userId, daysAgo(firstDay - i, 8), { seriesId: s.id });
    if (i === 0) await note(userId, draw, NOTES[(length + i) % NOTES.length]);
    await db.series.revealNext(s.id, draw.id, draw.judgedAt);
  }
  return s.id;
}

/** Converts a completed series into an NFT `daysAgoAt`, crediting its fee first so the wallet is unchanged. */
async function convert(userId, seriesId, length, at) {
  const price = series.conversionPrice(length).amountCents;
  await db.users.addToWallet(userId, price);
  await db.series.convert(userId, seriesId, 'keep', { price }, at);
}

async function profileAndExtras(id, account) {
  await drizzle()
    .update(S.users)
    .set({ profileBio: account.bio, profileCountry: account.country, profileTimezone: account.timezone })
    .where(eq(S.users.id, id));
  const user = await db.users.findById(id);
  await billing.save(user, {
    fullName: account.name, email: account.email, phone: account.phone, addressLine2: '', ...account.address,
  });
  await reminders.create(id, {
    title: 'Morning reading',
    note: 'Ask one question before checking messages.',
    remindAt: new Date(NOW + DAY),
    repeat: 'daily',
    timeZone: account.timezone,
  });
  await reminders.create(id, {
    title: 'Review the week in my journal',
    note: '',
    remindAt: new Date(NOW + 3 * DAY),
    repeat: 'weekly',
    timeZone: account.timezone,
  });
}

/** Steps that involve other members: logged, so one failing does not stop the rest. */
async function step(label, fn) {
  try {
    const result = await fn();
    console.log(`  ok   ${label}`);
    return result;
  } catch (err) {
    console.log(`  FAIL ${label}: ${err.code ?? ''} ${err.message}`);
    return null;
  }
}

const fresh = (id) => db.users.findById(id);

async function main() {
  if (env.NODE_ENV === 'production') throw new Error('Refusing to create demo accounts in production.');
  await db.connect(env.DATABASE_URL);
  const app = createApp();
  const ids = {};

  // Kai Creator: joined 76 days ago, member 45 days ago, a full Creator since his first conversion.
  ids.creator = await createAccount(app, ACCOUNTS.creator);
  await db.users.setCreatedAt(ids.creator, daysAgo(76));
  await apprenticeship(ids.creator, 75, 46);
  await drizzle()
    .update(S.users)
    .set({ status: 'member', memberSince: daysAgo(45), membershipType: 'creator', membershipTypeSince: daysAgo(45) })
    .where(eq(S.users.id, ids.creator));
  const kaiKept = await completedSeries(ids.creator, 3, 41, 'CR');
  await convert(ids.creator, kaiKept, 3, daysAgo(40, 12));
  await drizzle().update(S.users).set({ creatorConfirmedAt: daysAgo(40, 12) }).where(eq(S.users.id, ids.creator));
  const kaiOpen = await completedSeries(ids.creator, 3, 36, 'CR');
  const kaiHexa = await completedSeries(ids.creator, 6, 12, 'CR');
  await convert(ids.creator, kaiHexa, 6, daysAgo(11, 12));
  const kaiProtected = await completedSeries(ids.creator, 3, 3, 'CR');
  await profileAndExtras(ids.creator, ACCOUNTS.creator);
  await db.users.addToWallet(ids.creator, 19000);

  // Eli Explorer: joined 52 days ago, member 21 days ago.
  ids.explorer = await createAccount(app, ACCOUNTS.explorer);
  await db.users.setCreatedAt(ids.explorer, daysAgo(52));
  await apprenticeship(ids.explorer, 51, 22);
  await db.users.promoteToMember(ids.explorer, daysAgo(21), 'explorer');
  await completedSeries(ids.explorer, 1, 19, 'EX');
  await completedSeries(ids.explorer, 2, 16, 'EX');
  await completedSeries(ids.explorer, 3, 9, 'EX');
  await profileAndExtras(ids.explorer, ACCOUNTS.explorer);
  await db.users.addToWallet(ids.explorer, 20000);

  // Cora Collector: joined 47 days ago, member 15 days ago; readings only from her apprenticeship.
  ids.collector = await createAccount(app, ACCOUNTS.collector);
  await db.users.setCreatedAt(ids.collector, daysAgo(47));
  await apprenticeship(ids.collector, 46, 17);
  await db.users.promoteToMember(ids.collector, daysAgo(15), 'collector');
  await profileAndExtras(ids.collector, ACCOUNTS.collector);
  await db.users.addToWallet(ids.collector, 65000);

  // Ada Apprentice: joined 20 days ago, partway through the apprenticeship.
  ids.apprentice = await createAccount(app, ACCOUNTS.apprentice);
  await db.users.setCreatedAt(ids.apprentice, daysAgo(20));
  await apprenticeship(ids.apprentice, 19, 1, { fails: [12, 5] });
  await profileAndExtras(ids.apprentice, ACCOUNTS.apprentice);

  console.log('Between members:');
  const kai = await fresh(ids.creator);
  await step('Kai orders the Sensitisation Package', async () =>
    membership.orderStone(kai, { recipientName: kai.name, addressLine2: '', ...ACCOUNTS.creator.address }));
  const hexaListing = await step('Kai puts his Hexa in the Collectors\' auction', () =>
    db.market.create(
      {
        seriesId: kaiHexa,
        sellerId: ids.creator,
        priceCents: series.conversionPrice(6).amountCents,
        currency: 'PNY',
        collectorsUntil: new Date(daysAgo(11, 12).getTime() + env.AUCTION_COLLECTOR_DAYS * DAY),
      },
      daysAgo(11, 12),
    ));
  const artworks = [];
  for (const [file, title, description, editionSize, priceCents] of [
    ['butterfly_04.png', 'Ember Wing', 'Oil on linen, 40 × 50 cm. The first warm evening of the year.', 10, 2000],
    ['butterfly_09.png', 'Night Garden', 'Ink and gouache. Painted from memory after a night walk.', 25, 1500],
  ]) {
    const created = await step(`Kai offers "${title}" as editions`, async () => {
      const buffer = fs.readFileSync(path.join(ARTWORK_DIR, file));
      const image = await storage.saveArtwork(buffer, ids.creator);
      return art.create(await fresh(ids.creator), { title, description, editionSize, priceCents, image });
    });
    if (created) artworks.push(created.artwork);
  }

  // Open listings by other members (not these accounts): Eli and Cora each buy one.
  const testers = Object.values(ids);
  const open = await drizzle()
    .select({ id: S.nftListings.id })
    .from(S.nftListings)
    .where(
      and(
        eq(S.nftListings.status, 'active'),
        lt(S.nftListings.collectorsUntil, new Date()),
        notInArray(S.nftListings.sellerId, testers),
      ),
    )
    .orderBy(desc(S.nftListings.createdAt))
    .limit(2);
  if (open[0]) await step('Eli buys an NFT on the marketplace', async () => market.buy(await fresh(ids.explorer), open[0].id));
  if (open[1]) await step('Cora buys an NFT on the marketplace', async () => market.buy(await fresh(ids.collector), open[1].id));
  if (open.length < 2) console.log('  (fewer than 2 open listings by other members: run scripts/seed-market-listings.js for more)');

  if (hexaListing) {
    await step('Cora bids on Kai\'s Hexa', async () =>
      market.bid(await fresh(ids.collector), hexaListing.id, { amountCents: series.conversionPrice(6).amountCents + 1000 }));
  }
  await step('Cora offers 12,000 pennies for Kai\'s kept NFT', async () =>
    offers.make(await fresh(ids.collector), {
      seriesId: kaiKept,
      amount: 12000,
      message: 'Lovely colours. Would you part with it?',
    }));
  if (artworks[0]) await step('Cora buys an edition of Kai\'s art', async () => art.buy(await fresh(ids.collector), artworks[0].id));
  await step('Cora asks to see the readings of Kai\'s open series', async () =>
    adoption.requestReveal(await fresh(ids.collector), kaiOpen));

  const thread = await step('Cora sends Kai a message request', async () =>
    dms.request(await fresh(ids.collector), { userId: ids.creator, text: 'Hello Kai, I saw your Hexa in the auction. Is it from your spring series?' }));
  const threadId = thread?.thread?.id ?? thread?.id;
  if (threadId) {
    await step('Kai accepts and they chat', async () => {
      await dms.answer(await fresh(ids.creator), threadId, true);
      await dms.send(await fresh(ids.creator), threadId, { text: 'Hi Cora! Yes, six readings over six days in March.' });
      await dms.send(await fresh(ids.collector), threadId, { text: 'Wonderful. I placed a bid. Good luck with the auction!' });
    });
  }
  await step('Eli sends Kai a message request', async () =>
    dms.request(await fresh(ids.explorer), { userId: ids.creator, text: 'Hi Kai, how do you choose your questions for a series?' }));
  await step('Eli asks to see Kai\'s readings', async () => members.requestAccess(await fresh(ids.explorer), ids.creator));
  await step('Cora asks to see Kai\'s readings, and Kai approves', async () => {
    const asked = await members.requestAccess(await fresh(ids.collector), ids.creator);
    const requestId = asked?.request?.id ?? asked?.id;
    if (requestId) await members.answer(await fresh(ids.creator), requestId, true);
  });

  console.log('\nAccounts:');
  for (const [tier, account] of Object.entries(ACCOUNTS)) {
    const user = await fresh(ids[tier]);
    const passed = await db.clueDraws.countPassed(user.id);
    const owned = await db.series.list(user.id);
    console.log(
      `  ${tier.padEnd(10)} ${account.email.padEnd(26)} ${account.password.padEnd(14)} ` +
        `${user.status}/${user.membershipType ?? '-'}  ${user.walletCents} pennies  ${passed} passed readings  ${owned.length} series`,
    );
  }
  console.log(`  Kai's protected series: ${kaiProtected}`);
}

main()
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(() => db.disconnect());
