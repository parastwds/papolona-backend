const fs = require('fs');
const path = require('path');
const OpenAI = require('openai');
const env = require('../../config/env');

/**
 * The emblem image generator (from the openai-image-generator project): sends the prompt in butterfly.txt
 * to OpenAI exactly as written. The prompt asks for a new butterfly every time. Edit that file to change it.
 */

const DEFAULT_MODEL = 'gpt-image-2.6-sunburst';
// Large and high quality, so small details like the eyes get enough pixels.
const SIZE = '2048x2048';
const QUALITY = 'high';
// JPEG keeps the full size at about a third of the PNG's file size. 100 is the least compressed.
const JPEG_QUALITY = 95;
// An image takes a couple of minutes. Below Vercel's 300-second limit, with time left to store it.
const TIMEOUT_MS = 240 * 1000;

const PROMPT = fs.readFileSync(path.join(__dirname, 'butterfly.txt'), 'utf8').trim();

const model = () => env.OPENAI_IMAGE_MODEL || DEFAULT_MODEL;

/** The model call. Kept on an object so tests can replace it. */
const generator = {
  /** One new butterfly. Resolves to { jpeg, model }. */
  async generate() {
    // No retries here: each one is paid for, and emblems.service counts and spaces them.
    const client = new OpenAI({ apiKey: env.OPENAI_API_KEY, timeout: TIMEOUT_MS, maxRetries: 0 });
    const result = await client.images.generate({
      model: model(),
      prompt: PROMPT,
      size: SIZE,
      quality: QUALITY,
      output_format: 'jpeg',
      output_compression: JPEG_QUALITY,
    });
    const b64 = result.data?.[0]?.b64_json;
    if (!b64) throw new Error('OpenAI did not return image data.');
    return { jpeg: Buffer.from(b64, 'base64'), model: model() };
  },
};

module.exports = { generator, PROMPT };
