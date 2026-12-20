// Unambiguous export completion: every finished export (first or later, with or
// without captions) produces a toast, a download affordance, and the real
// filename plus byte size. Completion is never swallowed.

export const EXPORT_CONFIRM_TOAST_MS = 6000;

/** Human file size: 812 B, 1.4 KB, 3.2 MB. */
export function formatFileSize(bytes) {
  const n = Number(bytes);
  if (!Number.isFinite(n) || n < 0) return 'unknown size';
  if (n < 1024) return `${Math.round(n)} B`;
  if (n < 1024 * 1024) {
    const kb = n / 1024;
    return `${kb < 10 ? kb.toFixed(1) : Math.round(kb)} KB`;
  }
  const mb = n / (1024 * 1024);
  return `${mb < 10 ? mb.toFixed(1) : Math.round(mb)} MB`;
}

export function byteLengthOf(data) {
  if (data == null) return null;
  if (typeof data.byteLength === 'number') return data.byteLength;
  if (typeof data.size === 'number') return data.size;
  if (typeof data.length === 'number') return data.length;
  return null;
}

/**
 * Build the confirmation shown after an export attempt.
 * `outcome` is shareOrDownload's result, or 'downloaded' for a plain save.
 * Cancelled shares stay silent (the user dismissed the sheet). Every other
 * finished export is confirmed, including the first one.
 */
export function buildExportConfirmation({
  filename,
  bytes = null,
  size = null,
  notice = null,
  outcome = 'downloaded',
  withCaptions = false,
  exportIndex = 1,
  downloadUrl = null,
} = {}) {
  const name = String(filename || 'export').trim() || 'export';
  const byteSize = size != null ? Number(size) : byteLengthOf(bytes);
  const sizeLabel = formatFileSize(byteSize);
  const first = Number(exportIndex) <= 1;

  if (outcome === 'cancelled') {
    return {
      confirmed: false,
      silent: true,
      outcome,
      first,
      withCaptions: Boolean(withCaptions),
      filename: name,
      size: Number.isFinite(byteSize) ? byteSize : null,
      sizeLabel,
      toast: '',
      title: '',
      detail: '',
      downloadLabel: '',
      downloadUrl,
      showDownload: false,
    };
  }

  const shared = outcome === 'shared';
  const needsTap = outcome === 'needsTap';
  const verb = shared ? 'Shared' : (needsTap ? 'Ready' : 'Exported');
  const toast = notice && String(notice).trim()
    ? `${String(notice).trim()} ${name} · ${sizeLabel}`
    : `${verb} ${name} · ${sizeLabel}`;

  return {
    confirmed: true,
    silent: false,
    outcome: outcome || 'downloaded',
    first,
    withCaptions: Boolean(withCaptions),
    filename: name,
    size: Number.isFinite(byteSize) ? byteSize : null,
    sizeLabel,
    toast,
    title: needsTap ? 'Your video is ready' : `${verb} ${name}`,
    detail: `${name} · ${sizeLabel}`,
    downloadLabel: needsTap ? 'Share / Download' : 'Download',
    downloadUrl,
    showDownload: true,
  };
}

/**
 * Track export attempts so the first completion is confirmed the same way as
 * later ones. Pure: pass the previous state, get the next.
 */
export function recordExportAttempt(prev, confirmation) {
  const count = (prev?.count || 0) + 1;
  return {
    count,
    last: confirmation || null,
    firstConfirmed: Boolean(prev?.firstConfirmed) || Boolean(confirmation?.confirmed && count === 1),
    allConfirmed: (prev?.allConfirmed !== false) && (confirmation?.silent || confirmation?.confirmed),
  };
}

export function emptyExportHistory() {
  return { count: 0, last: null, firstConfirmed: false, allConfirmed: true };
}

/** Revoke a blob: object URL if it is still live. Clip preview URLs are left alone by callers. */
export function revokeBlobUrl(url, revoke = (value) => URL.revokeObjectURL(value)) {
  if (!url || typeof url !== 'string' || !url.startsWith('blob:')) return;
  try { revoke(url); } catch { /* already revoked or unsupported */ }
}

/**
 * Track one export blob URL. Replacing or clearing it revokes the previous
 * URL so next export / dismiss / unmount cannot leak blob: handles.
 */
export function replaceTrackedBlobUrl(previous, next, revoke) {
  if (previous && previous !== next) revokeBlobUrl(previous, revoke);
  return next && typeof next === 'string' && next.startsWith('blob:') ? next : null;
}
