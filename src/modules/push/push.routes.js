const { Router } = require('express');
const { z } = require('zod');
const validate = require('../../middleware/validate');
const { requireAuth } = require('../../middleware/auth');
const { changeLimiter } = require('../../middleware/rateLimit');
const pushService = require('./push.service');

const router = Router();
router.use(requireAuth);

const tokenSchema = z.object({
  token: z.string().min(1).max(200),
  platform: z.enum(['ios', 'android', 'web']).optional(),
});

/**
 * PUT /push/token — { token, platform }: saves this device's Expo push token for the signed-in session
 * (signing out removes it). 400 INVALID_PUSH_TOKEN.
 */
router.put('/token', changeLimiter, validate({ body: tokenSchema }), async (req, res) => {
  res.json({ success: true, data: await pushService.register(req.user, req.sessionId, req.body) });
});

/** DELETE /push/token — { token }: forgets this device's token (push turned off on it). */
router.delete('/token', changeLimiter, validate({ body: tokenSchema.pick({ token: true }) }), async (req, res) => {
  res.json({ success: true, data: await pushService.unregister(req.user, req.body.token) });
});

module.exports = router;
