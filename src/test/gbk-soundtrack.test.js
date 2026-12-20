// add_soundtrack server flow against a mocked GBK MCP (no network, no credentials).
import { describe, it, expect, beforeEach, vi } from 'vitest';
import {
  generateSoundtrack, parseSoundtrackRequest, SoundtrackError, _clearSoundtrackCache,
} from '../../server/tools/gbk-soundtrack-tool.js';
import { offeredToolsFor } from '../server/toolsSchema.js';
import { STILL_VIDEO_PHOTOS_MIN_BUILD } from '../server/iosToolAllowlist.js';
import { soundtrackPrompt } from '../soundtrackPrompt.js';

const WAV = new Uint8Array([82, 73, 70, 70]);

function mockGbk({ toolResults = {}, renderStatuses = ['running', 'completed'] } = {}) {
  const calls = [];
  let statusIdx = 0;
  const reply = (id, result, sse) => ({
    ok: true, status: 200, headers: { get: (h) => (h === 'mcp-session-id' ? 'sess-1' : null) },
    text: async () => {
      const json = JSON.stringify({ jsonrpc: '2.0', id, result });
      return sse ? `event: message\ndata: ${json}\n\n` : json;
    },
  });
  const tool = (data) => ({ structuredContent: data, content: [{ type: 'text', text: JSON.stringify(data) }] });
  const fetchImpl = vi.fn(async (url, init) => {
    if (url === 'https://gbk.test/a.wav') return { ok: true, arrayBuffer: async () => WAV.buffer };
    const msg = JSON.parse(init.body);
    calls.push({ msg, headers: init.headers });
    if (msg.method === 'initialize') return reply(msg.id, { protocolVersion: '2025-06-18' });
    if (!msg.id) return { ok: true, status: 202, headers: { get: () => null } };
    const name = msg.params.name;
    if (toolResults[name]) return reply(msg.id, toolResults[name], true);
    const data = {
      gbk_create_composition: { compositionId: 'c1', revision: 1, bars: 8 },
      gbk_edit_composition: { compositionId: 'c1', revision: 2 },
      gbk_render_composition: { jobId: 'j1', status: 'queued' },
      gbk_get_render_status: () => ({ jobId: 'j1', status: renderStatuses[statusIdx++] ?? 'completed' }),
      gbk_get_artifacts: { latest: { wav: { downloadUrl: 'https://gbk.test/a.wav', mimeType: 'audio/wav', sha256: 'abc' } } },
    }[name];
    return reply(msg.id, tool(typeof data === 'function' ? data() : data), true);
  });
  return { fetchImpl, calls };
}

const deps = (m) => ({ fetchImpl: m.fetchImpl, token: 'svc-token', url: 'https://gbk.test/mcp', sleep: async () => {}, env: {} });
const req = (over = {}) => parseSoundtrackRequest({ prompt: 'calm piano', style: 'ambient', duration_seconds: 20, ...over });

describe('add_soundtrack (GBK MCP)', () => {
  beforeEach(() => _clearSoundtrackCache());

  it('runs create → edit → render → status → artifacts and returns the WAV', async () => {
    const m = mockGbk();
    const out = await generateSoundtrack(req(), deps(m));
    expect(Buffer.from(out.bytes)).toEqual(Buffer.from(WAV));
    expect(out).toMatchObject({ mimeType: 'audio/wav', durationSeconds: 20, cached: false });
    const tools = m.calls.filter(c => c.msg.method === 'tools/call').map(c => c.msg.params.name);
    expect(tools).toEqual(['gbk_create_composition', 'gbk_edit_composition', 'gbk_render_composition',
      'gbk_get_render_status', 'gbk_get_render_status', 'gbk_get_artifacts']);
    const create = m.calls.find(c => c.msg.params?.name === 'gbk_create_composition');
    expect(create.headers.Authorization).toBe('Bearer svc-token');
    expect(create.headers['mcp-session-id']).toBe('sess-1');
    expect(create.msg.params.arguments).toMatchObject({ style: 'ambient', durationSeconds: 20 });
    const edit = m.calls.find(c => c.msg.params?.name === 'gbk_edit_composition').msg.params.arguments;
    expect(edit).toMatchObject({ compositionId: 'c1', expectedRevision: 1, operations: [{ type: 'generate_arrangement', style: 'ambient', bars: 8 }] });
  });

  it('reuses an identical request from cache', async () => {
    const m = mockGbk();
    await generateSoundtrack(req(), deps(m));
    const n = m.fetchImpl.mock.calls.length;
    expect((await generateSoundtrack(req({ prompt: 'other words' }), deps(m))).cached).toBe(true);
    expect(m.fetchImpl.mock.calls.length).toBe(n);
  });

  it('maps GBK QUOTA_EXCEEDED to a friendly 429', async () => {
    const m = mockGbk({ toolResults: { gbk_create_composition: { isError: true, content: [{ type: 'text', text: JSON.stringify({ ok: false, error: { code: 'QUOTA_EXCEEDED', message: 'daily renders used' } }) }] } } });
    await expect(generateSoundtrack(req(), deps(m))).rejects.toMatchObject({ code: 'soundtrack_limit', status: 429 });
  });

  it('fails with a render error and without a token', async () => {
    const m = mockGbk({ renderStatuses: ['failed'] });
    await expect(generateSoundtrack(req(), deps(m))).rejects.toMatchObject({ code: 'soundtrack_failed' });
    await expect(generateSoundtrack(req(), { ...deps(m), token: undefined })).rejects.toMatchObject({ code: 'soundtrack_unavailable', status: 503 });
  });

  it('validates and clamps the request', () => {
    expect(() => parseSoundtrackRequest({ duration_seconds: 10 })).toThrow(SoundtrackError);
    expect(() => parseSoundtrackRequest({ prompt: 'x' })).toThrow(SoundtrackError);
    expect(parseSoundtrackRequest({ prompt: 'x', duration_seconds: 9999, style: 'metal' })).toMatchObject({ durationSeconds: 300, style: 'pop' });
  });
});

describe('add_soundtrack gating (always on; no off switch)', () => {
  const names = (opts) => offeredToolsFor(opts).map(t => t.function.name);
  it('offered to web and iOS build >= 39; SOUNDTRACK_ENABLED=0 no longer removes it', () => {
    expect(names({ userAgent: 'Mozilla/5.0', mediaType: 'video' })).toContain('add_soundtrack');
    expect(names({ userAgent: 'Mozilla/5.0', mediaType: 'image' })).not.toContain('add_soundtrack');
    expect(names({ userAgent: 'FinalCap-iOS/39', mediaType: 'image' })).not.toContain('add_soundtrack');
    expect(names({ userAgent: `FinalCap-iOS/${STILL_VIDEO_PHOTOS_MIN_BUILD - 1}`, mediaType: 'image' })).not.toContain('add_soundtrack');
    expect(names({ userAgent: `FinalCap-iOS/${STILL_VIDEO_PHOTOS_MIN_BUILD}`, mediaType: 'image' })).toContain('add_soundtrack');
    expect(names({ userAgent: 'FinalCap-iOS/39' })).toContain('add_soundtrack');
    expect(names({ userAgent: 'FinalCap-iOS/38' })).not.toContain('add_soundtrack');
    vi.stubEnv('SOUNDTRACK_ENABLED', '0');
    try {
      expect(names({ userAgent: 'Mozilla/5.0' })).toContain('add_soundtrack');
      expect(names({ userAgent: 'FinalCap-iOS/39' })).toContain('add_soundtrack');
    } finally { vi.unstubAllEnvs(); }
  });
});

describe('soundtrackPrompt (composer prefill)', () => {
  it('references the video duration when known', () => {
    expect(soundtrackPrompt(31.6)).toContain('about 32 seconds long');
    expect(soundtrackPrompt(NaN)).toContain('about as long as the video');
  });
});

// Stateful GBK mock for the handshake retries (issue #187 item 3): per-tool
// handlers receive the call count so a step can fail once and then succeed.
function mockGbkStateful(handlers = {}) {
  const counts = {};
  const calls = [];
  const downloads = [];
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
    if (!init?.body) { downloads.push({ url, headers: init?.headers }); return { ok: true, arrayBuffer: async () => WAV.buffer }; }
    const msg = JSON.parse(init.body);
    if (msg.method === 'initialize') return reply(msg.id, { protocolVersion: '2025-06-18' });
    if (!msg.id) return { ok: true, status: 202, headers: { get: () => null } };
    const name = msg.params.name;
    counts[name] = (counts[name] || 0) + 1;
    calls.push({ name, args: msg.params.arguments });
    const handler = handlers[name] || defaults[name];
    return reply(msg.id, handler(counts[name], msg.params.arguments, { tool, errorResult }));
  });
  return { fetchImpl, counts, calls, downloads };
}

describe('GBK handshake retries (issue #187 item 3)', () => {
  beforeEach(() => _clearSoundtrackCache());

  it('re-reads and retries once when edit hits STALE_REVISION', async () => {
    const m = mockGbkStateful({
      gbk_create_composition: (n, _args, { tool }) => tool({ compositionId: 'c1', revision: n === 1 ? 1 : 2, bars: 8 }),
      gbk_get_composition: (_n, _args, { tool }) => tool({ compositionId: 'c1', revision: 2 }),
      gbk_edit_composition: (n, _args, { tool, errorResult }) => (n === 1
        ? errorResult('STALE_REVISION', 'expectedRevision 1 does not match current revision 2; re-read the composition and retry')
        : tool({ compositionId: 'c1', revision: 3 })),
    });
    const out = await generateSoundtrack(req(), deps(m));
    expect(Buffer.from(out.bytes)).toEqual(Buffer.from(WAV));
    expect(m.counts.gbk_get_composition).toBe(1); // re-read the latest composition revision
    expect(m.counts.gbk_edit_composition).toBe(2);
    const edits = m.calls.filter(c => c.name === 'gbk_edit_composition');
    expect(edits[0].args.expectedRevision).toBe(1);
    expect(edits[1].args.expectedRevision).toBe(2);
  });

  it('does not retry a non-stale edit failure', async () => {
    const m = mockGbkStateful({
      gbk_edit_composition: (_n, _args, { errorResult }) => errorResult('INVALID_ARGUMENT', 'bad operation'),
    });
    await expect(generateSoundtrack(req(), deps(m))).rejects.toMatchObject({ code: 'soundtrack_failed' });
    expect(m.counts.gbk_edit_composition).toBe(1);
    expect(m.counts.gbk_create_composition).toBe(1);
  });

  it('polls artifacts when the record lags render completion', async () => {
    let t = 0;
    const m = mockGbkStateful({
      gbk_get_artifacts: (n, _args, { tool }) => (n === 1
        ? tool({ latest: {} })
        : tool({ latest: { wav: { downloadUrl: 'https://gbk.test/a.wav', mimeType: 'audio/wav', sha256: 'abc' } } })),
    });
    const out = await generateSoundtrack(req(), { ...deps(m), now: () => (t += 1000) });
    expect(Buffer.from(out.bytes)).toEqual(Buffer.from(WAV));
    expect(m.counts.gbk_get_artifacts).toBe(2);
  });

  it('still fails honestly when artifacts never arrive', async () => {
    let t = 0;
    const m = mockGbkStateful({ gbk_get_artifacts: (_n, _args, { tool }) => tool({ latest: {} }) });
    await expect(generateSoundtrack(req(), { ...deps(m), now: () => (t += 5000) }))
      .rejects.toMatchObject({
        code: 'soundtrack_failed',
        message: 'The music service finished without producing a soundtrack. Please try again.',
      });
    expect(m.counts.gbk_get_artifacts).toBeGreaterThan(1);
  });

  it('fetches the WAV by artifactId when the export gate withholds downloadUrl', async () => {
    const m = mockGbkStateful({
      gbk_get_artifacts: (_n, _args, { tool }) => tool({ latest: { wav: { artifactId: 'art_1', mimeType: 'audio/wav', sha256: 'abc' } } }),
    });
    const out = await generateSoundtrack(req(), deps(m));
    expect(Buffer.from(out.bytes)).toEqual(Buffer.from(WAV));
    expect(m.counts.gbk_get_artifacts).toBe(1); // no pointless polling: the artifact is already downloadable
    expect(m.downloads).toEqual([{ url: 'https://gbk.test/api/mcp/artifacts/art_1', headers: { Authorization: 'Bearer svc-token' } }]);
  });
});
