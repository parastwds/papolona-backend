/**
 * Development testing only: completes the apprenticeship of an existing account on probation, in the
 * database in DATABASE_URL, so it can join the collective and choose a membership.
 *
 *   node scripts/complete-apprenticeship.js <email>
 *
 * Adds passed readings up to the target (at least PROBATION_READINGS, a multiple of PROBATION_STEP), one
 * a day ending two days ago, and moves the sign-up back so PROBATION_DAYS have passed. Readings it already
 * has count. The status stays 'probation': joining is done in the app. Refuses to run in production.
 */

const env = require('../src/config/env');
const db = require('../src/db');
const users = require('../src/modules/users/users.service');

const DAY = 24 * 60 * 60 * 1000;
const LETTERS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
const QUESTIONS = [
  'What guidance do I need for today?',
  'How can I meet this week with more patience?',
  'What am I not seeing in my work?',
  'Where should I put my energy this month?',
  'What would help me rest?',
  'How do I begin the conversation I keep putting off?',
];

const clue = () => Array.from({ length: 6 }, () => LETTERS[Math.floor(Math.random() * 26)]).join('');
const between = (lo, hi) => lo + Math.floor(Math.random() * (hi - lo + 1));

async function main() {
  if (env.NODE_ENV === 'production') throw new Error('Refusing to change accounts in production.');
  const email = process.argv[2];
  if (!email) throw new Error('Usage: node scripts/complete-apprenticeship.js <email>');
  await db.connect(env.DATABASE_URL);

  const user = await db.users.findByEmail(email.toLowerCase());
  if (!user) throw new Error(`No account with email ${email}.`);
  if (user.status !== 'probation') throw new Error(`${user.name} is not on probation (status ${user.status}).`);

  const done = await db.clueDraws.countPassed(user.id);
  const target = Math.ceil(Math.max(done, env.PROBATION_READINGS) / env.PROBATION_STEP) * env.PROBATION_STEP;
  const missing = target - done;
  const now = Date.now();

  // The sign-up goes back before the first new reading, and at least the apprenticeship's days.
  const signUp = new Date(now - Math.max(missing + 2, env.PROBATION_DAYS) * DAY);
  if (new Date(user.createdAt) > signUp) await db.users.setCreatedAt(user.id, signUp);

  for (let i = missing + 1; i >= 2; i -= 1) {
    const at = new Date(now - i * DAY);
    const draw = await db.clueDraws.create({
      userId: user.id,
      clue: clue(),
      question: QUESTIONS[i % QUESTIONS.length],
      generatedAt: at,
      nextAvailableAt: new Date(at.getTime() + DAY),
    });
    await db.clueDraws.saveJudgement(user.id, draw.id, {
      attempt: 1,
      text: `${draw.clue.slice(0, 3)}-${draw.clue.slice(3)}: a beginning, then a return. Together: start again, gently.`,
      source: 'text',
      verdict: 'pass',
      parts: [
        { part: draw.clue.slice(0, 3), meaning: 'a beginning' },
        { part: draw.clue.slice(3), meaning: 'a return' },
      ],
      feedback: 'You split the clue into clear parts and joined them into one message about your question.',
      eeriness: between(5, 9),
      satisfaction: between(5, 10),
      model: 'complete-apprenticeship-script',
      judgedAt: new Date(at.getTime() + 20 * 60 * 1000),
    });
  }

  const probation = await users.getProbation(await db.users.findById(user.id));
  console.log(
    `${user.name}: ${probation.readingsDone}/${probation.readingsTarget} readings, ` +
      `${probation.daysDone}/${probation.daysRequired} days, complete: ${probation.complete}.`,
  );
}

main()
  .catch((err) => {
    console.error(err.message);
    process.exitCode = 1;
  })
  .finally(() => db.disconnect());
