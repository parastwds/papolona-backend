const env = require('../src/config/env');
const db = require('../src/db');
const { extractLetters, qrng } = require('../src/modules/clue/clue.service');
const judgeAi = require('../src/modules/clue/judge.ai');
const { setupDB, resetData, teardownDB, api, registerUser, bearer, givePennies } = require('./helpers');

beforeAll(() => setupDB('clue'));
beforeEach(resetData);
afterAll(teardownDB);

const realFetch = qrng.fetchHexStrings;
// 'Hello', two non-letters (space, '!'), then 'World': the clue is HELLOW.
const SAMPLE = ['48656c6c6f2021', '576f726c64'];

beforeEach(() => {
  env.QRNG_API_KEY = 'test-key';  qrng.fetchHexStrings = async () => SAMPLE;
});
afterEach(() => {
  qrng.fetchHexStrings = realFetch;
  env.QRNG_API_KEY = undefined;
});

const realChat = judgeAi.llm.chat;
const realAiKey = env.ANTHROPIC_API_KEY;
let judgeCalls;
let judgeReply;
const passReply = JSON.stringify({
  verdict: 'pass',
  parts: [
    { part: 'hell', meaning: 'a hard place' },
    { part: 'OW', meaning: 'pain' },
  ],
  feedback: 'You used every letter and joined the parts into one message.',
  eeriness: 7,
  satisfaction: 6,
});
const failReply = JSON.stringify({ verdict: 'fail', parts: [], feedback: 'You never used the clue letters.' });
beforeEach(() => {
  env.ANTHROPIC_API_KEY = 'test-key';
  judgeCalls = [];
  judgeReply = passReply;
  judgeAi.llm.chat = async (messages) => {
    judgeCalls.push(messages);
    return typeof judgeReply === 'function' ? judgeReply(judgeCalls.length) : judgeReply;
  };
});
afterEach(() => {
  judgeAi.llm.chat = realChat;
  env.ANTHROPIC_API_KEY = realAiKey;
});

const INTERPRETATION = 'HELL-OW: hell is a hard place, OW is the sound of pain. Together: the door leads through pain.';
const interpret = (token, id, body = { text: INTERPRETATION, source: 'text' }) =>
  api().post(`/api/v1/clue-string/${id}/interpretation`).set(bearer(token)).send(body);

const QUESTION = 'What is the door I keep seeing?';
const generate = (token, question = QUESTION) => api().post('/api/v1/clue-string').set(bearer(token)).send({ question });
const status = (token) => api().get('/api/v1/clue-string').set(bearer(token));

describe('extractLetters', () => {
  test('reads byte pairs as ASCII and keeps only letters', () => {
    expect(extractLetters(SAMPLE)).toBe('HelloW');
  });

  test('the ANU sample has a single letter (0x52 = R)', () => {
    expect(extractLetters(['e9c201c236f13a9ff113', '89db8194338ad538e652'])).toBe('R');
  });

  test('continues into the next string when the first runs out', () => {
    expect(extractLetters(['4142', '2043444546'])).toBe('ABCDEF');
  });

  test('returns what it found when there are fewer than six', () => {
    expect(extractLetters(['4120', '2142'])).toBe('AB');
  });
});

describe('POST /clue-string', () => {
  test('requires a signed-in user', async () => {
    const res = await api().post('/api/v1/clue-string');
    expect(res.status).toBe(401);
  });

  test('answers 503 when the ANU key is not set', async () => {
    env.QRNG_API_KEY = undefined;
    const { tokens } = await registerUser();
    const res = await generate(tokens.accessToken);
    expect(res.status).toBe(503);
    expect(res.body.error.code).toBe('CLUE_NOT_CONFIGURED');
  });

  test('a question is optional but at most 500 characters', async () => {
    const { tokens } = await registerUser();
    for (const body of [{ question: 'x'.repeat(501) }, { question: 42 }]) {
      const res = await api().post('/api/v1/clue-string').set(bearer(tokens.accessToken)).send(body);
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('VALIDATION_ERROR');
      expect(res.body.error.details[0].field).toBe('question');
    }
    // A refused question costs nothing: the day's clue can still be drawn.
    expect((await generate(tokens.accessToken)).status).toBe(201);
  });

  test('returns six uppercase letters with the question, and one judgement to interpret them', async () => {
    const { tokens } = await registerUser();
    const res = await generate(tokens.accessToken, `  ${QUESTION}  `);
    expect(res.status).toBe(201);
    expect(res.body.data).toEqual({
      id: expect.any(String),
      clue: 'HELLOW',
      question: QUESTION,
      generatedAt: expect.any(String),
      interpretation: null,
      advice: null,
      deadlineAt: expect.any(String),
      expired: false,
      attempts: 0,
      attemptsLeft: 1,
      maxAttempts: 1,
      promptAvailableAt: expect.any(String),
      ratings: null,
      // An apprentice's first clue starts their first Single.
      seriesId: expect.any(String),
      tileIndex: null,
      prompt: null,
      failedAt: null,
      passedOnContest: false,
      contest: null,
      canContest: false,
      series: expect.objectContaining({ length: 1, label: 'Single', status: 'active', revealedCount: 0 }),
    });
    expect(res.headers['cache-control']).toBe('no-store');
  });

  test('keeps the letters it has and draws again when a response has fewer than six', async () => {
    const draws = [['e9c201c236f13a9ff113', '89db8194338ad538e652'], ['41424344454647']];
    qrng.fetchHexStrings = async () => draws.shift();
    const { tokens } = await registerUser();
    const res = await generate(tokens.accessToken);
    expect(res.body.data.clue).toBe('RABCDE');
  });

  test('no waiting between clues, but the last one must be interpreted first', async () => {
    const { tokens } = await registerUser();
    const first = (await generate(tokens.accessToken)).body.data;

    const again = await generate(tokens.accessToken);
    expect(again.status).toBe(409);
    expect(again.body.error.code).toBe('INTERPRET_FIRST');
    expect(again.body.error.details.lastClue.clue).toBe('HELLOW');

    await interpret(tokens.accessToken, first.id);
    expect((await generate(tokens.accessToken)).status).toBe(201);
  });

  test('two requests at once produce only one clue', async () => {
    const { tokens } = await registerUser();
    const results = await Promise.all([generate(tokens.accessToken), generate(tokens.accessToken)]);
    expect(results.map((r) => r.status).sort()).toEqual([201, 409]);
  });

  test('a failed ANU call leaves the user free to draw again', async () => {
    qrng.fetchHexStrings = async () => ['0102', '0304'];
    const { tokens } = await registerUser();
    const failed = await generate(tokens.accessToken);
    expect(failed.status).toBe(502);

    qrng.fetchHexStrings = async () => SAMPLE;
    const res = await generate(tokens.accessToken);
    expect(res.status).toBe(201);
  });
});

describe('GET /clue-string', () => {
  test('before any clue: can generate, nothing to show', async () => {
    const { tokens } = await registerUser();
    const res = await status(tokens.accessToken);
    expect(res.status).toBe(200);
    expect(res.body.data).toEqual({
      canGenerate: true,
      lastClue: null,
      prompts: { stage: 'apprentice', limit: 90, used: 0, remaining: 90, resetsAt: expect.any(String) },
    });
  });

  test('after a clue: shows it; no new clue until it is interpreted', async () => {
    const { tokens } = await registerUser();
    await generate(tokens.accessToken);
    const res = await status(tokens.accessToken);
    expect(res.body.data.canGenerate).toBe(false);
    expect(res.body.data.lastClue).toEqual({
      id: expect.any(String),
      clue: 'HELLOW',
      question: QUESTION,
      generatedAt: expect.any(String),
      interpretation: null,
      advice: null,
      deadlineAt: expect.any(String),
      expired: false,
      attempts: 0,
      attemptsLeft: 1,
      maxAttempts: 1,
      promptAvailableAt: expect.any(String),
      ratings: null,
      seriesId: expect.any(String),
      tileIndex: null,
      prompt: null,
      failedAt: null,
      passedOnContest: false,
      contest: null,
      canContest: false,
    });
  });
});

describe('GET /clue-string/history', () => {
  const history = (token, query = '') => api().get(`/api/v1/clue-string/history${query}`).set(bearer(token));

  test('requires a signed-in user', async () => {
    expect((await api().get('/api/v1/clue-string/history')).status).toBe(401);
  });

  test('pages your own readings newest first', async () => {
    const { tokens } = await registerUser();
    const other = await registerUser();
    // With no limit each clue is interpreted before the next is drawn.
    for (let i = 0; i < 5; i += 1) {
      const draw = await generate(tokens.accessToken, `Question number ${i}?`);
      await interpret(tokens.accessToken, draw.body.data.id);
    }
    await generate(other.tokens.accessToken, 'Someone else asking?');

    const first = await history(tokens.accessToken, '?limit=3');
    expect(first.status).toBe(200);
    expect(first.headers['cache-control']).toBe('no-store');
    expect(first.body.data.readings.map((r) => r.question)).toEqual([
      'Question number 4?',
      'Question number 3?',
      'Question number 2?',
    ]);
    expect(Object.keys(first.body.data.readings[0]).sort()).toEqual(['advice', 'attempts', 'attemptsLeft', 'canContest', 'clue', 'contest', 'deadlineAt', 'expired', 'failedAt', 'generatedAt', 'id', 'interpretation', 'maxAttempts', 'passedOnContest', 'prompt', 'promptAvailableAt', 'question', 'ratings', 'seriesId', 'tileIndex']);
    expect(first.body.data.nextCursor).toBe(first.body.data.readings[2].id);

    const second = (await history(tokens.accessToken, `?limit=3&before=${first.body.data.nextCursor}`)).body.data;
    expect(second.readings.map((r) => r.question)).toEqual(['Question number 1?', 'Question number 0?']);
    expect(second.nextCursor).toBeNull();

    const theirs = (await history(other.tokens.accessToken)).body.data;
    expect(theirs.readings.map((r) => r.question)).toEqual(['Someone else asking?']);
  });

  test('validates the cursor and limit', async () => {
    const { tokens } = await registerUser();
    expect((await history(tokens.accessToken)).body.data).toEqual({ readings: [], nextCursor: null });
    expect((await history(tokens.accessToken, '?limit=51')).status).toBe(400);
    expect((await history(tokens.accessToken, '?before=nope')).status).toBe(400);
  });
});

describe('GET /users/me/probation', () => {
  const probation = (token) => api().get('/api/v1/users/me/probation').set(bearer(token));

  test('requires a signed-in user', async () => {
    expect((await api().get('/api/v1/users/me/probation')).status).toBe(401);
  });

  test('a new account has done no readings yet', async () => {
    const { tokens } = await registerUser();
    const res = await probation(tokens.accessToken);
    expect(res.status).toBe(200);
    expect(res.body.data).toEqual({
      status: 'probation',
      readingsDone: 0,
      stage: 'single',
      singlesDone: 0,
      singlesRequired: 10,
      twinsDone: 0,
      twinsRequired: 10,
      practiceDays: 28,
      practiceEndsAt: expect.any(String),
      practiceStartedAt: expect.any(String),
      practiceLate: false,
      restarted: false,
      questionnaireDone: true,
      level1Done: false,
      current: null,
      complete: false,
      inactiveDays: 0,
      restartAdvised: false,
    });
    const days = (new Date(res.body.data.practiceEndsAt) - Date.now()) / (24 * 60 * 60 * 1000);
    expect(days).toBeGreaterThan(27.9);
    expect(days).toBeLessThanOrEqual(28);
  });

  test('Singles and Twins not done within 28 days start again from zero', async () => {
    const { tokens, user } = await registerUser();
    await db.testing.addCompletedSeries(user.id, 1, 4);
    await db.testing.backdateUser(user.id, 29);
    // Those 4 were completed before the restart, so they count no more.
    await db.testing.backdateCompletedSeries(user.id, 29);
    const after = (await probation(tokens.accessToken)).body.data;
    expect(after).toMatchObject({ singlesDone: 0, stage: 'single', restarted: true });
    const days = (new Date(after.practiceEndsAt) - Date.now()) / (24 * 60 * 60 * 1000);
    expect(days).toBeGreaterThan(27.9);
    // Done within the new 28 days: on to the questionnaire and the Level 1.
    await db.testing.completePractice(user.id);
    expect((await probation(tokens.accessToken)).body.data).toMatchObject({ restarted: false, stage: 'level1' });
  });

  test('after 60 days without a reading an apprentice is advised to start again, and can', async () => {
    const { tokens, user } = await registerUser();
    // Past their Singles and Twins, on to the Level 1 (in practice, the 28 days restart them first).
    await db.testing.completePractice(user.id);
    await db.testing.backdateUser(user.id, 61);
    await db.testing.backdateDraws(user.id, 61 * 24 * 60 * 60 * 1000);
    const advised = (await probation(tokens.accessToken)).body.data;
    expect(advised).toMatchObject({ stage: 'level1', restartAdvised: true, inactiveDays: 61 });
    const restarted = await api().post('/api/v1/users/me/probation/restart').set(bearer(tokens.accessToken));
    expect(restarted.status).toBe(200);
    // Started again: no longer inactive.
    expect(restarted.body.data).toMatchObject({ singlesDone: 0, stage: 'single', restartAdvised: false, inactiveDays: 0 });
  });

  test('the dispatcher advises only apprentices with no reading in 60 days, once', async () => {
    const countdowns = require('../src/modules/membership/countdowns');
    const quiet = await registerUser();
    const busy = await registerUser();
    const day = 24 * 60 * 60 * 1000;
    // Past their Singles and Twins (else the 28 days restart them first).
    for (const p of [quiet, busy]) {
      const draw = (await generate(p.tokens.accessToken)).body.data;
      await interpret(p.tokens.accessToken, draw.id);
      await db.testing.completePractice(p.user.id);
      await db.testing.backdateUser(p.user.id, 70);
      await db.testing.backdateDraws(p.user.id, 2 * day);
    }
    // Only the quiet one's last reading is 61 days old.
    await db.testing.backdateDraws(quiet.user.id, 61 * day);
    const first = await countdowns.checkApprentices();
    expect(first.sent).toBe(1);
    expect((await probation(quiet.tokens.accessToken)).body.data.restartAdvised).toBe(true);
    expect((await probation(busy.tokens.accessToken)).body.data.restartAdvised).toBe(false);
    expect((await countdowns.checkApprentices()).sent).toBe(0);
  });

  test('10 Singles, then 10 Twins, the questionnaire, then a Level 1: loose readings do not count', async () => {
    const { tokens, user } = await registerUser();
    const now = async () => (await probation(tokens.accessToken)).body.data;

    // Passed readings outside a Single or Twin are not the apprenticeship.
    await db.testing.addPassedReadings(user.id, 40);
    expect(await now()).toMatchObject({ readingsDone: 40, stage: 'single', singlesDone: 0, complete: false });

    // Singles first: nine are not enough to move on to the Twins.
    await db.testing.addCompletedSeries(user.id, 1, 9);
    expect(await now()).toMatchObject({ stage: 'single', singlesDone: 9, twinsDone: 0, complete: false });
    await db.testing.addCompletedSeries(user.id, 1, 1);
    expect(await now()).toMatchObject({ stage: 'twin', singlesDone: 10, twinsDone: 0, complete: false });
    await db.testing.addCompletedSeries(user.id, 2, 9);
    expect(await now()).toMatchObject({ stage: 'twin', twinsDone: 9, complete: false });
    await db.testing.addCompletedSeries(user.id, 2, 1);
    // The questionnaire was answered at sign-up here: next, a Level 1 series.
    expect(await now()).toMatchObject({ stage: 'level1', singlesDone: 10, twinsDone: 10, level1Done: false, complete: false });
    await db.testing.addCompletedSeries(user.id, 3, 1);
    // Signed up moments ago, and complete: the status stays until they join.
    expect(await now()).toMatchObject({ status: 'probation', stage: 'complete', level1Done: true, complete: true });
  });

  test('each clue goes into the next Single, Twin or Level 1 by itself, in that order; then readings stand alone', async () => {
    const saved = { singles: env.APPRENTICE_SINGLES, twins: env.APPRENTICE_TWINS };
    env.APPRENTICE_SINGLES = 2;
    env.APPRENTICE_TWINS = 2;
    try {
      const { tokens } = await registerUser();
      const now = async () => (await probation(tokens.accessToken)).body.data;
      const draw = async () => (await generate(tokens.accessToken)).body.data;
      const pass = async (d) => (await interpret(tokens.accessToken, d.id)).body.data;

      // A drawn clue opens a Single; its pass completes it.
      const first = await draw();
      expect(first.series).toMatchObject({ length: 1, label: 'Single', status: 'active' });
      expect(await now()).toMatchObject({ stage: 'single', current: { length: 1, label: 'Single', readingsDone: 0 } });
      const judged = await pass(first);
      expect(judged.series).toMatchObject({ length: 1, status: 'completed' });
      expect(judged.probation).toMatchObject({ singlesDone: 1, current: null, complete: false });

      await pass(await draw());
      expect(await now()).toMatchObject({ stage: 'twin', singlesDone: 2, twinsDone: 0 });

      // A Twin's two readings are drawn one after the other, in the same series.
      const twinOne = await draw();
      expect(twinOne.series).toMatchObject({ length: 2, label: 'Twin', status: 'active' });
      await pass(twinOne);
      expect(await now()).toMatchObject({ stage: 'twin', twinsDone: 0, current: { length: 2, readingsDone: 1 } });
      const twinTwo = await draw();
      expect(twinTwo.seriesId).toBe(twinOne.seriesId);
      expect((await pass(twinTwo)).series).toMatchObject({ length: 2, status: 'completed' });
      expect(await now()).toMatchObject({ twinsDone: 1, current: null });

      await pass(await draw());
      await pass(await draw());
      expect(await now()).toMatchObject({ status: 'probation', stage: 'level1', twinsDone: 2, complete: false, readingsDone: 6 });

      // Then a Level 1: three readings in one series.
      const level1 = await draw();
      expect(level1.series).toMatchObject({ length: 3, status: 'active' });
      await pass(level1);
      await pass(await draw());
      expect((await pass(await draw())).series).toMatchObject({ length: 3, status: 'completed' });
      expect(await now()).toMatchObject({ stage: 'complete', level1Done: true, complete: true, readingsDone: 9 });

      // Done: readings until they join stand alone.
      expect((await draw()).series).toBeNull();
    } finally {
      env.APPRENTICE_SINGLES = saved.singles;
      env.APPRENTICE_TWINS = saved.twins;
    }
  });

  test('without a questionnaire at sign-up: it is answered once the Singles and Twins are done, before any more clues', async () => {
    const { tokens, user } = await registerUser({ questionnaireSubmissionId: undefined });
    expect((await probation(tokens.accessToken)).body.data).toMatchObject({ questionnaireDone: false, stage: 'single' });
    await db.testing.completePractice(user.id);
    expect((await probation(tokens.accessToken)).body.data).toMatchObject({ stage: 'questionnaire' });
    const blocked = await generate(tokens.accessToken);
    expect(blocked.status).toBe(409);
    expect(blocked.body.error.code).toBe('QUESTIONNAIRE_FIRST');
    expect(judgeCalls).toHaveLength(0);

    const questions = (await api().get('/api/v1/onboarding/questionnaire')).body.data;
    const body = {
      version: questions.version,
      answers: questions.questions.map((q) =>
        q.multiple ? { questionKey: q.key, optionKeys: [q.options[0].key] } : { questionKey: q.key, optionKey: q.options[0].key },
      ),
    };
    const answered = await api().post('/api/v1/onboarding/questionnaire/me').set(bearer(tokens.accessToken)).send(body);
    expect(answered.status).toBe(201);
    expect((await probation(tokens.accessToken)).body.data).toMatchObject({ questionnaireDone: true, stage: 'level1' });
    expect((await generate(tokens.accessToken)).body.data.series).toMatchObject({ length: 3 });
    const again = await api().post('/api/v1/onboarding/questionnaire/me').set(bearer(tokens.accessToken)).send(body);
    expect(again.body.error.code).toBe('QUESTIONNAIRE_DONE');
  });

  test('joining sends the graduation certificate; a new Creator starts provisional', async () => {
    const { tokens, user } = await registerUser();
    await db.testing.completePractice(user.id);
    // Not before the Level 1.
    const early = await api().post('/api/v1/membership/join').set(bearer(tokens.accessToken)).send({ type: 'creator' });
    expect(early.body.error.code).toBe('PROBATION_INCOMPLETE');
    await db.testing.addCompletedSeries(user.id, 3, 1);
    const { outbox } = require('../src/utils/mailer');
    const joined = await api().post('/api/v1/membership/join').set(bearer(tokens.accessToken)).send({ type: 'creator' });
    expect(joined.status).toBe(201);
    expect(joined.body.data.membership).toMatchObject({ isMember: true, membershipType: 'creator', creatorStage: 'provisional' });
    const mail = outbox.find((m) => m.to === user.email && /graduation certificate/i.test(m.subject));
    expect(mail.text).toContain('CERTIFICATE OF GRADUATION');
    expect(mail.text).toContain('as a Creator');
  });

  test('a failed reading fails its Twin, which starts over; a contest that passes it restores the Twin', async () => {
    const saved = env.APPRENTICE_SINGLES;
    env.APPRENTICE_SINGLES = 0;
    try {
      const { tokens } = await registerUser();
      const now = async () => (await probation(tokens.accessToken)).body.data;
      const draw = async () => (await generate(tokens.accessToken)).body.data;

      const one = await draw();
      await interpret(tokens.accessToken, one.id);
      const two = await draw();
      judgeReply = failReply;
      const failed = (await interpret(tokens.accessToken, two.id)).body.data;
      expect(failed.series).toMatchObject({ length: 2, status: 'failed', revealedCount: 1 });
      expect(failed.probation).toMatchObject({ stage: 'twin', twinsDone: 0, current: null });

      // The next clue starts a new Twin.
      judgeReply = passReply;
      const again = await draw();
      expect(again.series).toMatchObject({ length: 2, status: 'active', revealedCount: 0 });
      expect(again.seriesId).not.toBe(one.seriesId);
      await interpret(tokens.accessToken, again.id);

      // Contesting the failed reading passes it: its Twin is complete after all.
      const contested = await api()
        .post(`/api/v1/clue-string/${two.id}/contest`)
        .set(bearer(tokens.accessToken))
        .send({ text: 'Each bite comes from the clue string and together they answer my question.', source: 'text' });
      expect(contested.status).toBe(201);
      expect(await now()).toMatchObject({ twinsDone: 1, current: { length: 2, readingsDone: 1 } });
    } finally {
      env.APPRENTICE_SINGLES = saved;
    }
  });

  test('a failed draw is not a reading', async () => {
    qrng.fetchHexStrings = async () => ['0102'];
    const { tokens } = await registerUser();
    await generate(tokens.accessToken);
    expect((await probation(tokens.accessToken)).body.data.readingsDone).toBe(0);
  });

  test('members are complete', async () => {
    const { tokens, user } = await registerUser();
    await db.users.update(user.id, { status: 'member' });
    expect((await probation(tokens.accessToken)).body.data).toMatchObject({ status: 'member', complete: true });
  });
});

describe('POST /clue-string/:id/interpretation', () => {
  test('requires a signed-in user', async () => {
    const res = await api()
      .post('/api/v1/clue-string/01900000-0000-7000-8000-000000000000/interpretation')
      .send({ text: INTERPRETATION, source: 'text' });
    expect(res.status).toBe(401);
  });

  test('a pass: the judge sees the question, clue and interpretation; the verdict is saved and shown everywhere', async () => {
    const { tokens } = await registerUser();
    const draw = (await generate(tokens.accessToken)).body.data;

    const res = await interpret(tokens.accessToken, draw.id, { text: INTERPRETATION, source: 'voice' });
    expect(res.status).toBe(201);
    expect(res.body.data.reading).toMatchObject({
      id: draw.id,
      clue: 'HELLOW',
      question: QUESTION,
      interpretation: {
        text: INTERPRETATION,
        source: 'voice',
        verdict: 'pass',
        parts: [
          { part: 'HELL', meaning: 'a hard place' },
          { part: 'OW', meaning: 'pain' },
        ],
        feedback: 'You used every letter and joined the parts into one message.',
      },
    });
    expect(res.body.data.probation).toMatchObject({ readingsDone: 1 });

    const prompt = judgeCalls[0][1].content;
    expect(prompt).toContain(QUESTION);
    expect(prompt).toContain('HELLOW');
    expect(prompt).toContain('the door leads through pain');

    expect((await status(tokens.accessToken)).body.data.lastClue.interpretation.verdict).toBe('pass');
    const history = await api().get('/api/v1/clue-string/history').set(bearer(tokens.accessToken));
    expect(history.body.data.readings[0].interpretation.verdict).toBe('pass');
  });

  test('a fail is saved with feedback and does not count; it closes the reading at once, labelled failed', async () => {
    const { tokens } = await registerUser();
    const draw = (await generate(tokens.accessToken)).body.data;
    expect(draw).toMatchObject({ attemptsLeft: 1, maxAttempts: 1, failedAt: null, contest: null, canContest: false });
    judgeReply = failReply;

    const res = await interpret(tokens.accessToken, draw.id, { text: 'I just feel good about today, nothing more.', source: 'text' });
    expect(res.status).toBe(201);
    // Papolona's advice (why it failed) is hidden until paid for.
    expect(res.body.data.reading.interpretation).toMatchObject({ verdict: 'fail', parts: [], feedback: null });
    expect(res.body.data.reading).toMatchObject({
      advice: { taken: false, price: 10 },
      attempts: 1,
      attemptsLeft: 0,
      failedAt: expect.any(String),
      canContest: true,
      contest: { attempts: 0, attemptsLeft: 2, maxAttempts: 2, until: expect.any(String), lastAt: null },
    });
    const until = new Date(res.body.data.reading.contest.until) - new Date(res.body.data.reading.failedAt);
    expect(until).toBe(2 * 60 * 60 * 1000);
    expect(res.body.data.probation).toMatchObject({ readingsDone: 0, singlesDone: 0, current: null });
    // The Single it was drawn in fails with it.
    expect(res.body.data.series).toMatchObject({ length: 1, status: 'failed' });

    // The Journal status and the readings list show it as contestable too.
    expect((await status(tokens.accessToken)).body.data.lastClue).toMatchObject({
      failedAt: expect.any(String),
      canContest: true,
      contest: { attemptsLeft: 2 },
    });
    const history = await api().get('/api/v1/clue-string/history').set(bearer(tokens.accessToken));
    expect(history.body.data.readings[0]).toMatchObject({ failedAt: expect.any(String), canContest: true });

    // No resubmitting in the Journal: it is judged again only by contesting it.
    judgeReply = passReply;
    const again = await interpret(tokens.accessToken, draw.id);
    expect(again.status).toBe(409);
    expect(again.body.error.code).toBe('NO_ATTEMPTS_LEFT');
    expect(judgeCalls).toHaveLength(1);
    // The apprentice starts a new reading.
    expect((await status(tokens.accessToken)).body.data.canGenerate).toBe(true);
    expect((await generate(tokens.accessToken)).status).toBe(201);
  });

  test('a reading not completed within 2 hours fails: no judgement or prompts, nothing to contest, and a new clue can be drawn', async () => {
    const { tokens, user } = await registerUser();
    const draw = (await generate(tokens.accessToken)).body.data;
    expect(new Date(draw.deadlineAt) - new Date(draw.generatedAt)).toBe(2 * 60 * 60 * 1000);

    await db.testing.backdateDraws(user.id, 2 * 60 * 60 * 1000);

    const late = await interpret(tokens.accessToken, draw.id);
    expect(late.status).toBe(409);
    expect(late.body.error.code).toBe('READING_EXPIRED');
    const prompted = await api().post(`/api/v1/clue-string/${draw.id}/prompt`).set(bearer(tokens.accessToken));
    expect(prompted.body.error.code).toBe('READING_EXPIRED');
    expect(judgeCalls).toHaveLength(0);

    const { body } = await status(tokens.accessToken);
    expect(body.data.lastClue).toMatchObject({ expired: true, attemptsLeft: 0, canContest: false, contest: null });
    expect(body.data.canGenerate).toBe(true);
    expect((await generate(tokens.accessToken)).status).toBe(201);
  });

  test('no limit on readings: many clues in a row', async () => {
    const { tokens } = await registerUser();
    for (let i = 0; i < 8; i += 1) {
      const draw = (await generate(tokens.accessToken)).body.data;
      await interpret(tokens.accessToken, draw.id);
    }
    expect((await status(tokens.accessToken)).body.data.canGenerate).toBe(true);
    expect((await generate(tokens.accessToken)).status).toBe(201);
  });

  test('an uninterpreted clue past its 2 hours no longer blocks the next one', async () => {
    const { tokens, user } = await registerUser();
    await generate(tokens.accessToken);
    expect((await generate(tokens.accessToken)).body.error.code).toBe('INTERPRET_FIRST');
    await db.testing.backdateDraws(user.id, 2 * 60 * 60 * 1000 + 1000);
    expect((await generate(tokens.accessToken)).status).toBe(201);
  });

  test('Papolona\'s advice on a fail costs 10 pennies, once per judgement; a pass\'s feedback is free', async () => {
    const { tokens } = await registerUser();
    const wallet = async () => (await api().get('/api/v1/pennies').set(bearer(tokens.accessToken))).body.data.balance;
    const advice = (id) => api().post(`/api/v1/clue-string/${id}/advice`).set(bearer(tokens.accessToken));
    const contest = (id) =>
      api()
        .post(`/api/v1/clue-string/${id}/contest`)
        .set(bearer(tokens.accessToken))
        .send({ text: 'Each byte comes from the clue string and together they answer my question.', source: 'text' });

    // No advice on a pass: its feedback shows anyway.
    const good = (await generate(tokens.accessToken)).body.data;
    const passed = (await interpret(tokens.accessToken, good.id)).body.data.reading;
    expect(passed.interpretation.feedback).toBe('You used every letter and joined the parts into one message.');
    expect(passed.advice).toBeNull();
    expect((await advice(good.id)).body.error.code).toBe('NO_ADVICE');

    const draw = (await generate(tokens.accessToken)).body.data;
    judgeReply = failReply;
    await interpret(tokens.accessToken, draw.id);
    const before = await wallet();

    const bought = await advice(draw.id);
    expect(bought.status).toBe(201);
    expect(bought.body.data.reading).toMatchObject({
      advice: { taken: true, price: 10 },
      interpretation: { verdict: 'fail', feedback: 'You never used the clue letters.' },
    });
    expect(await wallet()).toBe(before - 10);
    // Seen everywhere the reading is shown, and not charged twice.
    expect((await status(tokens.accessToken)).body.data.lastClue.interpretation.feedback).toBe('You never used the clue letters.');
    expect((await advice(draw.id)).status).toBe(201);
    expect(await wallet()).toBe(before - 10);

    // A contest that fails again has new advice, unpaid.
    const again = (await contest(draw.id)).body.data.reading;
    expect(again).toMatchObject({ advice: { taken: false }, interpretation: { verdict: 'fail', feedback: null } });
    expect((await advice(draw.id)).body.data.reading.interpretation.feedback).toBe('You never used the clue letters.');
    expect(await wallet()).toBe(before - 20);
  });

  test('a failed reading can be contested twice within 2 hours, then it has failed for good: the AI judges it again, no email', async () => {
    const { tokens, user } = await registerUser();
    const draw = (await generate(tokens.accessToken)).body.data;
    const contest = (id, text = 'Each bite comes from the clue string and together they answer my question.') =>
      api().post(`/api/v1/clue-string/${id}/contest`).set(bearer(tokens.accessToken)).send({ text, source: 'text' });

    // Not before it has failed.
    expect((await contest(draw.id)).body.error.code).toBe('CANNOT_CONTEST');
    judgeReply = failReply;
    await interpret(tokens.accessToken, draw.id);
    // A newer reading does not stop it: any failed reading of theirs can be contested.
    const late = (await generate(tokens.accessToken)).body.data;

    expect((await contest(draw.id, 'short')).status).toBe(400);
    const { outbox } = require('../src/utils/mailer');
    const mails = outbox.length;
    const first = await contest(draw.id);
    expect(first.status).toBe(201);
    expect(first.body.data.reading).toMatchObject({
      interpretation: { verdict: 'fail' },
      canContest: true,
      contest: { attempts: 1, attemptsLeft: 1, lastAt: expect.any(String) },
    });
    const second = await contest(draw.id);
    expect(second.body.data.reading).toMatchObject({ canContest: false, contest: { attempts: 2, attemptsLeft: 0 } });
    const third = await contest(draw.id);
    expect(third.status).toBe(409);
    expect(third.body.error.code).toBe('CANNOT_CONTEST');
    expect(judgeCalls).toHaveLength(3);
    expect(outbox.length).toBe(mails);

    // Within 2 hours it can still be contested; past 2 hours it has failed for good.
    await interpret(tokens.accessToken, late.id);
    await db.testing.backdateFailures(user.id, 119 * 60 * 1000);
    expect((await status(tokens.accessToken)).body.data.lastClue).toMatchObject({ canContest: true });
    await db.testing.backdateFailures(user.id, 2 * 60 * 1000);
    const tooLate = await contest(late.id);
    expect(tooLate.status).toBe(409);
    expect(tooLate.body.error.message).toMatch(/failed for good/);

    // Not someone else's reading.
    const other = await registerUser();
    const theirs = await api()
      .post(`/api/v1/clue-string/${draw.id}/contest`)
      .set(bearer(other.tokens.accessToken))
      .send({ text: 'Each bite comes from the clue string and together they answer it.', source: 'text' });
    expect(theirs.status).toBe(404);
  });

  test('a contest that passes makes it a passed reading: it counts, and cannot be judged again', async () => {
    const { tokens } = await registerUser();
    const draw = (await generate(tokens.accessToken)).body.data;
    judgeReply = failReply;
    await interpret(tokens.accessToken, draw.id);

    judgeReply = passReply;
    const res = await api()
      .post(`/api/v1/clue-string/${draw.id}/contest`)
      .set(bearer(tokens.accessToken))
      .send({ text: 'XL is excel, IT is the thing, HF is half: excel at half the thing.', source: 'voice' });
    expect(res.status).toBe(201);
    expect(res.body.data.reading).toMatchObject({
      interpretation: { verdict: 'pass' },
      attempts: 2,
      attemptsLeft: 0,
      expired: false,
      failedAt: expect.any(String),
      passedOnContest: true,
      canContest: false,
      contest: { attempts: 1, attemptsLeft: 0 },
    });
    expect(res.body.data.probation.readingsDone).toBe(1);

    const again = await api()
      .post(`/api/v1/clue-string/${draw.id}/contest`)
      .set(bearer(tokens.accessToken))
      .send({ text: 'XL is excel, IT is the thing, HF is half: excel at half the thing.', source: 'text' });
    expect(again.body.error.code).toBe('CANNOT_CONTEST');
  });

  test('only the latest clue can be interpreted, and only your own', async () => {
    // A failed reading left for a new one cannot be resubmitted any more.
    const { tokens } = await registerUser();
    const first = (await generate(tokens.accessToken)).body.data;
    judgeReply = failReply;
    await interpret(tokens.accessToken, first.id);
    await generate(tokens.accessToken);
    const res = await interpret(tokens.accessToken, first.id);
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('READING_CLOSED');

    const other = await registerUser();
    const theirs = (await generate(other.tokens.accessToken)).body.data;
    expect((await interpret(tokens.accessToken, theirs.id)).body.error.code).toBe('READING_CLOSED');
    expect(judgeCalls).toHaveLength(1);
  });

  test('with no limit, readings follow one another as soon as each is interpreted', async () => {
    const { tokens } = await registerUser();
    const first = (await generate(tokens.accessToken)).body.data;

    // No skipping: the open clue must be interpreted before another is drawn.
    const early = await generate(tokens.accessToken);
    expect(early.status).toBe(409);
    expect(early.body.error.code).toBe('INTERPRET_FIRST');
    expect(early.body.error.details.lastClue.id).toBe(first.id);

    expect((await interpret(tokens.accessToken, first.id)).status).toBe(201);
    const second = await generate(tokens.accessToken);
    expect(second.status).toBe(201);
    expect((await interpret(tokens.accessToken, second.body.data.id)).status).toBe(201);
    expect((await generate(tokens.accessToken)).status).toBe(201);
    expect((await status(tokens.accessToken)).body.data.canGenerate).toBe(false);
  });

  test('retries once on an unusable reply; 502 and nothing saved when the judge keeps failing, so it can be tried again', async () => {
    const { tokens } = await registerUser();
    const draw = (await generate(tokens.accessToken)).body.data;

    judgeReply = 'not json';
    const down = await interpret(tokens.accessToken, draw.id);
    expect(down.status).toBe(502);
    expect(down.body.error.code).toBe('AI_UNAVAILABLE');
    expect((await status(tokens.accessToken)).body.data.lastClue.interpretation).toBeNull();

    judgeReply = (call) => (call === 3 ? 'Here: ' + passReply : '{"verdict": "maybe"}');
    const res = await interpret(tokens.accessToken, draw.id);
    expect(res.status).toBe(201);
    expect(res.body.data.reading.interpretation.verdict).toBe('pass');
  });

  test('rejects an interpretation that is too short, a bad source or a bad id', async () => {
    const { tokens } = await registerUser();
    const draw = (await generate(tokens.accessToken)).body.data;
    expect((await interpret(tokens.accessToken, draw.id, { text: 'HELL', source: 'text' })).status).toBe(400);
    expect((await interpret(tokens.accessToken, draw.id, { text: INTERPRETATION, source: 'video' })).status).toBe(400);
    expect((await interpret(tokens.accessToken, 'nope')).status).toBe(400);
    expect(judgeCalls).toHaveLength(0);
  });
});

describe('judge parseVerdict', () => {
  test('keeps the verdict, cleaned parts and feedback', () => {
    expect(
      judgeAi.parseVerdict(
        JSON.stringify({ verdict: 'fail', parts: [{ part: ' ab ', meaning: ' x ' }, { part: '', meaning: 'y' }, 3], feedback: ' F ' }),
      ),
    ).toEqual({ verdict: 'fail', parts: [{ part: 'AB', meaning: 'x' }], feedback: 'F', eeriness: null, satisfaction: null });
  });

  test('ratings are rounded into 1–10; missing or junk ratings are null', () => {
    const parse = (extra) => judgeAi.parseVerdict(JSON.stringify({ verdict: 'pass', parts: [], feedback: 'F', ...extra }));
    expect(parse({ eeriness: 7.6, satisfaction: '3' })).toMatchObject({ eeriness: 8, satisfaction: 3 });
    expect(parse({ eeriness: 42, satisfaction: -5 })).toMatchObject({ eeriness: 10, satisfaction: 1 });
    expect(parse({ eeriness: 'eerie', satisfaction: null })).toMatchObject({ eeriness: null, satisfaction: null });
  });

  test('null without a pass/fail verdict or without feedback', () => {
    expect(judgeAi.parseVerdict('{"verdict": "maybe", "feedback": "F"}')).toBeNull();
    expect(judgeAi.parseVerdict('{"verdict": "pass", "feedback": " "}')).toBeNull();
    expect(judgeAi.parseVerdict('no json')).toBeNull();
  });
});

describe('reading ratings', () => {
  const rate = (token, id, body) => api().put(`/api/v1/clue-string/${id}/rating`).set(bearer(token)).send(body);

  test('the AI judge rates eeriness and satisfaction with its verdict', async () => {
    const { tokens } = await registerUser();
    const draw = (await generate(tokens.accessToken)).body.data;
    expect(draw.ratings).toBeNull();

    const res = await interpret(tokens.accessToken, draw.id);
    expect(res.body.data.reading.ratings).toEqual({ user: null, ai: { eeriness: 7, satisfaction: 6 } });
    expect(judgeCalls[0][0].content).toMatch(/eeriness/);
  });

  test('the user rates a reading 1–10 and may change it; it shows in the history', async () => {
    const { tokens } = await registerUser();
    const draw = (await generate(tokens.accessToken)).body.data;
    await interpret(tokens.accessToken, draw.id);

    const first = await rate(tokens.accessToken, draw.id, { eeriness: 9, satisfaction: 4 });
    expect(first.status).toBe(200);
    expect(first.body.data.ratings).toMatchObject({
      user: { eeriness: 9, satisfaction: 4 },
      ai: { eeriness: 7, satisfaction: 6 },
    });
    await rate(tokens.accessToken, draw.id, { eeriness: 5, satisfaction: 5 });

    const history = await api().get('/api/v1/clue-string/history').set(bearer(tokens.accessToken));
    expect(history.body.data.readings[0].ratings.user).toMatchObject({ eeriness: 5, satisfaction: 5 });
  });

  test('the app rates satisfaction alone (five stars as 2–10); an earlier eeriness is kept', async () => {
    const { tokens } = await registerUser();
    const draw = (await generate(tokens.accessToken)).body.data;
    await interpret(tokens.accessToken, draw.id);

    const stars = await rate(tokens.accessToken, draw.id, { satisfaction: 8 });
    expect(stars.status).toBe(200);
    expect(stars.body.data.ratings.user).toMatchObject({ eeriness: null, satisfaction: 8 });

    await rate(tokens.accessToken, draw.id, { eeriness: 3, satisfaction: 4 });
    const again = await rate(tokens.accessToken, draw.id, { satisfaction: 10 });
    expect(again.body.data.ratings.user).toMatchObject({ eeriness: 3, satisfaction: 10 });
  });

  test('anyone may draw a clue without a question; it is saved blank', async () => {
    const { tokens } = await registerUser();
    const res = await api().post('/api/v1/clue-string').set(bearer(tokens.accessToken)).send({});
    expect(res.status).toBe(201);
    expect(res.body.data.question).toBe('');
    await interpret(tokens.accessToken, res.body.data.id);
    expect(judgeCalls.at(-1)[1].content).toMatch(/left it blank/);
  });

  test('ratings must be whole numbers 1–10, and only for your own readings', async () => {
    const { tokens } = await registerUser();
    const draw = (await generate(tokens.accessToken)).body.data;
    expect((await rate(tokens.accessToken, draw.id, { eeriness: 0, satisfaction: 5 })).status).toBe(400);
    expect((await rate(tokens.accessToken, draw.id, { eeriness: 11, satisfaction: 5 })).status).toBe(400);
    expect((await rate(tokens.accessToken, draw.id, { eeriness: 5.5, satisfaction: 5 })).status).toBe(400);
    expect((await rate(tokens.accessToken, draw.id, { eeriness: 5 })).status).toBe(400);
    expect((await rate(tokens.accessToken, draw.id, { satisfaction: 0 })).status).toBe(400);

    const other = await registerUser();
    expect((await rate(other.tokens.accessToken, draw.id, { eeriness: 5, satisfaction: 5 })).status).toBe(404);
  });
});

describe('POST /clue-string/:id/prompt', () => {
  const { PROMPTS_PER_MONTH, PROMPT_TIMING } = require('../src/modules/clue/clue.service');
  // The options open five minutes after the draw; most tests skip the wait.
  const realDelay = PROMPT_TIMING.delayMinutes;
  beforeEach(() => {
    PROMPT_TIMING.delayMinutes = 0;
  });
  afterEach(() => {
    PROMPT_TIMING.delayMinutes = realDelay;
  });
  const promptAi = require('../src/modules/clue/prompt.ai');
  const promptReply = JSON.stringify({
    options: [
      { parts: [{ part: 'HELL', meaning: 'a hard place' }, { part: 'OW', meaning: 'a cry of pain' }] },
      { parts: [{ part: 'HE', meaning: 'a man' }, { part: 'LLOW', meaning: 'sounds like low' }] },
      // Does not spell HELLOW: dropped.
      { parts: [{ part: 'HELLO', meaning: 'a greeting' }] },
    ],
  });
  const prompt = (token, id) => api().post(`/api/v1/clue-string/${id}/prompt`).set(bearer(token));

  test('apprentices have 90 a month: the AI offers splits that spell the clue, and tapping again is free', async () => {
    const { tokens } = await registerUser();
    expect((await status(tokens.accessToken)).body.data.prompts).toMatchObject({
      stage: 'apprentice',
      limit: 90,
      used: 0,
      remaining: 90,
      resetsAt: expect.any(String),
    });
    const draw = (await generate(tokens.accessToken)).body.data;
    expect(draw.prompt).toBeNull();
    judgeReply = promptReply;

    const res = await prompt(tokens.accessToken, draw.id);
    expect(res.status).toBe(201);
    expect(res.body.data.reading.prompt).toEqual([
      { parts: [{ part: 'HELL', meaning: 'a hard place' }, { part: 'OW', meaning: 'a cry of pain' }] },
      { parts: [{ part: 'HE', meaning: 'a man' }, { part: 'LLOW', meaning: 'sounds like low' }] },
    ]);
    expect(res.body.data.prompts).toMatchObject({ used: 1, remaining: 89 });
    expect(judgeCalls[0][1].content).toContain('Clue: HELLOW');
    expect(judgeCalls[0][1].content).toContain(QUESTION);

    const again = await prompt(tokens.accessToken, draw.id);
    expect(again.body.data.reading.prompt).toEqual(res.body.data.reading.prompt);
    expect(again.body.data.prompts.used).toBe(1);
    expect(judgeCalls).toHaveLength(1);
    expect((await status(tokens.accessToken)).body.data).toMatchObject({
      lastClue: { prompt: res.body.data.reading.prompt },
      prompts: { used: 1, remaining: 89 },
    });
  });

  test('the options open five minutes after the draw; a failed reading may be prompted to contest it', async () => {
    PROMPT_TIMING.delayMinutes = 5;
    const { tokens } = await registerUser();
    const draw = (await generate(tokens.accessToken)).body.data;
    expect(new Date(draw.promptAvailableAt) - new Date(draw.generatedAt)).toBe(5 * 60 * 1000);

    const early = await prompt(tokens.accessToken, draw.id);
    expect(early.status).toBe(409);
    expect(early.body.error).toMatchObject({ code: 'PROMPT_NOT_YET', details: { promptAvailableAt: draw.promptAvailableAt } });
    expect(judgeCalls).toHaveLength(0);
    expect((await status(tokens.accessToken)).body.data.prompts.used).toBe(0);

    judgeReply = failReply;
    await interpret(tokens.accessToken, draw.id);
    PROMPT_TIMING.delayMinutes = 0;
    judgeReply = promptReply;
    const res = await prompt(tokens.accessToken, draw.id);
    expect(res.status).toBe(201);
    expect(res.body.data.prompts.used).toBe(1);
  });

  test('members have 30 a month', async () => {
    const { tokens, user } = await registerUser();
    await db.users.update(user.id, { status: 'member' });
    expect((await status(tokens.accessToken)).body.data.prompts).toMatchObject({ stage: 'member', limit: 30, remaining: 30 });
  });

  test('once the month is used up: 409 NO_PROMPTS_LEFT, and the AI is not asked', async () => {
    const realLimit = PROMPTS_PER_MONTH.apprentice;
    PROMPTS_PER_MONTH.apprentice = 1;
    try {
      const { tokens } = await registerUser();
      const first = (await generate(tokens.accessToken)).body.data;
      judgeReply = promptReply;
      expect((await prompt(tokens.accessToken, first.id)).status).toBe(201);
      judgeReply = passReply;
      await interpret(tokens.accessToken, first.id);

      const second = (await generate(tokens.accessToken)).body.data;
      const calls = judgeCalls.length;
      const res = await prompt(tokens.accessToken, second.id);
      expect(res.status).toBe(409);
      expect(res.body.error).toMatchObject({ code: 'NO_PROMPTS_LEFT', details: { prompts: { remaining: 0, used: 1 } } });
      expect(judgeCalls).toHaveLength(calls);
    } finally {
      PROMPTS_PER_MONTH.apprentice = realLimit;
    }
  });

  test('only the latest clue, before it is judged', async () => {
    const { tokens } = await registerUser();
    const first = (await generate(tokens.accessToken)).body.data;
    const other = await registerUser();
    expect((await prompt(other.tokens.accessToken, first.id)).body.error.code).toBe('READING_CLOSED');
    await interpret(tokens.accessToken, first.id);
    expect((await prompt(tokens.accessToken, first.id)).body.error.code).toBe('ALREADY_JUDGED');

    expect((await generate(tokens.accessToken)).status).toBe(201);
    expect((await prompt(tokens.accessToken, first.id)).body.error.code).toBe('READING_CLOSED');
  });

  test('502 and nothing used when the AI keeps sending unusable splits', async () => {
    const { tokens } = await registerUser();
    const draw = (await generate(tokens.accessToken)).body.data;
    judgeReply = JSON.stringify({ options: [{ parts: [{ part: 'HELLO', meaning: 'hi' }] }] });
    const res = await prompt(tokens.accessToken, draw.id);
    expect(res.status).toBe(502);
    expect((await status(tokens.accessToken)).body.data).toMatchObject({ lastClue: { prompt: null }, prompts: { used: 0 } });
  });

  test('parseOptions keeps distinct splits that spell the clue, needs at least two', () => {
    const one = { parts: [{ part: 'hell', meaning: 'a hard place ' }, { part: 'o-w', meaning: 'pain' }] };
    const two = { parts: [{ part: 'HE', meaning: 'a man' }, { part: 'LLOW', meaning: 'low' }] };
    expect(promptAi.parseOptions(JSON.stringify({ options: [one, one, two] }), 'HELLOW')).toEqual({
      options: [
        { parts: [{ part: 'HELL', meaning: 'a hard place' }, { part: 'OW', meaning: 'pain' }] },
        { parts: [{ part: 'HE', meaning: 'a man' }, { part: 'LLOW', meaning: 'low' }] },
      ],
    });
    expect(promptAi.parseOptions(JSON.stringify({ options: [one, one] }), 'HELLOW')).toBeNull();
    expect(promptAi.parseOptions(JSON.stringify({ options: [one, { parts: [{ part: 'HE', meaning: '' }, { part: 'LLOW', meaning: 'x' }] }] }), 'HELLOW')).toBeNull();
    expect(promptAi.parseOptions('nope', 'HELLOW')).toBeNull();
  });
});
