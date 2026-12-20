// Plain-English mapping for soundtrack / GBK composition failures (issue #187 item 3).
// Internal revision jargon, JSON error blobs, HTTP 5xx text, and reload/refresh
// advice must never reach the user or the assistant.

export const SOUNDTRACK_USER_MESSAGES = Object.freeze({
  stale: 'The soundtrack could not be added because the music composition changed while it was being generated. Please try again.',
  noAudio: 'The music service finished without producing a soundtrack. Please try again.',
  timeout: 'The music is taking too long to generate. Please try again.',
  unavailable: 'Music generation is not configured on the server.',
  upstream: 'The music service is temporarily unavailable. Please try again in a moment.',
  download: 'The generated soundtrack could not be downloaded. Please try again.',
  limit: 'Music generation limit reached. Please try again later.',
  generic: 'The soundtrack could not be generated. Please try again.',
});

const INTERNAL_JARGON = /expectedRevision|STALE_REVISION|does not match current revision|re-read the composition/i;
const JSON_BLOB = /^\s*[{[]|"error"\s*:|"code"\s*:|"ok"\s*:/;
const RELOAD_ADVICE = /\b(?:please\s+)?(?:reload|refresh)\s+(?:the\s+)?(?:editor|page|tab|app|browser)\b/i;
const NO_AUDIO = /music render produced no audio|produced no audio|no audio(?:\s+was)?\s+(?:produced|returned|available)/i;
const TIMEOUT = /taking too long|timed?\s*out|timeout|ETIMEDOUT|ESOCKETTIMEDOUT|AbortError/i;
const HTTP_5XX = /\b(?:HTTP\s*)?5\d\d\b|Music service error\s*\(\s*5\d\d\s*\)|status(?:Code)?\s*[:=]?\s*5\d\d/i;
const UPSTREAM = /music service error|music service returned no response|upstream|ECONNRESET|ECONNREFUSED|ENOTFOUND|fetch failed/i;
const DOWNLOAD = /could not download the rendered music|download(?:ing)? (?:the )?(?:rendered )?music/i;

function rawText(error) {
  if (error == null) return '';
  if (typeof error === 'string') return error;
  return String(error.message || error.error || error.reason || '');
}

function looksInternal(text) {
  return INTERNAL_JARGON.test(text) || JSON_BLOB.test(text) || RELOAD_ADVICE.test(text);
}

/**
 * True when a GBK/composition error is a stale expectedRevision conflict that
 * should be retried after re-reading the latest revision.
 */
export function isStaleRevisionError(error) {
  if (!error) return false;
  if (error.gbkCode === 'STALE_REVISION' || error.code === 'STALE_REVISION') return true;
  return INTERNAL_JARGON.test(rawText(error));
}

/**
 * Map any soundtrack/composition/render failure to a user-safe sentence.
 * Known validation / quota / unavailable messages are kept when they are
 * already plain English and contain no internal jargon.
 */
export function humanizeSoundtrackError(error) {
  const code = error?.code || null;
  const status = Number(error?.status || error?.httpStatus || 0) || null;
  const text = rawText(error);

  if (code === 'invalid_request' && text && !looksInternal(text)) {
    return { code, status: status || 400, message: text };
  }
  if (code === 'soundtrack_unavailable' && !looksInternal(text)) {
    return { code, status: status || 503, message: text || SOUNDTRACK_USER_MESSAGES.unavailable };
  }
  if (code === 'soundtrack_limit') {
    const message = text && !looksInternal(text) && !/^Music generation limit reached:\s*$/i.test(text)
      ? text.replace(RELOAD_ADVICE, '').trim()
      : SOUNDTRACK_USER_MESSAGES.limit;
    return { code, status: status || 429, message: message || SOUNDTRACK_USER_MESSAGES.limit };
  }

  if (isStaleRevisionError(error) || INTERNAL_JARGON.test(text)) {
    return { code: code || 'soundtrack_failed', status: status || 502, message: SOUNDTRACK_USER_MESSAGES.stale };
  }
  if (code === 'soundtrack_timeout' || TIMEOUT.test(text)) {
    return { code: 'soundtrack_timeout', status: status || 504, message: SOUNDTRACK_USER_MESSAGES.timeout };
  }
  if (NO_AUDIO.test(text)) {
    return { code: code || 'soundtrack_failed', status: status || 502, message: SOUNDTRACK_USER_MESSAGES.noAudio };
  }
  if (DOWNLOAD.test(text)) {
    return { code: code || 'soundtrack_failed', status: status || 502, message: SOUNDTRACK_USER_MESSAGES.download };
  }
  // JSON blobs and other internal payloads are never user-facing. Check these
  // before HTTP mapping: SoundtrackError.status is often 502 even when the
  // failure is an application error, not an upstream outage.
  if (!text || JSON_BLOB.test(text) || RELOAD_ADVICE.test(text)) {
    return { code: code || 'soundtrack_failed', status: status || 500, message: SOUNDTRACK_USER_MESSAGES.generic };
  }
  const httpStatus = Number(error?.httpStatus || 0) || null;
  if ((httpStatus && httpStatus >= 500) || HTTP_5XX.test(text) || UPSTREAM.test(text)) {
    return { code: code || 'soundtrack_failed', status: 502, message: SOUNDTRACK_USER_MESSAGES.upstream };
  }

  // Already a SoundtrackError with a plain sentence: keep it unless it still
  // leaks jargon (handled above) or tells the user to reload.
  if (error?.name === 'SoundtrackError' && !RELOAD_ADVICE.test(text)) {
    return { code: code || 'soundtrack_failed', status: status || 502, message: text };
  }

  return { code: code || 'soundtrack_failed', status: status || 500, message: SOUNDTRACK_USER_MESSAGES.generic };
}

/** User-facing `error` string for HTTP / SSE soundtrack failures. */
export function publicSoundtrackMessage(error) {
  return humanizeSoundtrackError(error).message;
}
