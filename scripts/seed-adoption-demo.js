/**
 * Development testing only: two members for trying adoption in the app, in the database in DATABASE_URL.
 *
 *   Maker (Explorer): two completed Level 1 series, never converted
 *     name "Mia Maker"        email maker@papolona.test       password Maker12345
 *     - one completed 31 days ago: its protection is over, it is open to adoption
 *     - one completed 5 days ago: still protected for 25 days
 *
 *   Collector (Collector member, 50,000 pennies)
 *     name "Cole Collector"   email collector@papolona.test   password Collector12345
 *
 *   node scripts/seed-adoption-demo.js
 *
 * Re-running deletes and recreates both accounts. No email is sent. Refuses to run in production.
 */

process.env.SMTP_HOST = '';
process.env.BREVO_API_KEY = '';

const request = require('supertest');
const { sql } = require('drizzle-orm');
const env = require('../src/config/env');
const db = require('../src/db');
const { db: drizzle } = require('../src/db/postgres/connection');
const { createApp } = require('../src/app');
const series = require('../src/modules/series/series.service');

const ACCOUNTS = {
  maker: { name: 'Mia Maker', email: 'maker@papolona.test', password: 'Maker12345', phone: '+919000007711' },
  collector: { name: 'Cole Collector', email: 'collector@papolona.test', password: 'Collector12345', phone: '+919000007712' },
};

const DAY = 24 * 60 * 60 * 1000;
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

const READINGS = [
  { question: 'Should I move to the coast this spring?', clue: 'SEAFRO', parts: [['SEA', 'the coast'], ['FRO', 'a going forth']] },
  { question: 'How do I mend things with my brother?', clue: 'KINDLE', parts: [['KIN', 'family'], ['DLE', 'a slow light']] },
  { question: 'What is holding back my painting?', clue: 'FEARIT', parts: [['FEAR', 'fear'], ['IT', 'the work itself']] },
];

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

/** A Level 1 series for `userId`, its three readings passed and completed `daysAgo` days ago. */
async function completedLevelOne(userId, daysAgo) {
  const started = new Date(Date.now() - (daysAgo + 3) * DAY);
  const s = await db.series.create(userId, {
    length: 3,
    rows: 1,
    cols: 3,
    rarity: 'common',
    artworkKey: series.ARTWORK_KEYS[Math.floor(Math.random() * series.ARTWORK_KEYS.length)],
    revealOrder: series.shuffledTiles(3),
    startedAt: started,
    refCode: 'EX',
    deadlineAt: new Date(started.getTime() + DAY),
  });
  for (let i = 0; i < READINGS.length; i += 1) {
    const r = READINGS[i];
    const at = new Date(started.getTime() + i * DAY);
    const draw = await db.clueDraws.create({
      userId,
      clue: r.clue,
      question: r.question,
      generatedAt: at,
      nextAvailableAt: new Date(at.getTime() + DAY),
      seriesId: s.id,
    });
    await db.clueDraws.saveJudgement(userId, draw.id, {
      attempt: 1,
      text: `${r.parts.map(([p, m]) => `${p}: ${m}`).join(', ')}. Together they answer my question: go gently, and begin.`,
      source: 'text',
      verdict: 'pass',
      parts: r.parts.map(([part, meaning]) => ({ part, meaning })),
      feedback: 'You split the clue into clear parts and tied them to your question.',
      eeriness: 7,
      satisfaction: 8,
      model: 'adoption-demo-seed',
      judgedAt: new Date(at.getTime() + 20 * 60 * 1000),
    });
    await db.series.revealNext(s.id, draw.id, new Date(at.getTime() + 20 * 60 * 1000));
  }
  await drizzle().execute(
    sql`update nft_series set completed_at = ${new Date(Date.now() - daysAgo * DAY)} where id = ${s.id}`,
  );
  return s.id;
}

async function main() {
  if (env.NODE_ENV === 'production') throw new Error('Refusing to create test accounts in production.');
  await db.connect(env.DATABASE_URL);
  const app = createApp();

  const makerId = await createAccount(app, ACCOUNTS.maker);
  await db.users.promoteToMember(makerId, new Date(), 'explorer');
  const open = await completedLevelOne(makerId, 31);
  const protectedOne = await completedLevelOne(makerId, 5);

  const collectorId = await createAccount(app, ACCOUNTS.collector);
  await db.users.promoteToMember(collectorId, new Date(), 'collector');
  await db.users.addToWallet(collectorId, 50000);

  console.log(`Maker ${ACCOUNTS.maker.email}: open series ${open}, protected series ${protectedOne}.`);
  console.log(`Collector ${ACCOUNTS.collector.email}: ${(await db.users.findById(collectorId)).walletCents} pennies.`);
}

main()
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(() => db.disconnect());
