import { describe, expect, it } from 'vitest';
import { tools } from '../tools.js';
import { OpValidationError, validateVideoOperation } from '../server/ffmpegOps.js';
import { offeredToolsFor } from '../server/toolsSchema.js';
import {
  chooseStabilizeMethod,
  parseFilterNames,
  vidstabDetectFilter,
  vidstabTransformFilter,
  deshakeFilter,
  stabilizeOptions,
} from '../server/stabilize.js';
import { resetStabilizeFilterCache, stabilizeToFile } from '../server/cloudMediaEdits.js';
import {
  CLOUD_MEDIA_EDITS_MIN_BUILD,
  CLOUD_MEDIA_EDIT_GUIDANCE,
} from '../server/iosHeavyEdits.js';
import { RUN_FILTER_GRAPH_TOOL_NAME } from '../runFilterGraph.js';

const ios = (build) => `FinalCap-iOS/${build}`;
const names = (list) => list.map(t => t.function.name);

const UBUNTU_44_SAMPLE = `
Filters:
 T.. vidstabdetect     V->V       Extract relative transformations, pass 1 of 2 for stabilization
 T.. vidstabtransform  V->V       Transform the frames, pass 2 of 2 for stabilization
 ... deshake           V->V       Stabilize shaky video.
`;

describe('stabilize method', () => {
  it('uses vidstab when the production-style filter list has both passes', () => {
    const choice = chooseStabilizeMethod(parseFilterNames(UBUNTU_44_SAMPLE));
    expect(choice.method).toBe('vidstab');
    expect(vidstabDetectFilter('/tmp/fc-stab.trf', { shakiness: 5 })).toBe(
      'vidstabdetect=shakiness=5:accuracy=15:result=/tmp/fc-stab.trf',
    );
    expect(vidstabTransformFilter('/tmp/fc-stab.trf')).toContain('vidstabtransform=input=/tmp/fc-stab.trf');
    expect(vidstabTransformFilter('/tmp/fc-stab.trf')).toContain('optzoom=2');
  });

  it('falls back to deshake when libvidstab is missing', () => {
    const choice = chooseStabilizeMethod(parseFilterNames(' ... deshake           V->V       Stabilize shaky video.\n'));
    expect(choice.method).toBe('deshake');
    expect(deshakeFilter({ shakiness: 5 })).toBe('deshake=rx=32:ry=32:edge=3');
    expect(() => chooseStabilizeMethod(['scale', 'crop'])).toThrow(/neither vidstab nor deshake/);
  });

  it('encodes PCM audio to AAC when copying it into mp4 fails', async () => {
    resetStabilizeFilterCache();
    const calls = [];
    const run = async (_bin, args) => {
      calls.push(args);
      if (args.includes('-filters')) return { code: 0, stdout: UBUNTU_44_SAMPLE, stderr: '' };
      if (args.includes('-show_entries')) {
        return {
          code: 0,
          stdout: JSON.stringify({ format: { duration: '2' }, streams: [{ codec_type: 'video' }, { codec_type: 'audio' }] }),
          stderr: '',
        };
      }
      const audio = args[args.indexOf('-c:a') + 1];
      if (audio === 'copy') return { code: 1, stdout: '', stderr: 'pcm_s16le is not supported in mp4' };
      return { code: 0, stdout: '', stderr: '' };
    };
    const result = await stabilizeToFile({ inputPath: '/tmp/in.mov', outputPath: '/tmp/out.mp4', args: {}, run });
    expect(result.method).toBe('vidstab');
    const audioCodecs = calls.filter(args => args.includes('-c:a')).map(args => args[args.indexOf('-c:a') + 1]);
    expect(audioCodecs).toEqual(['copy', 'aac']);
  });

  it('defaults shakiness to 5 and rejects values outside 1..10', () => {
    expect(stabilizeOptions({})).toEqual({ shakiness: 5 });
    expect(stabilizeOptions({ shakiness: '8' })).toEqual({ shakiness: 8 });
    expect(() => stabilizeOptions({ shakiness: 0 })).toThrow(/shakiness/);
    expect(() => validateVideoOperation('stabilize_video', { shakiness: 99 })).toThrow(OpValidationError);
    expect(() => validateVideoOperation('remove_silences', { padding: 9 })).toThrow(OpValidationError);
    expect(() => validateVideoOperation('remove_silences', {})).not.toThrow();
  });
});

describe('iOS planner offering', () => {
  it('offers run_filter_graph recipes on video at the min build, and nowhere else', () => {
    const video = offeredToolsFor({ userAgent: ios(CLOUD_MEDIA_EDITS_MIN_BUILD), mediaType: 'video' });
    expect(names(video)).toContain(RUN_FILTER_GRAPH_TOOL_NAME);
    expect(names(video)).not.toContain('stabilize_video');
    expect(names(video)).not.toContain('remove_silences');
    expect(names(video)).not.toContain('ffmpeg_cli');
    const graph = video.find(t => t.function.name === RUN_FILTER_GRAPH_TOOL_NAME).function;
    expect(graph.description).toMatch(/on-device/i);
    expect(graph.description).toMatch(/AVFoundation/);
    expect(graph.description).toMatch(/stabilize/);
    expect(graph.description).toMatch(/shaky/);
    expect(graph.description).toMatch(/remove_silences/);
    expect(graph.description).toMatch(/-35/);
    expect(graph.description).toMatch(/0\.5/);
    expect(graph.description).toMatch(/0\.15/);
    expect(graph.description).toMatch(/no audio/);
    expect(graph.description).toMatch(/plan_id/);
    expect(graph.description).not.toMatch(/still video/);
    expect(CLOUD_MEDIA_EDIT_GUIDANCE).toMatch(/run_filter_graph/);
    expect(CLOUD_MEDIA_EDIT_GUIDANCE).toMatch(/stabilize/);
    expect(CLOUD_MEDIA_EDIT_GUIDANCE).toMatch(/remove_silences/);

    const older = names(offeredToolsFor({ userAgent: ios(CLOUD_MEDIA_EDITS_MIN_BUILD - 1), mediaType: 'video' }));
    expect(older).toContain('ffmpeg_cli');
    expect(older).not.toContain(RUN_FILTER_GRAPH_TOOL_NAME);
    expect(older).not.toContain('stabilize_video');

    const photo = names(offeredToolsFor({ userAgent: ios(CLOUD_MEDIA_EDITS_MIN_BUILD), mediaType: 'image' }));
    expect(photo).not.toContain(RUN_FILTER_GRAPH_TOOL_NAME);
    expect(photo).not.toContain('stabilize_video');
    expect(photo).not.toContain('remove_silences');

    expect(tools.find(t => t.function.name === 'stabilize_video')).toBeUndefined();
    expect(names(offeredToolsFor({ mediaType: 'video' }))).not.toContain(RUN_FILTER_GRAPH_TOOL_NAME);
  });
});
