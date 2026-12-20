import { describe, expect, it, vi } from 'vitest';
import {
  createSkillsDirectorClient,
  findProjectMusicTrack,
  findProjectRenderInput,
  SKILL_BLOCK_REASONS,
  skillRunReadiness,
} from '../skillsDirectorClient.js';

function realAppBridge({ musicTrack = null, renderSpec = null } = {}) {
  return {
    listClips: () => [{ id: '7', label: 'clip.mp4' }],
    loadClips: vi.fn(async () => []),
    replaceClip: vi.fn(),
    undoLastEdit: vi.fn(async () => true),
    getMusicTrack: () => musicTrack,
    getRenderSpec: () => renderSpec,
  };
}

const videoMedia = {
  id: 7,
  url: 'blob:video',
  mimeType: 'video/mp4',
  isAudio: false,
  kind: 'original',
  label: 'clip.mp4',
  parentId: null,
};

const audioMedia = {
  id: 9,
  url: 'blob:audio',
  mimeType: 'audio/mpeg',
  isAudio: true,
  kind: 'original',
  label: 'song.mp3',
  parentId: null,
};

describe('#237 skills readiness against the real App bridge shape', () => {
  it('blocks Compose until the bridge exposes an actually applied render spec', () => {
    const project = realAppBridge();

    expect(findProjectRenderInput(project)).toBeNull();
    expect(skillRunReadiness('compose_render_graph', { project, media: [videoMedia] })).toMatchObject({
      canRun: false,
      reason: SKILL_BLOCK_REASONS.compose_render_graph,
    });
  });

  it('runs Compose from the bridge render spec and passes that exact spec through', () => {
    const steps = [
      { id: 'step-1', tool: 'trim_video', arguments: { start: 1, end: 6 } },
      { id: 'step-2', tool: 'add_text', arguments: { text: 'Hello' } },
    ];
    const project = realAppBridge({ renderSpec: { steps } });

    expect(findProjectRenderInput(project)).toEqual({ spec: { steps } });
    expect(skillRunReadiness('compose_render_graph', { project, media: [videoMedia] })).toMatchObject({
      canRun: true,
      extra: { spec: { steps } },
    });
  });

  it('distinguishes no music track from a real track without a beat grid', () => {
    const project = realAppBridge();

    expect(findProjectMusicTrack({ project, media: [videoMedia] })).toBeNull();
    expect(skillRunReadiness('align_music_to_video', { project, media: [videoMedia] })).toMatchObject({
      canRun: false,
      reason: SKILL_BLOCK_REASONS.align_music_to_video,
    });

    expect(findProjectMusicTrack({ project, media: [videoMedia, audioMedia] })).toBe(audioMedia);
    expect(skillRunReadiness('align_music_to_video', { project, media: [videoMedia, audioMedia] })).toMatchObject({
      canRun: false,
      reason: SKILL_BLOCK_REASONS.align_music_no_beats,
    });
  });

  it('uses the bridge music-track descriptor without inventing beats for it', () => {
    const musicTrack = {
      id: '9',
      label: 'song.mp3',
      mimeType: 'audio/mpeg',
      isAudio: true,
      kind: 'original',
      parentId: null,
    };
    const project = realAppBridge({ musicTrack });

    expect(findProjectMusicTrack({ project, media: [videoMedia] })).toBe(musicTrack);
    const readiness = skillRunReadiness('align_music_to_video', { project, media: [videoMedia] });
    expect(readiness).toMatchObject({
      canRun: false,
      reason: SKILL_BLOCK_REASONS.align_music_no_beats,
    });
    expect(readiness.extra).not.toHaveProperty('music');
  });

  it('still runs Align when a caller supplies a genuinely usable music input', () => {
    const music = {
      assetId: 'asset_music',
      durationSeconds: 12,
      beats: [{ time: 0.5, id: 'ev_0123456789abcdef' }],
    };
    const project = realAppBridge();

    expect(skillRunReadiness('align_music_to_video', {
      project,
      media: [videoMedia],
      extra: { music },
    })).toMatchObject({ canRun: true, extra: { music } });
  });

  it('rejects a hung skills invoke at the client timeout instead of leaving callers busy forever', async () => {
    const hangingFetch = vi.fn((_url, options) => new Promise((_resolve, reject) => {
      options.signal.addEventListener('abort', () => {
        const error = new Error('The operation was aborted');
        error.name = 'AbortError';
        reject(error);
      }, { once: true });
    }));
    const client = createSkillsDirectorClient({ fetch: hangingFetch, timeoutMs: 5 });

    await expect(client.runSkill({
      skillId: 'analyze_and_summarize',
      mediaIndex: { assetId: 'asset_1' },
    })).rejects.toMatchObject({ code: 'network' });
    expect(hangingFetch).toHaveBeenCalledWith(
      '/api/skills/analyze_and_summarize/invoke',
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
  });
});
