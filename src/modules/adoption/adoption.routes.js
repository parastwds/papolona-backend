const { Router } = require('express');
const { z } = require('zod');
const validate = require('../../middleware/validate');
const { requireAuth } = require('../../middleware/auth');
const { messageLimiter } = require('../../middleware/rateLimit');
const s = require('../common/schemas');
const adoption = require('./adoption.service');

const router = Router();
router.use(requireAuth);
router.use((_req, res, next) => {
  res.set('Cache-Control', 'no-store');
  next();
});

const idParams = z.object({ id: s.id });
const listQuery = z.object({
  before: z.iso.datetime({ offset: true }).optional(),
  limit: z.coerce.number().int().min(1).max(60).optional(),
});

/**
 * GET /adoption?before&limit — series open to adoption (protection over, not converted), the most
 * recently completed first: { items: [{ series, maker, openSince }], nextBefore, canAdopt, protectionDays,
 * noticeHours, explorerSharePercent }.
 */
router.get('/', validate({ query: listQuery }), async (req, res) => {
  const { before, limit } = req.validatedQuery ?? req.query;
  res.json({
    success: true,
    data: await adoption.available(req.user, { before: before ? new Date(before) : null, limit: limit ? Number(limit) : 30 }),
  });
});

/** GET /adoption/requests — Collectors asking to see the user's readings, waiting: { requests }. */
router.get('/requests', async (req, res) => {
  res.json({ success: true, data: await adoption.pendingForOwner(req.user) });
});

/** POST /adoption/requests/:id/approve — reveals the series' readings to the Collector. */
router.post('/requests/:id/approve', messageLimiter, validate({ params: idParams }), async (req, res) => {
  res.json({ success: true, data: await adoption.answer(req.user, req.validatedParams.id, true) });
});

/** POST /adoption/requests/:id/deny — keeps them hidden. The Collector may still adopt it. */
router.post('/requests/:id/deny', messageLimiter, validate({ params: idParams }), async (req, res) => {
  res.json({ success: true, data: await adoption.answer(req.user, req.validatedParams.id, false) });
});

/** GET /adoption/:id — one series as adoption sees it (see adoption.service detail). */
router.get('/:id', validate({ params: idParams }), async (req, res) => {
  res.json({ success: true, data: await adoption.detail(req.user, req.validatedParams.id) });
});

/** POST /adoption/:id/request — a Collector's notice: asks the owner to reveal the readings. */
router.post('/:id/request', messageLimiter, validate({ params: idParams }), async (req, res) => {
  res.status(201).json({ success: true, data: await adoption.requestReveal(req.user, req.validatedParams.id) });
});

/** POST /adoption/:id/adopt — pays the conversion fee: the series becomes the Collector's NFT. */
router.post('/:id/adopt', validate({ params: idParams }), async (req, res) => {
  res.json({ success: true, data: await adoption.adopt(req.user, req.validatedParams.id) });
});

module.exports = router;
