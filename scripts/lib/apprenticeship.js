/**
 * Development scripts only: completes an account's apprenticeship in the database, the way the app would
 * have: Singles, then Twins (APPRENTICE_SINGLES and APPRENTICE_TWINS, see series.apprenticeship), then a
 * Level 1 series, every reading passed. Series it already completed count. One reading a day, the newest
 * two days ago. The questionnaire is not answered here: accounts made by the seed scripts answer it at
 * sign-up.
 */

const env = require('../../src/config/env');
const db = require('../../src/db');
const series = require('../../src/modules/series/series.service');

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

/** A passed reading drawn at `at` in `seriesId`, revealing its next tile. */
async function passedReading(userId, seriesId, at, model, index) {
  const draw = await db.clueDraws.create({
    userId,
    clue: clue(),
    question: QUESTIONS[index % QUESTIONS.length],
    generatedAt: at,
    nextAvailableAt: new Date(at.getTime() + DAY),
    seriesId,
  });
  const judgedAt = new Date(at.getTime() + 20 * 60 * 1000);
  await db.clueDraws.saveJudgement(userId, draw.id, {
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
    model,
    judgedAt,
  });
  await db.series.revealNext(seriesId, draw.id, judgedAt);
}

/** A new active Single or Twin for the apprentice, started at `at`. */
function newSeries(userId, length, at) {
  const option = series.OPTIONS.find((o) => o.length === length);
  return db.series.create(userId, {
    length,
    rows: option.rows,
    cols: option.cols,
    rarity: option.rarity,
    artworkKey: series.ARTWORK_KEYS[Math.floor(Math.random() * series.ARTWORK_KEYS.length)],
    revealOrder: series.shuffledTiles(length),
    startedAt: at,
    refCode: 'AP',
    deadlineAt: new Date(at.getTime() + env.READING_WINDOW_HOURS * 60 * 60 * 1000),
  });
}

/**
 * Adds the Singles and Twins the account still needs (an open Single or Twin is abandoned first), and moves
 * the sign-up back before the first new reading. Resolves to the account's apprenticeship progress.
 */
async function completeApprenticeship(userId, { model = 'dev-script' } = {}) {
  const user = await db.users.findById(userId);
  const open = await db.series.findActive(userId);
  if (open) await db.series.fail(open.id, new Date());

  const done = await db.series.countCompletedByLength(userId);
  const lengths = [
    ...Array(Math.max(0, env.APPRENTICE_SINGLES - (done[1] ?? 0))).fill(1),
    ...Array(Math.max(0, env.APPRENTICE_TWINS - (done[2] ?? 0))).fill(2),
    ...((done[3] ?? 0) >= 1 ? [] : [3]),
  ];
  const readings = lengths.reduce((sum, n) => sum + n, 0);
  const now = Date.now();
  const signUp = new Date(now - (readings + 2) * DAY);
  if (new Date(user.createdAt) > signUp) await db.users.setCreatedAt(userId, signUp);

  let daysAgo = readings + 1;
  for (const length of lengths) {
    const s = await newSeries(userId, length, new Date(now - daysAgo * DAY - 60 * 1000));
    for (let i = 0; i < length; i += 1) {
      await passedReading(userId, s.id, new Date(now - daysAgo * DAY), model, daysAgo);
      daysAgo -= 1;
    }
  }
  return series.apprenticeship(await db.users.findById(userId));
}

module.exports = { completeApprenticeship };
