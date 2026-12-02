/**
 * Development testing only: one fresh account at each tier, in the database in DATABASE_URL.
 *
 *   Apprentice  "Ada Apprentice"  apprentice@papolona.test  Apprentice123   probation, 1,000 pennies
 *   Explorer    "Eli Explorer"    explorer@papolona.test    Explorer123     member, 10,000 pennies
 *   Collector   "Cora Collector"  collector2@papolona.test  Collector123    member, 50,000 pennies
 *   Creator     "Kai Creator"     creator@papolona.test     Creator123      member, full Creator, 20,000 pennies
 *
 *   node scripts/seed-tier-accounts.js
 *
 * Each becomes its tier today, so the first standing period (STANDING_PERIOD_DAYS) is free of terms.
 * Re-running deletes and recreates all four. No email is sent. Refuses to run in production.
 */

process.env.SMTP_HOST = '';
process.env.BREVO_API_KEY = '';

const request = require('supertest');
const { eq } = require('drizzle-orm');
const env = require('../src/config/env');
const db = require('../src/db');
const { db: drizzle } = require('../src/db/postgres/connection');
const { users } = require('../src/db/postgres/schema');
const { createApp } = require('../src/app');

const ACCOUNTS = [
  { tier: 'apprentice', name: 'Ada Apprentice', email: 'apprentice@papolona.test', password: 'Apprentice123', phone: '+919000007721', pennies: 0 },
  { tier: 'explorer', name: 'Eli Explorer', email: 'explorer@papolona.test', password: 'Explorer123', phone: '+919000007722', pennies: 9000 },
  { tier: 'collector', name: 'Cora Collector', email: 'collector2@papolona.test', password: 'Collector123', phone: '+919000007723', pennies: 49000 },
  { tier: 'creator', name: 'Kai Creator', email: 'creator@papolona.test', password: 'Creator123', phone: '+919000007724', pennies: 19000 },
];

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

async function main() {
  if (env.NODE_ENV === 'production') throw new Error('Refusing to create test accounts in production.');
  await db.connect(env.DATABASE_URL);
  const app = createApp();

  for (const account of ACCOUNTS) {
    const id = await createAccount(app, account);
    const now = new Date();
    if (account.tier !== 'apprentice') await db.users.promoteToMember(id, now, account.tier);
    if (account.tier === 'creator') {
      await drizzle().update(users).set({ creatorConfirmedAt: now }).where(eq(users.id, id));
    }
    if (account.pennies) await db.users.addToWallet(id, account.pennies);
    const user = await db.users.findById(id);
    console.log(
      `${account.tier.padEnd(10)} ${account.email.padEnd(26)} ${account.password.padEnd(14)} ` +
        `${user.status}/${user.membershipType ?? '-'} ${user.walletCents} pennies`,
    );
  }
}

main()
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(() => db.disconnect());
