import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  createSkillsDirectorClient,
  friendlySkillsError,
  skillRunReadiness,
} from './skillsDirectorClient.js';
import {
  ensureClipTranscript,
  loadClipMediaIndex,
  sampleAuthHeaders,
  toolFunctions,
} from './toolFunctions.js';
import './DirectorSkillsPanel.css';

const defaultClient = createSkillsDirectorClient({
  headers: () => sampleAuthHeaders(),
});

function formatRange(start, end) {
  if (!Number.isFinite(start) || !Number.isFinite(end)) return '–';
  return `${Math.round(start * 10) / 10}–${Math.round(end * 10) / 10}s`;
}

async function ensureIndex({ bytes, mimeType, label, loadIndex, analyzeClip }) {
  let index = await loadIndex(bytes);
  if (index) return index;
  await analyzeClip({ bytes, mimeType, filename: label || 'clip' });
  index = await loadIndex(bytes);
  if (!index) {
    const error = new Error('Analyze this clip first so skills can cite real evidence. Nothing was changed.');
    error.code = 'needs_index';
    throw error;
  }
  return index;
}

/**
 * Skills & Director view: discover Phase H editing skills, run one on the
 * open clip, and preview/commit a Phase B Director Mode plan.
 */
export default function DirectorSkillsPanel({
  bytes,
  mimeType,
  label,
  disabled = false,
  setVideoFileData,
  addMessage,
  project,
  media,
  onBusyChange,
  client = defaultClient,
  loadIndex = loadClipMediaIndex,
  analyzeClip = ensureClipTranscript,
  commitDirector = (args, clipBytes, setter, notify, proj) => (
    toolFunctions.commit_director_edit(args, clipBytes, setter, notify, proj)
  ),
}) {
  const [skillsOpen, setSkillsOpen] = useState(true);
  const [directorOpen, setDirectorOpen] = useState(true);
  const [skills, setSkills] = useState([]);
  const [skillsSource, setSkillsSource] = useState('loading');
  const [listError, setListError] = useState('');
  const [runningId, setRunningId] = useState('');
  const [skillStatus, setSkillStatus] = useState('');
  const [skillError, setSkillError] = useState('');
  const [phrase, setPhrase] = useState('');
  const [prompt, setPrompt] = useState('');
  const [previewing, setPreviewing] = useState(false);
  const [applying, setApplying] = useState(false);
  const [preview, setPreview] = useState(null);
  const [previewedPrompt, setPreviewedPrompt] = useState('');
  const [directorError, setDirectorError] = useState('');
  const [directorStatus, setDirectorStatus] = useState('');
  const onBusyChangeRef = useRef(onBusyChange);
  onBusyChangeRef.current = onBusyChange;

  const busy = disabled || Boolean(runningId) || previewing || applying;

  const markAppBusy = (value) => {
    if (typeof onBusyChangeRef.current === 'function') onBusyChangeRef.current(Boolean(value));
  };

  useEffect(() => {
    let cancelled = false;
    setListError('');
    (async () => {
      try {
        const listed = await client.listSkills();
        if (cancelled) return;
        setSkills(listed.skills || []);
        setSkillsSource(listed.source || 'manifest');
      } catch (error) {
        if (cancelled) return;
        setSkills([]);
        setSkillsSource('error');
        setListError(friendlySkillsError(error, 'Could not load editing skills.'));
      }
    })();
    return () => { cancelled = true; };
  }, [client]);

  useEffect(() => {
    setPreview(null);
    setPreviewedPrompt('');
    setDirectorError('');
    setDirectorStatus('');
    setSkillStatus('');
    setSkillError('');
  }, [bytes]);

  const briefChanged = Boolean(preview?.preview) && prompt.trim() !== previewedPrompt;
  const canApply = Boolean(preview?.ok && preview?.preview?.proposalId) && !briefChanged;

  const criticText = useMemo(() => preview?.criticNote || '', [preview]);

  const runSkill = async (skill) => {
    if (!bytes) {
      setSkillError('Add a video or audio file, then run a skill on it.');
      return;
    }
    const readiness = skillRunReadiness(skill.id, {
      project,
      media,
      phrase,
      extra: phrase ? { phrase } : {},
    });
    if (!readiness.canRun) {
      setSkillStatus('');
      setSkillError(readiness.reason);
      return;
    }
    setRunningId(skill.id);
    setSkillError('');
    setSkillStatus(`Running ${skill.title}…`);
    markAppBusy(true);
    try {
      const mediaIndex = skill.id === 'manage_edit_branches'
        ? await loadIndex(bytes)
        : await ensureIndex({ bytes, mimeType, label, loadIndex, analyzeClip });
      const ran = await client.runSkill({
        skillId: skill.id,
        mediaIndex,
        phrase,
        extra: readiness.extra,
      });
      setSkillStatus(ran.summary || `${skill.title} finished.`);
    } catch (error) {
      setSkillStatus('');
      setSkillError(friendlySkillsError(error, `${skill.title} could not run. Try again.`));
    } finally {
      setRunningId('');
      markAppBusy(false);
    }
  };

  const previewStoryboard = async () => {
    if (!bytes) {
      setDirectorError('Add a video or audio file, then preview a Director Mode plan.');
      return;
    }
    const brief = prompt;
    setPreviewing(true);
    setDirectorError('');
    setDirectorStatus('Previewing storyboard…');
    setPreview(null);
    setPreviewedPrompt('');
    markAppBusy(true);
    try {
      const index = await ensureIndex({ bytes, mimeType, label, loadIndex, analyzeClip });
      const planned = await client.previewDirectorEdit({ prompt: brief, index });
      setPreview(planned);
      setPreviewedPrompt(String(brief || '').trim());
      if (planned.ok) {
        setDirectorStatus('Storyboard preview is ready. The clip has not been changed.');
      } else {
        setDirectorStatus('');
        setDirectorError(planned.criticNote || friendlySkillsError(planned.message, 'The director critic rejected this plan. Nothing was changed.'));
      }
    } catch (error) {
      setDirectorStatus('');
      setDirectorError(friendlySkillsError(error, 'Could not preview this Director Mode plan.'));
    } finally {
      setPreviewing(false);
      markAppBusy(false);
    }
  };

  const applyPlan = async () => {
    if (!canApply || !bytes) return;
    setApplying(true);
    setDirectorError('');
    setDirectorStatus('Applying the approved plan…');
    markAppBusy(true);
    try {
      const result = await commitDirector(
        { proposalId: preview.preview.proposalId },
        bytes,
        setVideoFileData,
        addMessage,
        project,
      );
      if (/^Failed\b/i.test(String(result || ''))) {
        setDirectorStatus('');
        setDirectorError(friendlySkillsError(result, 'The director plan could not be applied. Nothing was changed.'));
        return;
      }
      setDirectorStatus(String(result || 'Director plan applied.'));
      setPreview(null);
      setPreviewedPrompt('');
    } catch (error) {
      setDirectorStatus('');
      setDirectorError(friendlySkillsError(error, 'The director plan could not be applied. Nothing was changed.'));
    } finally {
      setApplying(false);
      markAppBusy(false);
    }
  };

  if (!bytes) {
    return (
      <div className="view director-skills-view">
        <h2>Skills & Director</h2>
        <p className="lead">Add a video or audio file, then run a 1-click editing skill or preview a Director Mode storyboard.</p>
      </div>
    );
  }

  return (
    <div className="view director-skills-view">
      <h2>Skills & Director</h2>
      <p className="lead">
        1-click editing skills and Director Mode for <b>{label || 'the open clip'}</b>.
        Skills dry-run unless noted. Director Mode previews a storyboard first and applies it only when you click Apply Plan.
      </p>

      <section className="ds-section">
        <button
          type="button"
          className="ds-toggle"
          aria-expanded={skillsOpen}
          onClick={() => setSkillsOpen((open) => !open)}
        >
          {skillsOpen ? '▾' : '▸'} Skills
        </button>
        {skillsOpen && (
          <div className="ds-body">
            {skillsSource === 'fallback' && (
              <p className="ds-note" role="status">Showing built-in skills because the catalog could not be loaded.</p>
            )}
            {listError && <p className="ds-error" role="alert">{listError}</p>}
            {skillsSource === 'loading' && <p className="ds-note">Loading skills…</p>}
            <label className="ds-field">
              <span>Phrase for transcript cuts</span>
              <input
                type="text"
                value={phrase}
                disabled={busy}
                placeholder="Optional spoken phrase to cut"
                onChange={(event) => setPhrase(event.target.value)}
              />
            </label>
            <ul className="ds-skill-list">
              {skills.map((skill) => {
                const readiness = skillRunReadiness(skill.id, {
                  project,
                  media,
                  phrase,
                  extra: phrase ? { phrase } : {},
                });
                return (
                  <li key={skill.id} className="ds-skill">
                    <div className="ds-skill-copy">
                      <div className="ds-skill-title">{skill.title}</div>
                      <p className="ds-skill-desc">{skill.description}</p>
                      {!readiness.canRun && (
                        <p className="ds-skill-need">{readiness.reason}</p>
                      )}
                      <div className="ds-tags">
                        <span className="ds-tag">{skill.category}</span>
                        {(skill.tags || []).map((tag) => (
                          <span key={tag} className="ds-tag dim">{tag}</span>
                        ))}
                      </div>
                    </div>
                    <button
                      type="button"
                      className="chip-btn primary"
                      disabled={busy || !readiness.canRun}
                      onClick={() => runSkill(skill)}
                    >
                      {runningId === skill.id ? 'Running…' : 'Run Skill'}
                    </button>
                  </li>
                );
              })}
            </ul>
            {skillStatus && <p className="ds-ok" role="status">{skillStatus}</p>}
            {skillError && <p className="ds-error" role="alert">{skillError}</p>}
          </div>
        )}
      </section>

      <section className="ds-section">
        <button
          type="button"
          className="ds-toggle"
          aria-expanded={directorOpen}
          onClick={() => setDirectorOpen((open) => !open)}
        >
          {directorOpen ? '▾' : '▸'} Director Mode
        </button>
        {directorOpen && (
          <div className="ds-body">
            <label className="ds-field">
              <span>Brief</span>
              <textarea
                rows={3}
                value={prompt}
                disabled={busy}
                placeholder="Make a punchy 15s vertical highlight reel with upbeat pacing"
                onChange={(event) => setPrompt(event.target.value)}
              />
            </label>
            <div className="view-actions">
              <button
                type="button"
                className="chip-btn primary"
                disabled={busy || !prompt.trim()}
                onClick={previewStoryboard}
              >
                {previewing ? 'Previewing…' : 'Preview Storyboard'}
              </button>
              <button
                type="button"
                className="chip-btn"
                disabled={busy || !canApply}
                onClick={applyPlan}
              >
                {applying ? 'Applying…' : 'Apply Plan'}
              </button>
            </div>
            {briefChanged && (
              <p className="ds-stale" role="status">Brief changed — preview again to apply</p>
            )}
            {preview?.preview && (
              <div className="ds-storyboard" data-testid="director-storyboard">
                <h3>Storyboard</h3>
                <ol className="ds-beats">
                  {(preview.preview.beats || []).map((beat) => (
                    <li key={beat.id}>
                      <strong>{beat.action}</strong>
                      {' '}
                      {formatRange(beat.start, beat.end)}
                      {beat.label ? ` · ${beat.label}` : ''}
                      <div className="ds-evidence">
                        Evidence: {(beat.evidenceIds || []).join(', ') || 'none'}
                      </div>
                    </li>
                  ))}
                </ol>
                {(preview.preview.cuts || []).length > 0 && (
                  <>
                    <h3>Cuts</h3>
                    <ul className="ds-beats">
                      {preview.preview.cuts.map((cut, i) => (
                        <li key={`${cut.action}-${cut.start}-${i}`}>
                          <strong>{cut.action}</strong> {formatRange(cut.start, cut.end)}
                          <div className="ds-evidence">
                            Evidence: {(cut.evidenceIds || []).join(', ') || 'none'}
                          </div>
                        </li>
                      ))}
                    </ul>
                  </>
                )}
                <h3>Critic notes</h3>
                <p className={preview.ok ? 'ds-ok' : 'ds-error'} role="status">{criticText}</p>
              </div>
            )}
            {directorStatus && <p className="ds-ok" role="status">{directorStatus}</p>}
            {directorError && <p className="ds-error" role="alert">{directorError}</p>}
          </div>
        )}
      </section>
    </div>
  );
}
