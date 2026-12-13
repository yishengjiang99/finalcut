import { describe, it, expect, vi, afterEach } from 'vitest';
import { requestUploadConsent, setUploadConsentHandler } from '../engineMode.js';

// The UI keeps a single pending consent request. Overlapping asks used to
// overwrite each other there, orphaning the first request's resolver and
// hanging its step. engineMode serializes the asks so the handler only ever
// sees one at a time, in order.
describe('requestUploadConsent serialization', () => {
  afterEach(() => setUploadConsentHandler(null));

  it('runs overlapping requests one at a time and resolves each with its own answer', async () => {
    const seen = [];
    const resolvers = [];
    setUploadConsentHandler((request) => new Promise((resolve) => {
      seen.push(request.tool);
      resolvers.push(resolve);
    }));

    const first = requestUploadConsent({ tool: 'first_tool', uploads: 'video' });
    const second = requestUploadConsent({ tool: 'second_tool', uploads: 'video' });

    // The second ask must not reach the handler while the first is pending.
    await new Promise(resolve => setTimeout(resolve, 10));
    expect(seen).toEqual(['first_tool']);

    resolvers[0](true);
    await expect(first).resolves.toBe(true);
    await new Promise(resolve => setTimeout(resolve, 10));
    expect(seen).toEqual(['first_tool', 'second_tool']);

    resolvers[1](false);
    await expect(second).resolves.toBe(false);
  });

  it('defaults to no when no handler is registered or the handler throws', async () => {
    setUploadConsentHandler(null);
    await expect(requestUploadConsent({ tool: 'x', uploads: 'video' })).resolves.toBe(false);
    setUploadConsentHandler(() => { throw new Error('ui gone'); });
    await expect(requestUploadConsent({ tool: 'x', uploads: 'video' })).resolves.toBe(false);
  });
});
