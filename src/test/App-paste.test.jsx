import { describe, it, expect, vi } from 'vitest';
import { render, waitFor } from '@testing-library/react';
import App from '../App.jsx';

vi.mock('../ffmpeg.js', () => ({
  ffmpeg: { on: vi.fn(), load: vi.fn(), exec: vi.fn(), writeFile: vi.fn(), readFile: vi.fn(), loaded: false },
  loadFFmpeg: vi.fn().mockResolvedValue(undefined),
  fetchFile: vi.fn(),
}));

global.URL.createObjectURL = vi.fn(() => 'mock-url');

const renderEditor = async () => {
  global.fetch = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ authenticated: true, user: { hasSubscription: true } }) });
  const utils = render(<App />);
  await waitFor(() => expect(utils.container.querySelector('input[type="file"]')).toBeInTheDocument(), { timeout: 3000 });
  return utils;
};

const pasteEvent = (clipboardData) => {
  const event = new Event('paste', { bubbles: true, cancelable: true });
  event.clipboardData = clipboardData;
  return event;
};

const pastedPhoto = () => {
  const photo = new File(['x'], 'pasted.png', { type: 'image/png' });
  photo.arrayBuffer = async () => new ArrayBuffer(1);
  return photo;
};

describe('paste import', () => {
  it('pasting an image file outside text fields imports it like an upload', async () => {
    const { container } = await renderEditor();
    const photo = pastedPhoto();
    const event = pasteEvent({ files: [photo], items: [{ kind: 'file', type: 'image/png', getAsFile: () => photo }] });
    document.body.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(true);
    await waitFor(() => expect(container.querySelector('img[src="mock-url"]')).toBeInTheDocument(), { timeout: 3000 });
  });

  it('pasting an image exposed only as a clipboard item imports it too', async () => {
    const { container } = await renderEditor();
    const photo = pastedPhoto();
    const event = pasteEvent({ files: [], items: [{ kind: 'file', type: 'image/png', getAsFile: () => photo }] });
    document.body.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(true);
    await waitFor(() => expect(container.querySelector('img[src="mock-url"]')).toBeInTheDocument(), { timeout: 3000 });
  });

  it('a text-only paste is left to the browser: not prevented, nothing imported', async () => {
    const { container } = await renderEditor();
    const event = pasteEvent({
      files: [],
      items: [{ kind: 'string', type: 'text/plain', getAsFile: () => null }],
      getData: () => 'just some text',
    });
    document.body.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(false);
    expect(container.querySelector('img[src="mock-url"]')).toBeNull();
  });

  it('pasting a file into the composer textarea imports it: the composer holds focus in a chat app', async () => {
    const { container } = await renderEditor();
    const textarea = container.querySelector('.composer textarea');
    expect(textarea).not.toBeNull();
    const photo = pastedPhoto();
    const event = pasteEvent({ files: [photo], items: [{ kind: 'file', type: 'image/png', getAsFile: () => photo }] });
    textarea.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(true);
    await waitFor(() => expect(container.querySelector('img[src="mock-url"]')).toBeInTheDocument(), { timeout: 3000 });
  });

  it('a text-only paste into the composer textarea is left to the browser', async () => {
    const { container } = await renderEditor();
    const textarea = container.querySelector('.composer textarea');
    expect(textarea).not.toBeNull();
    const event = pasteEvent({
      files: [],
      items: [{ kind: 'string', type: 'text/plain', getAsFile: () => null }],
      getData: () => 'just some text',
    });
    textarea.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(false);
    expect(container.querySelector('img[src="mock-url"]')).toBeNull();
  });
});
