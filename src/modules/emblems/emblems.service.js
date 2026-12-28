const { waitUntil } = require('@vercel/functions');
const env = require('../../config/env');
const db = require('../../db');
const logger = require('../../utils/logger');
const storage = require('../../utils/storage');
const { generator } = require('./image.ai');

/**
 * Emblem images: every reading the judge passes in a series earns one butterfly, made for it by OpenAI and
 * kept on Cloudinary. It is queued as the reading passes (never before) and made in the background, as it
 * takes a couple of minutes: the reading's answer does not wait. The app shows it once it is ready.
 *
 * An image that fails is tried again, MAX_ATTEMPTS times in all; then its tile keeps the butterfly bundled
 * in the app, as every tile did before (and does while OPENAI_API_KEY is unset). The queue moves on when a
 * reading passes, when the app asks for a series still waiting for one, and every minute on an always-on
 * server.
 */

const MINUTE = 60 * 1000;
const MAX_ATTEMPTS = 3;
// How many are made at once by one server.
const MAX_AT_ONCE = 3;
const RETRY_MS = MINUTE;
// OpenAI refuses the account rather than the image (a wrong key, no credit, too many requests): tried again
// later, and not counted as an attempt.
const ACCOUNT_ERRORS = [401, 403, 429];
const ACCOUNT_RETRY_MS = 2 * MINUTE;
// Longer than an attempt can take (see image.ai's timeout).
const STALE_MS = 6 * MINUTE;
// How long the app is told to wait for one; after that it shows the bundled butterfly until it is ready.
const WAIT_MS = 20 * MINUTE;
// The widths the app is sent: in a set, and full screen, where a single fills the screen and is zoomed to
// twice that (2048 is as made).
const TILE_WIDTH = 512;
const largeWidth = (length) => (length === 1 ? 2048 : 1200);

const enabled = () => Boolean(env.OPENAI_API_KEY) && storage.canStore();

let atWork = 0;

/** Makes the next image due, if any. Resolves to whether there was one. Never throws. */
async function makeNext() {
  if (!enabled() || atWork >= MAX_AT_ONCE) return false;
  atWork += 1;
  try {
    const now = new Date();
    const job = await db.emblems.claim({ maxAttempts: MAX_ATTEMPTS, staleBefore: new Date(now.getTime() - STALE_MS) }, now);
    if (!job) return false;
    try {
      const { jpeg, model } = await generator.generate();
      const { publicId } = await storage.saveEmblemImage(jpeg, job.seriesId);
      await db.emblems.markReady(job, { publicId, model });
      logger.info(`Emblem image ready: series ${job.seriesId}, tile ${job.tileIndex}`);
    } catch (err) {
      const accountError = ACCOUNT_ERRORS.includes(err.status);
      const again = accountError || job.attempts < MAX_ATTEMPTS;
      logger.error(`Emblem image for series ${job.seriesId}, tile ${job.tileIndex} failed (attempt ${job.attempts})`, err.message);
      await db.emblems.markFailed(job, {
        error: String(err.message).slice(0, 500),
        retryAt: again ? new Date(Date.now() + (accountError ? ACCOUNT_RETRY_MS : RETRY_MS)) : null,
        counted: !accountError,
      });
    }
    return true;
  } catch (err) {
    logger.error('Emblem image queue failed', err.message);
    return false;
  } finally {
    atWork -= 1;
  }
}

// The images being made, so tests can wait for them.
const running = new Set();

/** Makes the next image due without waiting for it. On Vercel, keeps the function alive until it is done. */
function kick() {
  if (!enabled() || atWork >= MAX_AT_ONCE) return;
  const work = makeNext().finally(() => running.delete(work));
  running.add(work);
  waitUntil(work);
}

const settled = async () => {
  while (running.size) await Promise.all(running);
};

/** A reading passed and revealed `tileIndex`: its image is queued and started. Never fails the reading. */
async function onRevealed(seriesId, tileIndex) {
  if (!enabled()) return;
  try {
    await db.emblems.queue(seriesId, tileIndex);
    kick();
  } catch (err) {
    logger.error(`Emblem image for series ${seriesId} could not be queued`, err.message);
  }
}

/** The images of one series for the app: [{ tileIndex, status: 'pending' | 'ready', url, largeUrl }]. */
const toPublic = (rows, now) =>
  rows
    .filter((r) => r.status === 'ready' || (r.status !== 'failed' && now - new Date(r.createdAt) < WAIT_MS))
    .map((r) =>
      r.status === 'ready'
        ? {
            tileIndex: r.tileIndex,
            status: 'ready',
            url: storage.emblemImageUrl(r.publicId, TILE_WIDTH),
            largeUrl: storage.emblemImageUrl(r.publicId, largeWidth(r.length)),
          }
        : { tileIndex: r.tileIndex, status: 'pending', url: null, largeUrl: null },
    );

/** The images of these series for the app, by series id. Moves the queue on if one is still to be made. */
async function bySeries(seriesIds, now = new Date()) {
  const rows = await db.emblems.bySeries(seriesIds);
  if (Object.values(rows).some((list) => list.some((r) => r.status === 'pending' || r.status === 'generating'))) kick();
  return Object.fromEntries(Object.entries(rows).map(([id, list]) => [id, toPublic(list, now)]));
}

module.exports = { onRevealed, bySeries, kick, makeNext, settled, enabled, MAX_ATTEMPTS };
