import { describe, it, expect, vi } from 'vitest';

vi.mock('../server/config.js', () => ({
  XAI_API_TOKEN: 'test-token',
  PORT: 3001,
  TMP_DIR: '/tmp',
  IS_PRODUCTION: false,
  OPENAI_API_KEY: null,
  STRIPE_SECRET_KEY: null,
  STRIPE_WEBHOOK_SECRET: null,
  GOOGLE_CLIENT_ID: null,
  GOOGLE_CLIENT_SECRET: null,
  GOOGLE_CALLBACK_URL: 'http://localhost:3001/auth/google/callback',
  SESSION_SECRET: 'test-secret',
  APP_BASE_URL: null,
  ALLOW_UNAUTH_SAMPLE_MODE: true,
  SAMPLE_TOKEN_TTL_MS: 600000,
  stripe: null,
  defaultStripePriceId: 'price_test',
  allowedStripePriceIds: new Set(['price_test']),
}));

vi.mock('../db.js', () => ({
  enqueueChatInteraction: vi.fn(),
  getPool: vi.fn(),
}));

import { buildSystemMessage } from '../server/chat.js';
import { mediaContextText } from '../server/clientExecution.js';
import { removeRangeToolDefinition, WEB_PROFILE, WEB_REMOVE_RANGE_GUIDANCE } from '../server/v2.js';

describe('cut-middle prompt and tool guidance', () => {
  it('still asks when a trim/shorten request has no length, but acts on a named middle cut', () => {
    const content = buildSystemMessage({ mediaType: 'video' }).content;
    expect(content).toMatch(/"shorten the video" or "trim it" without a length or times/);
    expect(content).toMatch(/ask the user how much or which part/);
    expect(content).toMatch(/dead, silent, or black bit in the middle/);
    expect(content).toMatch(/cut out the middle and keep the rest/);
    expect(content).toMatch(/act immediately/);
    expect(content).toMatch(/never ask for timestamps/);
    expect(content).toMatch(/Honor explicit timestamps whenever they are provided/);
  });

  it('surfaces clip duration so a middle cut can use the measured length', () => {
    const text = mediaContextText({ type: 'video', duration: 24, width: 1280, height: 720 });
    expect(text).toContain('duration=24s');
    expect(text).toContain('The clip runs from 0s to 24s');
    expect(text).toMatch(/dead section without timestamps/);
  });

  it('lets remove_range run without timestamps and tells the model not to ask', () => {
    const tool = removeRangeToolDefinition.function;
    expect(tool.parameters.required).toEqual([]);
    expect(tool.description).toMatch(/omit start and end/i);
    expect(tool.description).toMatch(/Do not ask the user for timestamps/);
    expect(tool.description).toMatch(/dead black silent bit in the middle/);

    expect(WEB_REMOVE_RANGE_GUIDANCE).toMatch(/omit start and end/);
    expect(WEB_REMOVE_RANGE_GUIDANCE).toMatch(/Never ask the user for timestamps/);
    expect(WEB_REMOVE_RANGE_GUIDANCE).toMatch(/Honor|named timestamps|pass those start and end/i);
    expect(WEB_PROFILE.guidance).toContain(WEB_REMOVE_RANGE_GUIDANCE);
  });
});
