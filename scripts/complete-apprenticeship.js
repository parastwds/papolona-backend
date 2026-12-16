/**
 * Development testing only: completes the apprenticeship of an existing account on probation, in the
 * database in DATABASE_URL, so it can join the collective and choose a membership.
 *
 *   node scripts/complete-apprenticeship.js <email>
 *
 * Adds the Singles, then the Twins, the apprenticeship still needs (APPRENTICE_SINGLES and
 * APPRENTICE_TWINS), every reading passed, one a day ending two days ago. Series it already completed count. An account without the questionnaire still has to answer it in
 * the app. The status stays 'probation': joining is done in the app. Refuses to run in production.
 */

const env = require('../src/config/env');
const db = require('../src/db');
const { completeApprenticeship } = require('./lib/apprenticeship');

async function main() {
  if (env.NODE_ENV === 'production') throw new Error('Refusing to change accounts in production.');
  const email = process.argv[2];
  if (!email) throw new Error('Usage: node scripts/complete-apprenticeship.js <email>');
  await db.connect(env.DATABASE_URL);

  const user = await db.users.findByEmail(email.toLowerCase());
  if (!user) throw new Error(`No account with email ${email}.`);
  if (user.status !== 'probation') throw new Error(`${user.name} is not on probation (status ${user.status}).`);

  const progress = await completeApprenticeship(user.id, { model: 'complete-apprenticeship-script' });
  console.log(
    `${user.name}: ${progress.singlesDone}/${progress.singlesRequired} Singles, ` +
      `${progress.twinsDone}/${progress.twinsRequired} Twins, Level 1: ${progress.level1Done}, stage: ${progress.stage}.`,
  );
}

main()
  .catch((err) => {
    console.error(err.message);
    process.exitCode = 1;
  })
  .finally(() => db.disconnect());
