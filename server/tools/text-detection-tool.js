// Text location for the web editor's recolor_text tool: one vision call to the
// same xAI chat-completions endpoint the chat itself uses, asking for the
// text blocks baked into a still photo — the words, a tight bounding box per
// block (as fractions of the image size) and each block's dominant glyph
// colour. The recolor itself runs in the browser (see src/textRecolor.js);
// this call only locates. There is no OCR engine anywhere in the stack
// (checked: no tesseract/OCR dependency; src/server/iosVisionTools.js is
// iOS-only on-device Vision for horizon/thumbnail picks), and the chat model
// already reads images, so a strict-JSON vision prompt is the lightest
// reliable route that exists here.
import { XAI_API_TOKEN } from '../../src/server/config.js';
import { XAI_CHAT_MODEL, XAI_CHAT_COMPLETIONS_URL } from '../../src/server/xai.js';
import { sanitizeRelativeRegions } from '../../src/textRecolor.js';

export class TextDetectionError extends Error {
  constructor(code, status, message) {
    super(message);
    this.name = 'TextDetectionError';
    this.code = code;
    this.status = status;
  }
}

const unavailable = () => new TextDetectionError(
  'text_detection_unavailable', 503, 'Text detection is not set up on the server'
);
const failed = () => new TextDetectionError(
  'text_detection_failed', 502, 'Text detection failed'
);

export const TEXT_DETECTION_PROMPT = [
  'You are locating text that is printed or written in the attached photo.',
  'Reply with JSON only, no markdown, in exactly this shape:',
  '{"regions":[{"text":"the words in this block","x":0.0,"y":0.0,"w":0.0,"h":0.0,"color":"#rrggbb"}]}',
  'Rules:',
  '- One region per separate block of text (a line or a word group in one colour).',
  '- x and y are the top-left corner of the block, w and h its size, all as fractions of the image width and height between 0 and 1. The box must hug the glyphs tightly.',
  '- color is the dominant colour of the glyph strokes themselves (not the background), as a hex value.',
  '- If the photo contains no text at all, reply {"regions":[]}.',
].join('\n');

/** Pull the JSON object out of a model reply that may carry code fences or prose. */
export function parseDetectionReply(content) {
  if (typeof content !== 'string') return null;
  const start = content.indexOf('{');
  const end = content.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  try {
    return JSON.parse(content.slice(start, end + 1));
  } catch {
    return null;
  }
}

/**
 * Locate text in a still image.
 * @param {Buffer|Uint8Array} bytes raw image bytes
 * @param {{ contentType?: string, apiKey?: string, model?: string, fetchImpl?: Function }} [options]
 * @returns {Promise<Array<{text,x,y,w,h,color}>>} sanitised relative regions (possibly empty)
 */
export async function detectTextRegions(bytes, options = {}) {
  const apiKey = options.apiKey ?? XAI_API_TOKEN;
  if (!apiKey) throw unavailable();
  const fetchImpl = options.fetchImpl || globalThis.fetch;
  if (typeof fetchImpl !== 'function') throw failed();
  const contentType = typeof options.contentType === 'string' && options.contentType.startsWith('image/')
    ? options.contentType
    : 'image/png';
  const dataUrl = `data:${contentType};base64,${Buffer.from(bytes).toString('base64')}`;
  let response;
  try {
    response = await fetchImpl(options.url || XAI_CHAT_COMPLETIONS_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model: options.model || XAI_CHAT_MODEL,
        temperature: 0,
        messages: [{
          role: 'user',
          content: [
            { type: 'text', text: TEXT_DETECTION_PROMPT },
            { type: 'image_url', image_url: { url: dataUrl, detail: 'high' } },
          ],
        }],
      }),
    });
  } catch {
    throw failed();
  }
  if (!response || !response.ok) throw failed();
  let payload;
  try {
    payload = await response.json();
  } catch {
    throw failed();
  }
  const content = payload?.choices?.[0]?.message?.content;
  const parsed = parseDetectionReply(content);
  if (!parsed) throw failed();
  return sanitizeRelativeRegions(parsed.regions);
}
