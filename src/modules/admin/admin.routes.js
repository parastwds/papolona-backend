const { Router } = require('express');
const { z } = require('zod');
const db = require('../../db');
const ApiError = require('../../utils/ApiError');
const validate = require('../../middleware/validate');
const { requireAuth, requireAdmin } = require('../../middleware/auth');
const membershipService = require('../membership/membership.service');
const { untilFrom } = require('../membership/creativeInvestor');

/** The Papolona team's tools (role 'admin' only). */
const router = Router();
router.use(requireAuth, requireAdmin);
router.use((_req, res, next) => {
  res.set('Cache-Control', 'no-store');
  next();
});

async function memberByEmail(email) {
  const user = await db.users.findByEmail(email.trim().toLowerCase());
  if (!user) throw ApiError.notFound('USER_NOT_FOUND', 'No account has that email.');
  if (user.status !== 'member') throw ApiError.badRequest('NOT_A_MEMBER', 'Only members can be Creative Investors.');
  return user;
}

const view = (user) => ({ id: user.id, name: user.name, email: user.email, creativeInvestorUntil: user.creativeInvestorUntil });

const grantSchema = z.object({
  email: z.string().email(),
  // What qualified them, for the log: e.g. "Enigma Prism original, invoice 123".
  reason: z.string().trim().max(300).default(''),
  // When it was earned (the purchase date); now by default. It lasts CREATIVE_INVESTOR_MONTHS from then.
  from: z.coerce.date().optional(),
});

/**
 * POST /admin/creative-investors — { email, reason?, from? }: makes a member a Creative Investor, e.g. once
 * their purchase of Mark Dolamore original art worth at least CREATIVE_INVESTOR_CENTS is confirmed. Extends
 * a current status rather than shortening it. Emails and notifies them. Returns { user }.
 * 403 ADMIN_ONLY, 404 USER_NOT_FOUND, 400 NOT_A_MEMBER.
 */
router.post('/creative-investors', validate({ body: grantSchema }), async (req, res) => {
  const user = await memberByEmail(req.body.email);
  const until = untilFrom(req.body.from ?? new Date());
  if (until <= new Date()) throw ApiError.badRequest('ALREADY_ENDED', 'A status earned then would already have ended.');
  const updated = await membershipService.grantCreativeInvestor(user, {
    until,
    reason: req.body.reason || `granted by ${req.user.id}`,
  });
  res.status(201).json({ success: true, data: { user: view(updated) } });
});

/** DELETE /admin/creative-investors — { email }: ends the status now. Returns { user }. */
router.delete('/creative-investors', validate({ body: z.object({ email: z.string().email() }) }), async (req, res) => {
  const user = await memberByEmail(req.body.email);
  res.json({ success: true, data: { user: view(await membershipService.revokeCreativeInvestor(user)) } });
});

module.exports = router;
