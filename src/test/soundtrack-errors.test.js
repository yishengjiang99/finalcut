// Soundtrack error humanization + stale-revision retry. Pure / mocked: no
// child_process ffmpeg, no network.
import { describe, it, expect, beforeEach, vi } from 'vitest';
import {
  generateSoundtrack, parseSoundtrackRequest, _clearSoundtrackCache,
} from '../../server/tools/gbk-soundtrack-tool.js';
import {
  humanizeSoundtrackError,
  isStaleRevisionError,
  publicSoundtrackMessage,
  SOUNDTRACK_USER_MESSAGES,
} from '../server/soundtrackErrors.js';
import { SOUNDTRACK_GUIDANCE } from '../server/soundtrackTool.js';

const WAV = new Uint8Array([82, 73, 70, 70]);
const JARGON = /expectedRevision|STALE_REVISION|does not match current revision|re-read the composition/i;
const RELOAD = /(reload|refresh) the (editor|page|tab|app)/i;

function mockGbkStateful(handlers = {}) {
  const counts = {};
  const calls = [];
  const reply = (id, result) => ({
    ok: true, status: 200, headers: { get: (h) => (h === 'mcp-session-id' ? 'sess-1' : null) },
    text: async () => `event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', id, result })}\n\n`,
  });
  const tool = (data) => ({ structuredContent: data, content: [{ type: 'text', text: JSON.stringify(data) }] });
  const errorResult = (code, message) => ({ isError: true, content: [{ type: 'text', text: JSON.stringify({ ok: false, error: { code, message } }) }] });
  const defaults = {
    gbk_create_composition: () => tool({ compositionId: 'c1', revision: 1, bars: 8 }),
    gbk_get_composition: () => tool({ compositionId: 'c1', revision: 2 }),
    gbk_edit_composition: () => tool({ compositionId: 'c1', revision: 2 }),
    gbk_render_composition: () => tool({ jobId: 'j1', status: 'completed' }),
    gbk_get_render_status: () => tool({ jobId: 'j1', status: 'completed' }),
    gbk_get_artifacts: () => tool({ latest: { wav: { downloadUrl: 'https://gbk.test/a.wav', mimeType: 'audio/wav', sha256: 'abc' } } }),
  };
  const fetchImpl = vi.fn(async (url, init) => {
    if (!init?.body) return { ok: true, arrayBuffer: async () => WAV.buffer };
    const msg = JSON.parse(init.body);
    if (msg.method === 'initialize') return reply(msg.id, { protocolVersion: '2025-06-18' });
    if (!msg.id) return { ok: true, status: 202, headers: { get: () => null } };
    const name = msg.params.name;
    counts[name] = (counts[name] || 0) + 1;
    calls.push({ name, args: msg.params.arguments });
    const handler = handlers[name] || defaults[name];
    return reply(msg.id, handler(counts[name], msg.params.arguments, { tool, errorResult }));
  });
  return { fetchImpl, counts, calls };
}

const deps = (m) => ({ fetchImpl: m.fetchImpl, token: 'svc-token', url: 'https://gbk.test/mcp', sleep: async () => {}, env: {} });
const req = (over = {}) => parseSoundtrackRequest({ prompt: 'calm piano', style: 'ambient', duration_seconds: 20, ...over });

describe('stale revision re-read and retry', () => {
  beforeEach(() => _clearSoundtrackCache());

  it('re-reads the latest composition revision and retries the edit once', async () => {
    const m = mockGbkStateful({
      gbk_get_composition: (_n, args, { tool }) => {
        expect(args).toEqual({ compositionId: 'c1' });
        return tool({ compositionId: 'c1', revision: 2 });
      },
      gbk_edit_composition: (n, _args, { tool, errorResult }) => (n === 1
        ? errorResult('STALE_REVISION', 'expectedRevision 1 does not match current revision 2; re-read the composition and retry')
        : tool({ compositionId: 'c1', revision: 3 })),
    });
    const out = await generateSoundtrack(req(), deps(m));
    expect(Buffer.from(out.bytes)).toEqual(Buffer.from(WAV));
    expect(m.counts.gbk_get_composition).toBe(1);
    expect(m.counts.gbk_edit_composition).toBe(2);
    const edits = m.calls.filter(c => c.name === 'gbk_edit_composition');
    expect(edits[0].args.expectedRevision).toBe(1);
    expect(edits[1].args.expectedRevision).toBe(2);
  });

  it('retries when the stale conflict is only in the error text, not the GBK code', async () => {
    const m = mockGbkStateful({
      gbk_edit_composition: (n, _args, { tool, errorResult }) => (n === 1
        ? errorResult('CONFLICT', 'expectedRevision 1 does not match current revision 2; re-read the composition and retry')
        : tool({ compositionId: 'c1', revision: 3 })),
    });
    const out = await generateSoundtrack(req(), deps(m));
    expect(Buffer.from(out.bytes)).toEqual(Buffer.from(WAV));
    expect(m.counts.gbk_edit_composition).toBe(2);
  });

  it('falls back to an idempotent create re-read when get_composition is unavailable', async () => {
    const m = mockGbkStateful({
      gbk_create_composition: (n, _args, { tool }) => tool({ compositionId: 'c1', revision: n === 1 ? 1 : 2, bars: 8 }),
      gbk_get_composition: (_n, _args, { errorResult }) => errorResult('UNKNOWN_TOOL', 'gbk_get_composition is not available'),
      gbk_edit_composition: (n, _args, { tool, errorResult }) => (n === 1
        ? errorResult('STALE_REVISION', 'expectedRevision 1 does not match current revision 2; re-read the composition and retry')
        : tool({ compositionId: 'c1', revision: 3 })),
    });
    const out = await generateSoundtrack(req(), deps(m));
    expect(Buffer.from(out.bytes)).toEqual(Buffer.from(WAV));
    expect(m.counts.gbk_create_composition).toBe(2);
    expect(m.counts.gbk_edit_composition).toBe(2);
    expect(m.calls.filter(c => c.name === 'gbk_edit_composition')[1].args.expectedRevision).toBe(2);
  });

  it('does not retry a non-stale edit failure, and humanizes the leftover error', async () => {
    const m = mockGbkStateful({
      gbk_edit_composition: (_n, _args, { errorResult }) => errorResult('INVALID_ARGUMENT', '{"ok":false,"error":{"code":"INVALID_ARGUMENT"}}'),
    });
    await expect(generateSoundtrack(req(), deps(m))).rejects.toMatchObject({
      code: 'soundtrack_failed',
      message: SOUNDTRACK_USER_MESSAGES.generic,
    });
    expect(m.counts.gbk_edit_composition).toBe(1);
    expect(m.counts.gbk_get_composition).toBeUndefined();
  });

  it('humanizes a second stale failure instead of leaking revision jargon', async () => {
    const m = mockGbkStateful({
      gbk_edit_composition: (_n, _args, { errorResult }) => errorResult(
        'STALE_REVISION',
        'expectedRevision 1 does not match current revision 2; re-read the composition and retry',
      ),
    });
    await expect(generateSoundtrack(req(), deps(m))).rejects.toSatisfy((err) => {
      expect(err.code).toBe('soundtrack_failed');
      expect(err.message).toBe(SOUNDTRACK_USER_MESSAGES.stale);
      expect(err.message).not.toMatch(JARGON);
      expect(err.message).not.toMatch(RELOAD);
      return true;
    });
    expect(m.counts.gbk_edit_composition).toBe(2);
  });
});

describe('plain-English soundtrack error mapping', () => {
  it('strips expectedRevision / STALE_REVISION jargon', () => {
    const mapped = humanizeSoundtrackError({
      code: 'soundtrack_failed',
      gbkCode: 'STALE_REVISION',
      message: 'expectedRevision 1 does not match current revision 2; re-read the composition and retry',
    });
    expect(mapped.message).toBe(SOUNDTRACK_USER_MESSAGES.stale);
    expect(mapped.message).not.toMatch(JARGON);
    expect(isStaleRevisionError({ message: 'expectedRevision 4 does not match current revision 5' })).toBe(true);
  });

  it('maps empty-render, HTTP 5xx, timeouts, and JSON blobs without reload advice', () => {
    const cases = [
      [{ message: 'Music render produced no audio' }, SOUNDTRACK_USER_MESSAGES.noAudio],
      [{ message: 'Music service error (503)', status: 502, httpStatus: 503 }, SOUNDTRACK_USER_MESSAGES.upstream],
      [{ message: 'HTTP 500 Internal Server Error' }, SOUNDTRACK_USER_MESSAGES.upstream],
      [{ code: 'soundtrack_timeout', message: 'The music is taking too long to render; please ask again' }, SOUNDTRACK_USER_MESSAGES.timeout],
      [{ message: '{"ok":false,"error":{"code":"STALE_REVISION","message":"expectedRevision 1"}}' }, SOUNDTRACK_USER_MESSAGES.stale],
      [{ message: 'Please reload the editor and try again' }, SOUNDTRACK_USER_MESSAGES.generic],
    ];
    for (const [input, want] of cases) {
      const message = publicSoundtrackMessage(input);
      expect(message).toBe(want);
      expect(message).not.toMatch(JARGON);
      expect(message).not.toMatch(RELOAD);
      expect(message).not.toMatch(/^\s*[{[]/);
    }
  });

  it('keeps already-plain quota and validation messages', () => {
    expect(publicSoundtrackMessage({
      name: 'SoundtrackError', code: 'invalid_request', status: 400, message: 'A soundtrack prompt is required',
    })).toBe('A soundtrack prompt is required');
    expect(publicSoundtrackMessage({
      name: 'SoundtrackError', code: 'soundtrack_limit', status: 429, message: 'Music generation limit reached: daily renders used',
    })).toMatch(/limit reached/i);
  });
});

describe('soundtrack recovery guidance', () => {
  it('never advises reloading or refreshing after a soundtrack failure', () => {
    expect(SOUNDTRACK_GUIDANCE).toMatch(/try again/i);
    expect(SOUNDTRACK_GUIDANCE).toMatch(/Never tell the user to reload the editor, refresh the page/i);
    expect(SOUNDTRACK_GUIDANCE).not.toMatch(/please reload the editor/i);
    expect(SOUNDTRACK_GUIDANCE).toMatch(/expectedRevision/);
    expect(SOUNDTRACK_GUIDANCE).toMatch(/STALE_REVISION/);
  });
});
