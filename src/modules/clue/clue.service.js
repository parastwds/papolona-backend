const env = require('../../config/env');
const db = require('../../db');
const journal = require('../journal/journal.service');
const users = require('../users/users.service');
const series = require('../series/series.service');
const judgeAi = require('./judge.ai');
const promptAi = require('./prompt.ai');
const pennies = require('../pennies/pennies.service');
const { isTimeZone, partsInZone, zonedToUtc } = require('../../utils/zonedTime');
const ApiError = require('../../utils/ApiError');
const logger = require('../../utils/logger');

const CLUE_LENGTH = 6;
// A random byte is an ASCII letter 52 times in 256 (~20%), so a 20-byte ANU response gives
// ~4 letters. Letters carry over between calls; 6 calls fail to reach 6 letters almost never.
const MAX_ATTEMPTS = 6;

const isAsciiLetter = (code) => (code >= 65 && code <= 90) || (code >= 97 && code <= 122);

/**
 * Reads the ANU hex strings as bytes (two hex digits each), in order: the first string,
 * then the next. Keeps the bytes that are ASCII letters (A–Z, a–z) and drops the rest.
 * Returns fewer than `length` letters if they run out.
 */
function extractLetters(hexStrings, length = CLUE_LENGTH) {
  let letters = '';
  for (const hex of hexStrings) {
    const pairs = String(hex).match(/[0-9a-f]{2}/gi) ?? [];
    for (const pair of pairs) {
      const code = parseInt(pair, 16);
      if (isAsciiLetter(code)) letters += String.fromCharCode(code);
      if (letters.length === length) return letters;
    }
  }
  return letters;
}

/** ANU Quantum Random Numbers call. Kept on an object so tests can replace it. */
const qrng = {
  async fetchHexStrings() {
    let response;
    try {
      response = await fetch(env.QRNG_API_URL, {
        headers: { 'X-API-Key': env.QRNG_API_KEY, Accept: 'application/json' },
        signal: AbortSignal.timeout(8000),
      });
    } catch (err) {
      logger.error('QRNG request failed', err);
      throw sourceUnavailable();
    }
    const payload = await response.json().catch(() => null);
    if (!response.ok || !payload?.success || !Array.isArray(payload.data)) {
      logger.error(`QRNG responded ${response.status}`, payload);
      throw sourceUnavailable();
    }
    return payload.data;
  },
};

const sourceUnavailable = () =>
  new ApiError(502, 'CLUE_SOURCE_UNAVAILABLE', 'Could not reach the quantum number source. Please try again.');

async function drawLetters() {
  let letters = '';
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt += 1) {
    letters += extractLetters(await qrng.fetchHexStrings(), CLUE_LENGTH - letters.length);
    if (letters.length === CLUE_LENGTH) return letters.toUpperCase();
  }
  throw sourceUnavailable();
}

const HISTORY_PAGE_SIZE = 20;

// A reading is judged once: a fail closes it at once, labelled failed, and a member's series it belonged to
// fails with it. It may then be contested: reworked and judged again by the AI, up to CONTEST_ATTEMPTS
// times within CONTEST_WINDOW_HOURS of failing (see contest); after that it has failed for good.
const MAX_READING_ATTEMPTS = 1;
// A reading must be completed (passed) within READING_WINDOW_HOURS of its draw, or it fails.
const windowMs = () => env.READING_WINDOW_HOURS * 60 * 60 * 1000;
const deadlineOf = (draw) => new Date(new Date(draw.generatedAt).getTime() + windowMs());
const passed = (draw) => draw.interpretation?.verdict === 'pass';
const isExpired = (draw, now = new Date()) => !passed(draw) && deadlineOf(draw) <= now;
const attemptsLeft = (draw, now = new Date()) =>
  passed(draw) || isExpired(draw, now) ? 0 : Math.max(0, MAX_READING_ATTEMPTS - (draw.attempts ?? 0));
const readingExpired = () =>
  ApiError.conflict(
    'READING_EXPIRED',
    `This reading was not completed within ${env.READING_WINDOW_HOURS} hours, so it has failed. Start a new reading.`,
  );

// The split options (a prompt) open this long after the clue is drawn, if the user has not interpreted it
// by then. On an object so tests can change it.
const PROMPT_TIMING = { delayMinutes: 5 };
const promptAvailableAt = (draw) => new Date(new Date(draw.generatedAt).getTime() + PROMPT_TIMING.delayMinutes * 60 * 1000);

/**
 * Whether the advice on a failed reading's latest judgement has been paid for: Papolona's feedback on a fail
 * (why it failed, how to improve it) is shown only then. A pass's feedback is always shown.
 */
const adviceTaken = (draw) =>
  Boolean(draw.adviceAt && draw.interpretation?.judgedAt && new Date(draw.adviceAt) >= new Date(draw.interpretation.judgedAt));

/** The judgement for the app: a fail's feedback stays hidden (null) until its advice is paid for. */
const publicInterpretation = (draw) => {
  const judged = draw.interpretation;
  if (!judged || judged.verdict !== 'fail' || adviceTaken(draw)) return judged ?? null;
  return { ...judged, feedback: null };
};

const toPublicDraw = (draw) =>
  draw
    ? {
        id: draw.id,
        clue: draw.clue,
        question: draw.question,
        generatedAt: draw.generatedAt,
        interpretation: publicInterpretation(draw),
        // On a fail: Papolona's advice, and whether it has been paid for (its feedback then shows).
        advice:
          draw.interpretation?.verdict === 'fail'
            ? { taken: adviceTaken(draw), price: env.PENNY_ADVICE_PRICE }
            : null,
        // Complete (pass) it by deadlineAt, or it fails (expired).
        deadlineAt: deadlineOf(draw),
        expired: isExpired(draw),
        // Judged attempts so far, and how many are left (0 once passed, out of attempts or expired).
        attempts: draw.attempts ?? 0,
        attemptsLeft: attemptsLeft(draw),
        maxAttempts: MAX_READING_ATTEMPTS,
        // When the split options open (PROMPT_TIMING after the draw).
        promptAvailableAt: promptAvailableAt(draw),
        ratings: draw.ratings ?? null,
        // The NFT series it was drawn in, and the tile its pass revealed.
        seriesId: draw.seriesId ?? null,
        tileIndex: draw.tileIndex ?? null,
        // The splits offered when the user tapped the clue for a prompt; null if they never did.
        prompt: draw.prompt ?? null,
        // When it failed (null if it never did; kept if a contest then passed it), and its contests:
        // { attempts, attemptsLeft, maxAttempts, until, lastAt }, null for a reading that never failed.
        // passedOnContest: a failed reading a contest made a pass.
        failedAt: draw.failedAt ?? null,
        contest: contestOf(draw),
        canContest: canContest(draw),
        passedOnContest: passed(draw) && (draw.contestAttempts ?? 0) > 0,
      }
    : null;

const HOUR_MS = 60 * 60 * 1000;
/** Until when a failed reading may be contested: CONTEST_WINDOW_HOURS after it failed. */
const contestUntil = (draw) =>
  draw.failedAt ? new Date(new Date(draw.failedAt).getTime() + env.CONTEST_WINDOW_HOURS * HOUR_MS) : null;

/**
 * Whether a reading may be contested now: it is still a fail (judged and closed), within CONTEST_WINDOW_HOURS
 * of failing, with a contest left. A reading that ran out of time without being judged has nothing to
 * contest.
 */
function canContest(draw, now = new Date()) {
  if (!draw.failedAt || draw.interpretation?.verdict !== 'fail') return false;
  if ((draw.contestAttempts ?? 0) >= env.CONTEST_ATTEMPTS) return false;
  return now < contestUntil(draw);
}

/** The contests of a reading that failed, for the app; null if it never failed. */
const contestOf = (draw) =>
  draw.failedAt
    ? {
        attempts: draw.contestAttempts ?? 0,
        attemptsLeft: passed(draw) ? 0 : Math.max(0, env.CONTEST_ATTEMPTS - (draw.contestAttempts ?? 0)),
        maxAttempts: env.CONTEST_ATTEMPTS,
        until: contestUntil(draw),
        lastAt: draw.contestedAt ?? null,
      }
    : null;

/**
 * Contests a failed reading: the member's reworked interpretation is judged again by the AI. Up to
 * CONTEST_ATTEMPTS times, within CONTEST_WINDOW_HOURS of failing; any of the user's readings, not only the
 * latest. A pass makes it a passed reading in every way: it counts toward the apprenticeship, and in a
 * series it earns its emblem (see series.onContestPassed). Nothing is used if the judge can't be reached.
 * Resolves to { reading, series, probation }. 404 READING_NOT_FOUND, 409 CANNOT_CONTEST.
 */
async function contest(user, drawId, { text, source }) {
  const draw = await db.clueDraws.findOwn(user.id, drawId);
  if (!draw) throw ApiError.notFound('READING_NOT_FOUND', 'Reading not found.');
  if (!canContest(draw)) {
    const reason = !draw.failedAt || draw.interpretation?.verdict !== 'fail'
      ? 'Only a failed reading can be contested.'
      : (draw.contestAttempts ?? 0) >= env.CONTEST_ATTEMPTS
      ? `This reading has been contested ${env.CONTEST_ATTEMPTS} times, the most allowed.`
      : `A failed reading can be contested within ${env.CONTEST_WINDOW_HOURS} hours of failing. This one has failed for good.`;
    throw ApiError.conflict('CANNOT_CONTEST', reason);
  }

  const { verdict, parts, feedback, eeriness, satisfaction, model } = await judgeAi.judge({
    question: draw.question,
    clue: draw.clue,
    interpretation: text,
  });
  const now = new Date();
  const saved = await db.clueDraws.saveContest(user.id, drawId, {
    contestAttempts: draw.contestAttempts ?? 0,
    text,
    source,
    verdict,
    parts,
    feedback,
    eeriness,
    satisfaction,
    model,
    judgedAt: now,
  });
  // Another request judged this contest first.
  if (!saved) throw ApiError.conflict('ALREADY_JUDGED', 'This contest has already been judged.');

  let progress = null;
  let tileIndex = null;
  if (verdict === 'pass') {
    ({ series: progress, tileIndex } = await series.onContestPassed(user.id, saved, now));
  }
  return {
    reading: toPublicDraw({ ...saved, tileIndex: tileIndex ?? saved.tileIndex }),
    series: progress,
    probation: await users.getProbation(await db.users.findById(user.id)),
  };
}

const PROMPTS_PER_MONTH = { apprentice: 90, member: 30 };

/** The user's prompt month, from the 1st in their time zone (UTC without one): { from, to }. */
function promptMonth(user, now) {
  const zone = isTimeZone(user?.profile?.timezone) ? user.profile.timezone : 'UTC';
  const { year, month } = partsInZone(now, zone);
  return { from: zonedToUtc({ year, month, day: 1 }, zone), to: zonedToUtc({ year, month: month + 1, day: 1 }, zone) };
}

/** How many prompts the user has this month: { stage, limit, used, remaining, resetsAt }. */
async function getPromptAllowance(user, now = new Date()) {
  const stage = user?.status === 'member' ? 'member' : 'apprentice';
  const limit = PROMPTS_PER_MONTH[stage];
  const { from, to } = promptMonth(user, now);
  const used = user ? await db.clueDraws.countPromptsSince(user.id, from) : 0;
  return { stage, limit, used, remaining: Math.max(0, limit - used), resetsAt: to };
}

/**
 * The user's latest reading and whether they can draw a new clue: there is no limit on readings, but the
 * latest clue must be interpreted (and judged) first, unless its time ran out.
 */
async function getStatus(userId) {
  const now = new Date();
  const [user, draw, limit] = await Promise.all([
    db.users.findById(userId),
    db.clueDraws.latestForUser(userId),
    readingLimit(userId, now),
  ]);
  return {
    canGenerate: (!draw || Boolean(draw.interpretation) || isExpired(draw, now)) && limit.remaining > 0,
    lastClue: toPublicDraw(draw),
    prompts: await getPromptAllowance(user, now),
    limit,
  };
}

/**
 * How many clues the user may still draw: at most READINGS_PER_PERIOD in any READING_PERIOD_HOURS. Resolves
 * to { max, periodHours, used, remaining, nextAt }: nextAt is when the next one opens once none remain (the
 * oldest of the last READINGS_PER_PERIOD draws, plus the period), else null.
 */
async function readingLimit(userId, now = new Date()) {
  const periodMs = env.READING_PERIOD_HOURS * 60 * 60 * 1000;
  const max = env.READINGS_PER_PERIOD;
  const times = await db.clueDraws.drawTimesSince(userId, new Date(now.getTime() - periodMs));
  const used = times.length;
  const remaining = Math.max(0, max - used);
  const nextAt = remaining > 0 ? null : new Date(new Date(times[max - 1]).getTime() + periodMs);
  return { max, periodHours: env.READING_PERIOD_HOURS, used, remaining, nextAt };
}

const readingLimitReached = (limit) => {
  const at = limit.nextAt.toISOString();
  return new ApiError(
    409,
    'READING_LIMIT',
    `You can draw ${limit.max} clues in ${limit.periodHours} hours. Your next one opens at ${at}.`,
    { limit },
  );
};

/** The user's readings (question, clue and judged interpretation), newest first; pass nextCursor as `before`. */
async function listHistory(userId, { before, limit = HISTORY_PAGE_SIZE }) {
  const page = await db.clueDraws.list(userId, { before, limit });
  return { ...page, readings: page.readings.map(toPublicDraw) };
}

/**
 * The user's interpretation of their latest clue, judged by the AI. A pass reveals a tile of the series it
 * was drawn in (for an apprentice, a step toward graduation). A fail closes the reading, labelled failed (the
 * series it was drawn in fails too); it
 * can then be contested (see contest). Not after READING_WINDOW_HOURS from the draw (409 READING_EXPIRED):
 * the reading has failed. Nothing is saved if the judge can't be reached, so they can retry.
 */
async function interpret(userId, drawId, { text, source }) {
  const latest = await db.clueDraws.latestForUser(userId);
  if (!latest || latest.id !== drawId) {
    throw ApiError.conflict('READING_CLOSED', 'Only your latest clue can be interpreted.');
  }
  if (passed(latest)) {
    throw ApiError.conflict('ALREADY_JUDGED', 'This clue has already passed.');
  }
  if (isExpired(latest)) throw readingExpired();
  if (attemptsLeft(latest) <= 0) {
    throw ApiError.conflict('NO_ATTEMPTS_LEFT', 'This reading has been judged. Contest it, or start a new reading.');
  }

  const { verdict, parts, feedback, eeriness, satisfaction, model } = await judgeAi.judge({
    question: latest.question,
    clue: latest.clue,
    interpretation: text,
  });
  const saved = await db.clueDraws.saveJudgement(userId, drawId, {
    attempt: (latest.attempts ?? 0) + 1,
    text,
    source,
    verdict,
    parts,
    feedback,
    eeriness,
    satisfaction,
    model,
    judgedAt: new Date(),
  });
  // Another request judged this attempt first.
  if (!saved) throw ApiError.conflict('ALREADY_JUDGED', 'This attempt has already been judged.');

  // A pass in a series reveals its next tile; a last failed attempt fails the series.
  const user = await db.users.findById(userId);
  const { series: progress, tileIndex } = await series.onJudged(userId, saved, {
    outOfAttempts: attemptsLeft(saved) <= 0,
  });
  return {
    reading: toPublicDraw({ ...saved, tileIndex: tileIndex ?? saved.tileIndex }),
    probation: await users.getProbation(user),
    series: progress,
  };
}

/**
 * A prompt: a few ways to split the clue, for the user to choose from. They open PROMPT_TIMING after the
 * draw (409 PROMPT_NOT_YET before that; the app opens them by itself then if nothing is written). One prompt
 * per clue, on the latest clue before it is judged, or on a failed reading that can still be contested;
 * asking again shows the same choices without using another. Each new
 * prompt counts against the monthly allowance (409 NO_PROMPTS_LEFT once it is used up). Nothing is used if
 * the AI can't be reached. Returns { reading, prompts }.
 */
async function prompt(userId, drawId) {
  // A failed reading that can still be contested may be prompted too, to rework it.
  const own = await db.clueDraws.findOwn(userId, drawId);
  const contestable = !!own && canContest(own);
  const latest = contestable ? own : await db.clueDraws.latestForUser(userId);
  if (!latest || latest.id !== drawId) {
    throw ApiError.conflict('READING_CLOSED', 'Only your latest clue can be prompted.');
  }
  if (passed(latest)) {
    throw ApiError.conflict('ALREADY_JUDGED', 'This clue has already passed.');
  }
  if (!contestable && isExpired(latest)) throw readingExpired();
  if (!contestable && attemptsLeft(latest) <= 0) {
    throw ApiError.conflict('NO_ATTEMPTS_LEFT', 'This reading has been judged. Contest it, or start a new reading.');
  }
  const user = await db.users.findById(userId);
  if (latest.prompt) {
    return { reading: toPublicDraw(latest), prompts: await getPromptAllowance(user) };
  }

  const availableAt = promptAvailableAt(latest);
  if (availableAt > new Date()) {
    throw new ApiError(409, 'PROMPT_NOT_YET', 'The split options open five minutes after your clue is drawn. Try your own split first.', {
      promptAvailableAt: availableAt,
    });
  }

  const allowance = await getPromptAllowance(user);
  if (allowance.remaining <= 0) {
    throw new ApiError(
      409,
      'NO_PROMPTS_LEFT',
      `You have used all ${allowance.limit} prompts for this month. Trust your own split: that is the best way to learn.`,
      { prompts: allowance },
    );
  }

  // The suggestion costs a few pennies, given back when the AI can't be reached.
  const saved = await pennies.chargeFor(userId, env.PENNY_PROMPT_PRICE, 'clue_prompt', async () => {
    const { options, model } = await promptAi.suggest({ question: latest.question, clue: latest.clue });
    const result = await db.clueDraws.savePrompt(userId, drawId, { options, model, promptedAt: new Date() });
    // Another request prompted it first: this one is free.
    if (!result && env.PENNY_PROMPT_PRICE) await db.pennies.credit(userId, env.PENNY_PROMPT_PRICE, 'refund');
    return result;
  });
  // Another request prompted it first (or it passed meanwhile): show what is there now.
  const reading = saved ?? (await db.clueDraws.findOwn(userId, drawId));
  if (!saved && reading?.interpretation?.verdict === 'pass') {
    throw ApiError.conflict('ALREADY_JUDGED', 'This clue has already passed.');
  }
  return { reading: toPublicDraw(reading), prompts: await getPromptAllowance(user) };
}

/**
 * A six-letter clue drawn from quantum random numbers for the user's question. At most READINGS_PER_PERIOD in
 * any READING_PERIOD_HOURS (409 READING_LIMIT), and no skipping either: only the latest clue can be interpreted, so it must be interpreted (and judged) before
 * another is drawn. A failed reading with attempts left may be resubmitted, or left for a new one.
 */
async function generateClue(userId, { question }) {
  if (!env.QRNG_API_KEY) {
    throw new ApiError(503, 'CLUE_NOT_CONFIGURED', 'Clue generation is not available right now.');
  }

  // Collectors buy NFTs; they don't read (a reading already open can still be finished).
  const reader = await db.users.findById(userId);
  if (reader && !series.canRead(reader)) throw series.COLLECTORS_DONT_READ();

  const now = new Date();
  const latest = await db.clueDraws.latestForUser(userId);
  if (latest && !latest.interpretation && !isExpired(latest, now)) {
    throw new ApiError(409, 'INTERPRET_FIRST', 'Interpret your last clue before drawing a new one.', {
      lastClue: toPublicDraw(latest),
    });
  }
  // Six clues in twelve hours: the seventh waits until the first is twelve hours old.
  const limit = await readingLimit(userId, now);
  if (limit.remaining <= 0) throw readingLimitReached(limit);
  // An apprentice whose Singles and Twins are done answers the questionnaire before their Level 1.
  if (reader?.status === 'probation' && (await series.apprenticeship(reader, now)).stage === 'questionnaire') {
    throw ApiError.conflict(
      'QUESTIONNAIRE_FIRST',
      'Your Singles and Twins are done. Answer the questionnaire, then build your Level 1 series.',
    );
  }
  // Each reading costs a few pennies, given back when the clue can't be drawn.
  const { draw, active } = await pennies.chargeFor(userId, env.PENNY_READING_PRICE, 'reading', async () => {
    const clue = await drawLetters();
    // A reading drawn during a series belongs to it, and moves its deadline on. An apprentice's reading
    // always belongs to one: the Single or Twin their apprenticeship is at.
    const current = await series.seriesForNewDraw(reader ?? { id: userId }, now);
    const created = await db.clueDraws.createUnlessOpen({
      userId,
      clue,
      question,
      generatedAt: now,
      seriesId: current?.id ?? null,
      openSince: new Date(now.getTime() - windowMs()),
    });
    // Another request drew a clue first.
    if (!created) {
      throw new ApiError(409, 'INTERPRET_FIRST', 'Interpret your last clue before drawing a new one.', {
        lastClue: toPublicDraw(await db.clueDraws.latestForUser(userId)),
      });
    }
    return { draw: created, active: current };
  });
  // The journal entries written before this draw belong to it.
  await journal.sealOpenEntries(userId, draw.id);
  const progress = active ? await series.recordDraw(active.id, { at: now }) : null;
  return { ...toPublicDraw(draw), series: progress };
}

/**
 * Papolona's advice on a failed reading's latest judgement: why it failed and how to improve it, for
 * PENNY_ADVICE_PRICE pennies. Paying again for the same judgement is free (it is already shown). Any of the
 * user's failed readings. Resolves to { reading }. 404 READING_NOT_FOUND, 409 NO_ADVICE (not a fail), 402
 * NOT_ENOUGH_PENNIES.
 */
async function takeAdvice(userId, drawId) {
  const draw = await db.clueDraws.findOwn(userId, drawId);
  if (!draw) throw ApiError.notFound('READING_NOT_FOUND', 'Reading not found.');
  if (draw.interpretation?.verdict !== 'fail') {
    throw ApiError.conflict('NO_ADVICE', 'Advice is offered on a reading that failed.');
  }
  if (adviceTaken(draw)) return { reading: toPublicDraw(draw) };
  const saved = await pennies.chargeFor(userId, env.PENNY_ADVICE_PRICE, 'advice', async () => {
    const result = await db.clueDraws.saveAdvice(userId, drawId, new Date());
    // Another request paid first: this one is free.
    if (!result && env.PENNY_ADVICE_PRICE) await db.pennies.credit(userId, env.PENNY_ADVICE_PRICE, 'refund');
    return result;
  });
  return { reading: toPublicDraw(saved ?? (await db.clueDraws.findOwn(userId, drawId))) };
}

/** The user's own satisfaction (and optionally eeriness) rating, 1–10, of one of their readings; they may change it. */
async function rate(userId, drawId, { eeriness, satisfaction }) {
  const saved = await db.clueDraws.saveUserRating(userId, drawId, { eeriness, satisfaction, ratedAt: new Date() });
  if (!saved) throw ApiError.notFound('READING_NOT_FOUND', 'Reading not found.');
  return toPublicDraw(saved);
}

module.exports = {
  rate,
  takeAdvice,
  contest,
  generateClue,
  getStatus,
  listHistory,
  interpret,
  prompt,
  getPromptAllowance,
  PROMPTS_PER_MONTH,
  MAX_READING_ATTEMPTS,
  PROMPT_TIMING,
  extractLetters,
  qrng,
  CLUE_LENGTH,
};
