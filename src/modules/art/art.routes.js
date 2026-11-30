const { Router } = require('express');
const { z } = require('zod');
const validate = require('../../middleware/validate');
const { requireAuth } = require('../../middleware/auth');
const { changeLimiter, messageLimiter } = require('../../middleware/rateLimit');
const { artUpload } = require('../../middleware/upload');
const s = require('../common/schemas');
const artService = require('./art.service');

const router = Router();
router.use(requireAuth);
router.use((_req, res, next) => {
  res.set('Cache-Control', 'no-store');
  next();
});

const idParams = z.object({ id: s.id });

/** GET /art/mine — { artworks: the user's own (as a Creator), editions: those they bought }. */
router.get('/mine', async (req, res) => {
  res.json({ success: true, data: await artService.mine(req.user) });
});

/** POST /art/images — multipart `image` (JPG, PNG or WebP): full Creators upload an artwork's image. */
router.post('/images', changeLimiter, artUpload, async (req, res) => {
  res.status(201).json({ success: true, data: await artService.uploadImage(req.user, req.file) });
});

const createSchema = z.object({
  title: z.string().trim().min(1, 'Give it a title.').max(80, 'Keep the title under 80 characters.'),
  description: z.string().max(1000, 'Keep it under 1,000 characters.').optional(),
  editionSize: z.number().int().optional(),
  priceCents: z.number().int(),
  image: z.object({
    publicId: z.string().min(1).max(300),
    width: z.number().int().positive().optional(),
    height: z.number().int().positive().optional(),
  }),
});

/** POST /art — offers an uploaded image as an edition. Returns { artwork }. 403 FULL_CREATORS_ONLY. */
router.post('/', changeLimiter, validate({ body: createSchema }), async (req, res) => {
  res.status(201).json({ success: true, data: await artService.create(req.user, req.body) });
});

/** GET /art/:id — { artwork }: price, editions sold and left, and the viewer's own edition numbers. */
router.get('/:id', validate({ params: idParams }), async (req, res) => {
  res.json({ success: true, data: await artService.get(req.user, req.params.id) });
});

/** POST /art/:id/buy — the next edition, in pennies. Returns { artwork, edition }. 402, 409 SOLD_OUT. */
router.post('/:id/buy', messageLimiter, validate({ params: idParams }), async (req, res) => {
  res.status(201).json({ success: true, data: await artService.buy(req.user, req.params.id) });
});

/** DELETE /art/:id — the Creator withdraws it: no more editions sell. Returns { artwork }. */
router.delete('/:id', changeLimiter, validate({ params: idParams }), async (req, res) => {
  res.json({ success: true, data: await artService.withdraw(req.user, req.params.id) });
});

module.exports = router;
