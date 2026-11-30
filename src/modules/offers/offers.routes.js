const { Router } = require('express');
const { z } = require('zod');
const validate = require('../../middleware/validate');
const { requireAuth } = require('../../middleware/auth');
const { messageLimiter } = require('../../middleware/rateLimit');
const s = require('../common/schemas');
const offersService = require('./offers.service');

const router = Router();
router.use(requireAuth);
router.use((_req, res, next) => {
  res.set('Cache-Control', 'no-store');
  next();
});

const idParams = z.object({ id: s.id });

/** GET /offers — { received: pending offers on the user's NFTs, sent: their latest offers }. */
router.get('/', async (req, res) => {
  res.json({ success: true, data: await offersService.list(req.user) });
});

const offerSchema = z.object({
  seriesId: s.id,
  amount: z.number().int(),
  message: z.string().max(500, 'Keep it under 500 characters.').optional(),
});

/**
 * POST /offers — { seriesId, amount, message? }: an offer on another member's NFT, holding the pennies.
 * Returns { offer }. 402 NOT_ENOUGH_PENNIES, 404 NFT_NOT_FOUND, 409 OWN_NFT / LISTED_FOR_SALE / OFFER_PENDING.
 */
router.post('/', messageLimiter, validate({ body: offerSchema }), async (req, res) => {
  res.status(201).json({ success: true, data: await offersService.make(req.user, req.body) });
});

/** POST /offers/:id/accept — the owner sells: returns the user's offers. 403 for non-active members. */
router.post('/:id/accept', messageLimiter, validate({ params: idParams }), async (req, res) => {
  res.json({ success: true, data: await offersService.accept(req.user, req.params.id) });
});

/** POST /offers/:id/decline — the owner says no; the pennies go back. */
router.post('/:id/decline', messageLimiter, validate({ params: idParams }), async (req, res) => {
  res.json({ success: true, data: await offersService.decline(req.user, req.params.id) });
});

/** POST /offers/:id/withdraw — the buyer takes it back; their pennies come back. */
router.post('/:id/withdraw', messageLimiter, validate({ params: idParams }), async (req, res) => {
  res.json({ success: true, data: await offersService.withdraw(req.user, req.params.id) });
});

module.exports = router;
