const env = require('../src/config/env');
const db = require('../src/db');
const { qrng } = require('../src/modules/clue/clue.service');
const judgeAi = require('../src/modules/clue/judge.ai');
const { generator, PROMPT } = require('../src/modules/emblems/image.ai');
const emblems = require('../src/modules/emblems/emblems.service');
const { setupDB, resetData, teardownDB, api, registerUser, bearer } = require('./helpers');

beforeAll(() => setupDB('emblems'));
afterAll(teardownDB);

const real = { fetch: qrng.fetchHexStrings, chat: judgeAi.llm.chat, generate: generator.generate };
const keys = ['QRNG_API_KEY', 'ANTHROPIC_API_KEY', 'OPENAI_API_KEY'];
const saved = Object.fromEntries(keys.map((k) => [k, env[k]]));
let verdict;
let made; // how many images the fake generator was asked for
let finish; // lets a held image finish

const jpeg = Buffer.from('jpeg');

beforeEach(async () => {
  await resetData();
  for (const k of keys) env[k] = 'test-key';
  qrng.fetchHexStrings = async () => ['48656c6c6f2021', '576f726c64'];
  verdict = 'pass';
  judgeAi.llm.chat = async () => JSON.stringify({ verdict, parts: [], feedback: 'Feedback.', eeriness: 5, satisfaction: 5 });
  made = 0;
  generator.generate = async () => {
    made += 1;
    return { jpeg, model: 'fake' };
  };
});
afterEach(async () => {
  finish?.();
  finish = null;
  await emblems.settled();
  qrng.fetchHexStrings = real.fetch;
  judgeAi.llm.chat = real.chat;
  generator.generate = real.generate;
  Object.assign(env, saved);
});

async function member() {
  const { tokens, user } = await registerUser();
  await db.users.promoteToMember(user.id);
  return { token: tokens.accessToken, userId: user.id };
}
const start = (token, length) => api().post('/api/v1/series').set(bearer(token)).send({ length });
const draw = async (token) =>
  (await api().post('/api/v1/clue-string').set(bearer(token)).send({ question: 'Today?' })).body.data;
const interpret = async (token, id, path = 'interpretation') =>
  (
    await api()
      .post(`/api/v1/clue-string/${id}/${path}`)
      .set(bearer(token))
      .send({ text: 'HELL-OW: a hard place, then pain. The way through is hard.', source: 'text' })
  ).body.data;
const list = async (token) => (await api().get('/api/v1/series').set(bearer(token))).body.data.series;
const rowsOf = async (seriesId) => (await db.emblems.bySeries([seriesId]))[seriesId] ?? [];
const minutesOn = (n) => new Date(Date.now() + n * 60 * 1000);

test('the prompt is the generator project’s', () => {
  expect(PROMPT).toMatch(/^Please generate a realistic butterfly image/);
  expect(PROMPT).toContain('COMPOUND EYE DETAIL');
});

test('an image is made only once a reading passes, without holding up its answer', async () => {
  const { token } = await member();
  await start(token, 1);
  const { id } = await draw(token);
  expect(made).toBe(0);

  const real = generator.generate;
  const held = new Promise((resolve) => {
    finish = resolve;
  });
  generator.generate = async () => {
    await held;
    return real();
  };
  // The answer comes while the image is still being made.
  const { series } = await interpret(token, id);
  expect(series).toMatchObject({ status: 'completed', emblems: [{ tileIndex: 0, status: 'pending', url: null }] });

  finish();
  await emblems.settled();
  expect(made).toBe(1);
  const [mine] = await list(token);
  expect(mine.emblems).toEqual([
    {
      tileIndex: 0,
      status: 'ready',
      url: expect.stringContaining(`papolona/emblems/${series.id}/`),
      // A single fills the screen: sent as large as it was made.
      largeUrl: expect.stringContaining('w_2048'),
    },
  ]);
  // Asking again makes nothing more.
  await list(token);
  await emblems.settled();
  expect(made).toBe(1);
});

test('one image for each reading, in the tile it revealed', async () => {
  const { token } = await member();
  await start(token, 2);
  const first = await interpret(token, (await draw(token)).id);
  await emblems.settled();
  expect(first.series.emblems.map((e) => e.tileIndex)).toEqual(first.series.revealedTiles);
  await interpret(token, (await draw(token)).id);
  await emblems.settled();
  const [mine] = await list(token);
  expect(mine.emblems.map((e) => [e.tileIndex, e.status])).toEqual([[0, 'ready'], [1, 'ready']]);
  expect(new Set(mine.emblems.map((e) => e.url)).size).toBe(2);
  expect(mine.emblems[0].largeUrl).toContain('w_1200');
  expect(made).toBe(2);
});

test('a failed reading has none, until a contest passes it', async () => {
  const { token } = await member();
  await start(token, 1);
  const { id } = await draw(token);
  verdict = 'fail';
  const failed = await interpret(token, id);
  await emblems.settled();
  expect(failed.series.emblems).toEqual([]);
  expect(made).toBe(0);

  verdict = 'pass';
  await interpret(token, id, 'contest');
  await emblems.settled();
  expect(made).toBe(1);
  expect((await list(token))[0].emblems).toMatchObject([{ tileIndex: 0, status: 'ready' }]);
});

test('without a key nothing is queued and readings work as before', async () => {
  env.OPENAI_API_KEY = '';
  const { token } = await member();
  await start(token, 1);
  const { series } = await interpret(token, (await draw(token)).id);
  expect(series).toMatchObject({ status: 'completed', emblems: [] });
  expect(await rowsOf(series.id)).toEqual([]);
});

test('a failed image never fails the reading; it is tried three times, then the app keeps its own butterfly', async () => {
  generator.generate = async () => {
    made += 1;
    throw new Error('boom');
  };
  const { token } = await member();
  await start(token, 1);
  const { series } = await interpret(token, (await draw(token)).id);
  expect(series.status).toBe('completed');
  await emblems.settled();
  expect(await rowsOf(series.id)).toMatchObject([{ status: 'pending', attempts: 1, lastError: 'boom' }]);
  // Not again before its time.
  await emblems.makeNext();
  expect(made).toBe(1);

  for (let i = 0; i < 2; i += 1) {
    await db.testing.emblemsDueNow();
    await emblems.makeNext();
  }
  expect(await rowsOf(series.id)).toMatchObject([{ status: 'failed', attempts: 3 }]);
  await db.testing.emblemsDueNow();
  await emblems.makeNext();
  expect(made).toBe(3);
  expect((await list(token))[0].emblems).toEqual([]);
});

test('a wrong key or no credit uses no attempt: the image is made once that is put right', async () => {
  const works = generator.generate;
  generator.generate = async () => {
    throw Object.assign(new Error('Incorrect API key'), { status: 401 });
  };
  const { token } = await member();
  await start(token, 1);
  const { series } = await interpret(token, (await draw(token)).id);
  await emblems.settled();
  for (let i = 0; i < 4; i += 1) {
    await db.testing.emblemsDueNow();
    await emblems.makeNext();
  }
  expect(await rowsOf(series.id)).toMatchObject([{ status: 'pending', attempts: 0 }]);

  generator.generate = works;
  await db.testing.emblemsDueNow();
  await emblems.makeNext();
  expect(await rowsOf(series.id)).toMatchObject([{ status: 'ready', attempts: 1 }]);
});

test('two servers never make the same image; one cut short is taken over', async () => {
  const { token } = await member();
  env.OPENAI_API_KEY = '';
  await start(token, 1);
  const { series } = await interpret(token, (await draw(token)).id);
  await db.emblems.queue(series.id, 0);
  await db.emblems.queue(series.id, 0);
  const claim = (now = new Date()) =>
    db.emblems.claim({ maxAttempts: 3, staleBefore: new Date(now.getTime() - 6 * 60 * 1000) }, now);
  const first = await claim();
  expect(first).toMatchObject({ seriesId: series.id, tileIndex: 0, attempts: 1 });
  expect(await claim()).toBeNull();
  const second = await claim(minutesOn(7));
  expect(second).toMatchObject({ id: first.id, attempts: 2 });
  // The first server's late result is dropped; the second's is kept.
  expect(await db.emblems.markReady(first, { publicId: 'late', model: 'fake' })).toBe(false);
  expect(await db.emblems.markReady(second, { publicId: 'kept', model: 'fake' })).toBe(true);
  expect(await rowsOf(series.id)).toMatchObject([{ status: 'ready', publicId: 'kept' }]);
});
