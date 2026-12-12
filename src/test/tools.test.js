import { describe, it, expect } from 'vitest';
import { tools, systemPrompt } from '../tools.js';

describe('Tools Module', () => {
  it('exports systemPrompt', () => {
    expect(systemPrompt).toBeDefined();
    expect(typeof systemPrompt).toBe('string');
    expect(systemPrompt.length).toBeGreaterThan(0);
  });

  it('exports tools array', () => {
    expect(tools).toBeDefined();
    expect(Array.isArray(tools)).toBe(true);
    expect(tools.length).toBeGreaterThan(0);
  });

  it('has resize_video tool', () => {
    const resizeTool = tools.find(t => t.function.name === 'resize_video');
    expect(resizeTool).toBeDefined();
    expect(resizeTool.function.parameters.required).toContain('width');
    expect(resizeTool.function.parameters.required).toContain('height');
  });

  it('has crop_video tool', () => {
    const cropTool = tools.find(t => t.function.name === 'crop_video');
    expect(cropTool).toBeDefined();
    expect(cropTool.function.parameters.required).toContain('x');
    expect(cropTool.function.parameters.required).toContain('y');
    expect(cropTool.function.parameters.required).toContain('width');
    expect(cropTool.function.parameters.required).toContain('height');
  });

  it('has rotate_video tool', () => {
    const rotateTool = tools.find(t => t.function.name === 'rotate_video');
    expect(rotateTool).toBeDefined();
    expect(rotateTool.function.parameters.required).toContain('angle');
  });

  it('has add_text tool', () => {
    const textTool = tools.find(t => t.function.name === 'add_text');
    expect(textTool).toBeDefined();
    expect(textTool.function.parameters.required).toContain('text');
  });

  it('has trim_video tool', () => {
    const trimTool = tools.find(t => t.function.name === 'trim_video');
    expect(trimTool).toBeDefined();
    expect(trimTool.function.parameters.required).toContain('start');
    expect(trimTool.function.parameters.required).toContain('end');
  });

  it('has adjust_speed tool', () => {
    const speedTool = tools.find(t => t.function.name === 'adjust_speed');
    expect(speedTool).toBeDefined();
    expect(speedTool.function.parameters.required).toContain('speed');
  });

  it('collapsed the single-purpose audio and color tools into apply_effect', () => {
    const names = tools.map(t => t.function.name);
    for (const legacy of ['adjust_audio_volume', 'audio_fade', 'audio_highpass', 'audio_echo', 'adjust_bass', 'adjust_brightness', 'adjust_hue', 'adjust_saturation', 'apply_color_filter', 'adjust_contrast']) {
      expect(names).not.toContain(legacy);
    }
    expect(names).toEqual(expect.arrayContaining(['apply_effect', 'clear_effect', 'list_effects']));
    const apply = tools.find(t => t.function.name === 'apply_effect');
    expect(apply.function.parameters.required).toEqual(['target', 'effect']);
  });

  it('has resize_video_preset tool', () => {
    const presetTool = tools.find(t => t.function.name === 'resize_video_preset');
    expect(presetTool).toBeDefined();
    expect(presetTool.function.parameters.required).toContain('preset');
    expect(presetTool.function.parameters.properties.preset.enum).toEqual([
      '9:16', '16:9', '1:1', '2:3', '3:2'
    ]);
  });

  it('has get_video_dimensions tool', () => {
    const dimensionsTool = tools.find(t => t.function.name === 'get_video_dimensions');
    expect(dimensionsTool).toBeDefined();
    expect(dimensionsTool.function.description).toContain('dimensions');
    expect(dimensionsTool.function.parameters.required).toEqual([]);
  });

  it('has get_supported_formats tool', () => {
    const formatsTool = tools.find(t => t.function.name === 'get_supported_formats');
    expect(formatsTool).toBeDefined();
    expect(formatsTool.function.description.toLowerCase()).toContain('format');
    expect(formatsTool.function.parameters.required).toEqual([]);
  });

  it('has convert_video_format tool', () => {
    const convertVideoTool = tools.find(t => t.function.name === 'convert_video_format');
    expect(convertVideoTool).toBeDefined();
    expect(convertVideoTool.function.parameters.required).toContain('format');
    expect(convertVideoTool.function.parameters.properties.format.enum).toEqual([
      'mp4', 'webm', 'mov', 'avi', 'mkv', 'flv', 'ogv'
    ]);
    expect(convertVideoTool.function.description).toContain('Convert video');
  });

  it('has convert_audio_format tool', () => {
    const convertAudioTool = tools.find(t => t.function.name === 'convert_audio_format');
    expect(convertAudioTool).toBeDefined();
    expect(convertAudioTool.function.parameters.required).toContain('format');
    expect(convertAudioTool.function.parameters.properties.format.enum).toEqual([
      'mp3', 'wav', 'aac', 'ogg', 'flac', 'm4a', 'wma'
    ]);
    expect(convertAudioTool.function.description).toContain('Convert audio');
  });

  it('has extract_audio tool', () => {
    const extractAudioTool = tools.find(t => t.function.name === 'extract_audio');
    expect(extractAudioTool).toBeDefined();
    expect(extractAudioTool.function.parameters.properties.format).toBeDefined();
    expect(extractAudioTool.function.parameters.properties.format.enum).toEqual([
      'mp3', 'wav', 'aac', 'ogg', 'flac', 'm4a'
    ]);
    expect(extractAudioTool.function.description).toContain('Extract audio');
  });

  it('has generate_captions tool', () => {
    const captionsTool = tools.find(t => t.function.name === 'generate_captions');
    expect(captionsTool).toBeDefined();
    expect(captionsTool.function.description).toContain('subtitles');
    expect(captionsTool.function.parameters.required).toEqual([]);
    expect(captionsTool.function.parameters.properties.language).toBeDefined();
    expect(captionsTool.function.parameters.properties.translate_language).toBeDefined();
    expect(captionsTool.function.parameters.properties.style.enum).toEqual(['default', 'white_on_black', 'yellow']);
    expect(captionsTool.function.parameters.properties.position.enum).toEqual(['bottom', 'top']);
    expect(captionsTool.function.parameters.properties.burn_in).toBeDefined();
  });

  it('all tools have proper structure', () => {
    tools.forEach(tool => {
      expect(tool.type).toBe('function');
      expect(tool.function.name).toBeDefined();
      expect(tool.function.description).toBeDefined();
      expect(tool.function.parameters).toBeDefined();
      expect(tool.function.parameters.type).toBe('object');
      expect(tool.function.parameters.properties).toBeDefined();
      expect(tool.function.parameters.required).toBeDefined();
    });
  });
});

describe('tool coverage', async () => {
  const { tools } = await import('../tools.js');
  const { toolFunctions } = await import('../toolFunctions.js');
  // Every tool offered to the model must have a runnable implementation, or the chat loop
  // reports unknown_tool and spins until the round limit (audio_vibrato did exactly this).
  it('every tool in tools.js has an implementation in toolFunctions.js', () => {
    const missing = tools.map(t => t.function.name).filter(name => typeof toolFunctions[name] !== 'function');
    expect(missing).toEqual([]);
  });
});
