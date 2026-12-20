import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createBranchClient, defaultForkName, MAIN_BRANCH_ID } from './branchClient.js';
import { fingerprintBytes } from './mediaAnalysisClient.js';
import './BranchBar.css';

function branchCountLabel(count) {
  return `${count} branch${count === 1 ? '' : 'es'}`;
}

export default function BranchBar({
  clipLoaded = false,
  disabled = false,
  resetKey = 0,
  getClipState,
  getBytesForMedia,
  restoreClipState,
  headers,
  fetch: fetchImpl,
  fingerprint,
  storage,
  authKey = '',
  client: clientProp,
  onNotice,
} = {}) {
  const headersRef = useRef(headers);
  const fetchRef = useRef(fetchImpl);
  const fingerprintRef = useRef(fingerprint);
  headersRef.current = headers;
  fetchRef.current = fetchImpl;
  fingerprintRef.current = fingerprint;
  const clientRef = useRef(null);
  if (!clientRef.current) {
    clientRef.current = clientProp || createBranchClient({
      fetch: (...args) => (fetchRef.current || fetch)(...args),
      headers: () => {
        const current = headersRef.current;
        return typeof current === 'function' ? current() : (current || {});
      },
      fingerprint: (...args) => (fingerprintRef.current || fingerprintBytes)(...args),
      storage,
    });
  }
  const client = clientRef.current;
  const getClipStateRef = useRef(getClipState);
  const getBytesForMediaRef = useRef(getBytesForMedia);
  const restoreClipStateRef = useRef(restoreClipState);
  const switchingRef = useRef(false);
  const skipInitialResetRef = useRef(true);
  getClipStateRef.current = getClipState;
  getBytesForMediaRef.current = getBytesForMedia;
  restoreClipStateRef.current = restoreClipState;

  const [workspace, setWorkspace] = useState(() => client.snapshot());
  const [busy, setBusy] = useState(false);
  const [forkName, setForkName] = useState('');
  const [forkOpen, setForkOpen] = useState(false);
  const [renameOpen, setRenameOpen] = useState(false);
  const [renameValue, setRenameValue] = useState('');
  const [compareText, setCompareText] = useState('');
  const [errorText, setErrorText] = useState('');

  const refresh = useCallback((next) => {
    setWorkspace(next || client.snapshot());
  }, [client]);

  const clipState = useCallback(() => {
    if (typeof getClipStateRef.current === 'function') return getClipStateRef.current() || {};
    return {};
  }, []);

  const notice = useCallback((text) => {
    if (typeof onNotice === 'function' && text) onNotice(text);
  }, [onNotice]);

  useEffect(() => {
    if (skipInitialResetRef.current) {
      skipInitialResetRef.current = false;
      return;
    }
    client.reset();
    refresh();
    setForkOpen(false);
    setRenameOpen(false);
    setCompareText('');
    setErrorText('');
  }, [resetKey, client, refresh]);

  useEffect(() => {
    if (!clipLoaded) return undefined;
    let cancelled = false;
    (async () => {
      const state = clipState();
      try {
        const listed = await client.listBranches({
          bytes: state.bytes,
          mediaId: state.mediaId ?? null,
          lastEdit: state.lastEdit ?? null,
        });
        if (!cancelled) refresh(listed);
      } catch (error) {
        if (!cancelled) {
          setErrorText(error?.message || 'Could not load edit branches.');
          refresh();
        }
      }
    })();
    return () => { cancelled = true; };
  }, [clipLoaded, resetKey, authKey, client, clipState, refresh]);

  const mediaId = clipLoaded ? (clipState().mediaId ?? null) : null;

  useEffect(() => {
    if (!clipLoaded || switchingRef.current) return undefined;
    const state = clipState();
    if (state.mediaId == null && !state.bytes) return undefined;
    let cancelled = false;
    (async () => {
      try {
        const next = await client.captureActiveFromClip({
          bytes: state.bytes,
          mediaId: state.mediaId ?? null,
          lastEdit: state.lastEdit ?? null,
          kind: state.kind ?? null,
        });
        if (!cancelled && !switchingRef.current) refresh(next);
      } catch {
        // Capture is best-effort; switching still fingerprints on demand.
      }
    })();
    return () => { cancelled = true; };
  }, [clipLoaded, mediaId, client, clipState, refresh]);

  const active = workspace.activeBranch;
  const branches = workspace.branches || [];
  const otherBranches = useMemo(
    () => branches.filter((row) => row.id !== workspace.activeBranchId),
    [branches, workspace.activeBranchId],
  );

  if (!clipLoaded) return null;

  const run = async (work) => {
    if (disabled || busy) return;
    setBusy(true);
    setErrorText('');
    try {
      await work();
    } catch (error) {
      const message = error?.message || 'Branch action failed.';
      setErrorText(message);
      notice(message);
    } finally {
      setBusy(false);
    }
  };

  const handleFork = () => run(async () => {
    const state = clipState();
    const name = forkName.trim() || defaultForkName(branches.length);
    const result = await client.forkBranch({
      name,
      bytes: state.bytes,
      mediaId: state.mediaId ?? null,
      lastEdit: state.lastEdit ?? null,
    });
    refresh(result.workspace);
    setForkOpen(false);
    setForkName('');
    setCompareText('');
    notice(result.offline ? `Forked “${result.branch.name}” locally` : `Forked “${result.branch.name}”`);
  });

  const handleSwitch = (branchId) => run(async () => {
    const state = clipState();
    switchingRef.current = true;
    let result;
    try {
      result = await client.switchBranch({
        branchId,
        bytes: state.bytes,
        mediaId: state.mediaId ?? null,
        lastEdit: state.lastEdit ?? null,
        getBytesForMedia: (...args) => getBytesForMediaRef.current?.(...args),
        restoreClipState: (...args) => restoreClipStateRef.current?.(...args),
      });
    } finally {
      switchingRef.current = false;
    }
    refresh(result.workspace);
    setCompareText('');
    if (!result.ok) {
      const message = result.error || 'Could not switch branch. Nothing was changed.';
      setErrorText(message);
      notice(message);
      return;
    }
    notice(`Switched to “${result.branch.name}”`);
  });

  const handleDelete = (branchId) => run(async () => {
    const result = await client.deleteBranch({ branchId });
    refresh(result.workspace);
    setCompareText('');
    if (!result.ok) {
      setErrorText(result.error);
      notice(result.error);
      return;
    }
    notice('Branch deleted');
  });

  const handleRename = () => run(async () => {
    const result = await client.renameBranch({
      branchId: workspace.activeBranchId,
      name: renameValue,
    });
    refresh(result.workspace);
    setCompareText('');
    if (!result.ok) {
      const message = result.error || 'Could not rename that branch. Nothing was changed.';
      setErrorText(message);
      notice(message);
      return;
    }
    setRenameOpen(false);
    notice(`Renamed to “${result.branch.name}”`);
  });

  const handleCompare = () => run(async () => {
    const other = otherBranches[0];
    if (!other) {
      setCompareText('Fork a branch to compare alternative cuts.');
      return;
    }
    const result = await client.compareBranches({
      leftId: workspace.activeBranchId,
      rightId: other.id,
    });
    const diff = result.diff;
    if (diff.same) {
      setCompareText(`“${diff.left.name}” and “${diff.right.name}” have the same edit plan.`);
    } else {
      const changed = (diff.steps || []).filter((step) => step.status !== 'same').length;
      setCompareText(`“${diff.left.name}” vs “${diff.right.name}”: ${changed} step${changed === 1 ? '' : 's'} differ.`);
    }
  });

  return (
    <div className="branch-bar" data-testid="branch-bar">
      <div className="branch-bar-main">
        <span className="branch-bar-kicker">Branch</span>
        <strong className="branch-bar-active" data-testid="branch-active-name">{active?.name || 'Main'}</strong>
        <span className="branch-bar-count" data-testid="branch-count">{branchCountLabel(branches.length || 1)}</span>
        {workspace.offline && <span className="branch-bar-offline" data-testid="branch-offline">Local</span>}
        <div className="branch-bar-actions">
          <button type="button" className="chip-btn" disabled={disabled || busy} onClick={() => { setForkOpen((open) => !open); setForkName(defaultForkName(branches.length)); }}>
            Fork
          </button>
          <button
            type="button"
            className="chip-btn"
            disabled={disabled || busy}
            onClick={() => { setRenameOpen((open) => !open); setRenameValue(active?.name || ''); }}
          >
            Rename
          </button>
          <button type="button" className="chip-btn" disabled={disabled || busy || branches.length < 2} onClick={handleCompare}>
            Compare
          </button>
        </div>
      </div>

      {branches.length > 1 && (
        <div className="branch-bar-list" role="list">
          {branches.map((branch) => {
            const isActive = branch.id === workspace.activeBranchId;
            return (
              <div key={branch.id} className={`branch-chip${isActive ? ' active' : ''}`} role="listitem">
                <button
                  type="button"
                  className="branch-chip-switch"
                  disabled={disabled || busy || isActive}
                  onClick={() => handleSwitch(branch.id)}
                  aria-current={isActive ? 'true' : undefined}
                >
                  {branch.name}
                </button>
                {!isActive && branch.id !== MAIN_BRANCH_ID && (
                  <button
                    type="button"
                    className="branch-chip-delete"
                    disabled={disabled || busy}
                    aria-label={`Delete ${branch.name}`}
                    onClick={() => handleDelete(branch.id)}
                  >
                    ×
                  </button>
                )}
              </div>
            );
          })}
        </div>
      )}

      {forkOpen && (
        <form
          className="branch-bar-form"
          onSubmit={(event) => { event.preventDefault(); handleFork(); }}
        >
          <input
            aria-label="New branch name"
            value={forkName}
            onChange={(event) => setForkName(event.target.value)}
            maxLength={80}
            disabled={disabled || busy}
          />
          <button type="submit" className="chip-btn primary" disabled={disabled || busy}>Save fork</button>
        </form>
      )}

      {renameOpen && (
        <form
          className="branch-bar-form"
          onSubmit={(event) => { event.preventDefault(); handleRename(); }}
        >
          <input
            aria-label="Branch name"
            value={renameValue}
            onChange={(event) => setRenameValue(event.target.value)}
            maxLength={80}
            disabled={disabled || busy}
          />
          <button type="submit" className="chip-btn primary" disabled={disabled || busy}>Save name</button>
        </form>
      )}

      {compareText && <p className="branch-bar-note" data-testid="branch-compare">{compareText}</p>}
      {errorText && <p className="branch-bar-error" data-testid="branch-error" role="alert">{errorText}</p>}
    </div>
  );
}
