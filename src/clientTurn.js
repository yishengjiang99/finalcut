// One chat turn of the in-browser editor. Grok plans on the server (POST /api/v2/chat); every
// tool call comes back here and runs in ffmpeg.wasm; only small results (ok/error, duration,
// frame size) go back for the next round. The media is not part of any request.
import { toolFunctions, getCurrentFileMimeType, resetLastExecution, getLastExecution, setToolStatusListener, noteMediaAnalysisTurnStart } from './toolFunctions.js';
import { track, trackOnce, msBucket } from './telemetry.js';
import { noteDerivedVideo } from './captionLineage.js';
import { priorHistory } from './chatHistory.js';
import { carryTrackOnEdit, CAPTIONS_CLEARED_NOTICE } from './captionTrack.js';
import { probeMedia, summarizeProbe, subscribeEngine } from './wasm/ffmpegEngine.js';
import { runEditPlan } from './editPlan.js';
import { fingerprintBytes } from './mediaAnalysisClient.js';
import { noteEditPlanApplied } from './editBranchesClient.js';

// Tools that read other clips of the project (the 5th argument is the project).
const PROJECT_TOOLS = new Set(['concat_videos', 'analyze_media', 'search_media', 'apply_effect', 'clear_effect', 'plan_director_edit', 'commit_director_edit', 'save_edit_branch', 'list_edit_branches', 'switch_edit_branch', 'delete_transcript_segments', 'undo_last_edit']);

export const MAX_CLIENT_ROUNDS = 15;
const MAX_RESULT_TEXT = 600;

const toolLabel = name => String(name || 'edit').replace(/_/g, ' ');

/** Status line for tool `index` (0-based) of `total`. `progress` is 0 to 1 when FFmpeg reports it. */
export function toolRunStatus(name, index, total, { progress = null, etaSeconds = null } = {}) {
  const step = total > 1 ? `Step ${index + 1}/${total}… ` : '';
  const known = Number.isFinite(progress) && progress >= 0 && progress <= 1;
  return {
    text: `${step}Running ${toolLabel(name)}…`,
    ...(known ? { progress } : {}),
    ...(known && Number.isFinite(etaSeconds) ? { etaSeconds } : {}),
  };
}

export function mediaTypeOf(mimeType) {
  if (typeof mimeType !== 'string') return 'video';
  if (mimeType.startsWith('image/')) return 'image';
  if (mimeType.startsWith('audio/')) return 'audio';
  return 'video';
}

/** The small description of a file that the model is given: never the file itself. */
export function mediaSummary(metadata, mimeType, sizeBytes) {
  const probe = summarizeProbe(metadata);
  const type = mediaTypeOf(mimeType);
  const summary = { type };
  // A photo is one frame: no duration, frame rate or soundtrack to report.
  if (type !== 'image' && Number.isFinite(probe.duration)) summary.duration = Math.round(probe.duration * 1000) / 1000;
  if (probe.width) summary.width = probe.width;
  if (probe.height) summary.height = probe.height;
  if (type !== 'image' && probe.fps) summary.fps = probe.fps;
  if (type !== 'image') summary.hasAudio = probe.hasAudio;
  if (Number.isFinite(sizeBytes)) summary.sizeBytes = sizeBytes;
  return summary;
}

async function describeMedia(bytes, mimeType) {
  try {
    return mediaSummary(await probeMedia(bytes, mimeType), mimeType, bytes.length);
  } catch (error) {
    if (error?.code === 'cancelled') throw error;
    // The model can still plan from the type alone.
    return { type: mediaTypeOf(mimeType) };
  }
}

// `media` as POST /api/v2/chat accepts it (sizeBytes is for the tool result only).
const mediaForRequest = ({ sizeBytes, ...media }) => media;

/**
 * The tool result the model reads. Tool functions return a sentence; anything starting with
 * "Failed" is a failure.
 */
export function toolResultFor(text, execution, output) {
  const message = String(text || '').trim().slice(0, MAX_RESULT_TEXT);
  const failed = !message || /^Failed\b/i.test(message);
  const executedOn = execution?.executedOn || 'browser';
  if (!failed) return { ok: true, executedOn, message, ...(output ? { output } : {}) };
  if (execution?.errorCode === 'skipped_by_user') return { ok: false, error: 'skipped_by_user', executedOn, message };
  return { ok: false, error: execution?.errorCode || 'failed', executedOn, message: message || 'The tool returned no result.' };
}

/**
 * One run_edit_plan in the browser. Steps share the file; a failed step restores
 * the bytes from before the plan so the user still has a single undo boundary
 * (nothing from the plan remains).
 */
async function executeBrowserEditPlan(call, ctx) {
  if (call.argumentsError) {
    return { ok: false, error: call.argumentsError, executedOn: 'browser', message: 'The edit plan could not be run.' };
  }
  const snapshot = ctx.snapshot;
  const mime = getCurrentFileMimeType();
  const result = await runEditPlan(call.arguments, {
    allowTool: (name) => name !== 'run_edit_plan' && Object.hasOwn(toolFunctions, name) && typeof toolFunctions[name] === 'function',
    onStep: (index, total, step) => {
      ctx.setRunning({ name: step.tool, index, total });
      ctx.report(toolRunStatus(step.tool, index, total));
    },
    runStep: async (tool, args) => {
      const toolFunction = toolFunctions[tool];
      const before = ctx.working();
      resetLastExecution();
      const started = Date.now();
      const text = tool === 'add_video_transition' || PROJECT_TOOLS.has(tool)
        ? await toolFunction(args, before, ctx.setWorking, ctx.addMessage, PROJECT_TOOLS.has(tool) ? ctx.project : ctx.uploadedVideos)
        : await toolFunction(args, before, ctx.setWorking, ctx.addMessage);
      if (ctx.signal?.aborted) throw new Error('Job cancelled');
      const changed = ctx.working() !== before;
      const described = changed ? await describeMedia(ctx.working(), mime) : null;
      const stepResult = toolResultFor(text, getLastExecution(), described || undefined);
      track('tool_executed', {
        tool, ok: Boolean(stepResult.ok), engine: 'browser', ms_bucket: msBucket(Date.now() - started),
      });
      if (stepResult.ok) trackOnce('first_edit', { tool });
      if (!stepResult.ok) return stepResult;
      return { ok: true, output: described || { message: stepResult.message } };
    },
  });
  ctx.setRunning(null);
  if (!result.ok) {
    if (ctx.working() !== snapshot) ctx.setWorking(snapshot);
    ctx.setMedia(ctx.mediaBefore);
    return { ...result, executedOn: 'browser' };
  }
  if (ctx.working() !== snapshot) {
    const described = await describeMedia(ctx.working(), mime);
    ctx.setMedia(described);
    result.output = { ...(result.output || {}), ...described };
  }
  try {
    noteEditPlanApplied(call.arguments?.steps, await fingerprintBytes(snapshot));
  } catch {
    noteEditPlanApplied(call.arguments?.steps);
  }
  return { ...result, executedOn: 'browser' };
}

/**
 * @param {object} turn
 * @param {object[]} turn.messages     chat history; this turn's exchange is appended to it
 * @param {Uint8Array} turn.videoFileData
 * @param {(body: object) => Promise<object>} turn.post   POST /api/v2/chat, returns the parsed reply
 * @param {AbortSignal} [turn.signal]
 * @param {object} turn.ui  { setProcessing, setVideoFileData, addMessage, addAssistantMessage, nextId, onStatus, onToolStart, uploadedVideos, project }
 * @returns {Promise<'done'>}
 */
export async function runClientTurn({ messages, videoFileData, post, signal, ui }) {
  const { setProcessing, setVideoFileData, addMessage, addAssistantMessage, nextId, onStatus, onToolStart, uploadedVideos, project } = ui;
  const report = status => { if (status) onStatus?.(status); };
  const latestUser = [...messages].reverse().find(m => m?.role === 'user' && !m?.excludeFromAPI && !m?.apiContent);
  if (!latestUser) return 'done';
  // New turn: an analysis-upload decline from an earlier turn stops muting
  // the consent prompt (grants are remembered for the session regardless).
  noteMediaAnalysisTurnStart();

  let working = videoFileData;
  const setWorking = data => {
    noteDerivedVideo(working, data);
    working = data;
    setVideoFileData(data);
  };

  // Engine and tool progress for whichever tool is running.
  let running = null; // { name, index, total }
  const unsubscribe = subscribeEngine(state => {
    if (state.phase === 'loading') report({ text: 'Downloading the video engine (first edit only)…' });
    else if (state.phase === 'running' && running) report(toolRunStatus(running.name, running.index, running.total, state));
  });
  setToolStatusListener(status => report(status));

  try {
    report({ text: 'Reading the file…' });
    let media = await describeMedia(working, getCurrentFileMimeType());
    // The earlier turns go along as text, so an answer like "Default" still has its question and request.
    let conversation = [...priorHistory(messages), { role: 'user', content: latestUser.content }];
    let turnToken;

    for (let round = 0; round < MAX_CLIENT_ROUNDS; round += 1) {
      if (signal?.aborted) throw new Error('Job cancelled');
      report({ text: round === 0 ? 'Planning the edit…' : 'Checking the result…' });
      const clips = project?.listClips?.() ?? [];
      const reply = await post({ messages: conversation, media: mediaForRequest(media), ...(clips.length > 1 ? { clips } : {}), ...(turnToken ? { turnToken } : {}) });

      if (reply.status !== 'tool_calls' || !reply.toolCalls?.length) {
        const text = typeof reply.message === 'string' && reply.message.trim() ? reply.message.trim() : 'Done.';
        messages.push({ role: 'assistant', content: text, id: addAssistantMessage(text) });
        return 'done';
      }

      conversation = reply.messages;
      turnToken = reply.turnToken;
      const assistant = conversation.at(-1);
      messages.push({ role: 'assistant', content: assistant?.content ?? null, tool_calls: assistant?.tool_calls || [], id: nextId() });

      setProcessing(true);
      try {
        let blocked = null; // the tool whose failure stops the rest of this round
        for (const [index, call] of reply.toolCalls.entries()) {
          if (signal?.aborted) throw new Error('Job cancelled');
          let result;
          if (blocked) {
            // Later calls were planned for the output of the one that failed.
            result = { ok: false, error: 'not_run', executedOn: 'browser', message: `Not run because ${blocked} failed.` };
          } else if (call.name === 'run_edit_plan') {
            result = await executeBrowserEditPlan(call, {
              working: () => working,
              setWorking,
              snapshot: working,
              signal,
              addMessage,
              report,
              project,
              uploadedVideos,
              mediaBefore: media,
              setMedia: (next) => { media = next; },
              setRunning: (next) => { running = next; },
            });
            if (signal?.aborted) throw new Error('Job cancelled');
            if (!result.ok) blocked = call.name;
          } else {
            const toolFunction = Object.hasOwn(toolFunctions, call.name) ? toolFunctions[call.name] : null;
            if (call.argumentsError || typeof toolFunction !== 'function') {
              result = { ok: false, error: call.argumentsError || 'unknown_tool', executedOn: 'browser', message: `"${call.name}" could not be run.` };
            } else {
              running = { name: call.name, index, total: reply.toolCalls.length };
              report(toolRunStatus(call.name, index, reply.toolCalls.length));
              onToolStart?.(call.name, call.arguments);
              resetLastExecution();
              const toolStartedAt = Date.now();
              const before = working;
              const text = call.name === 'add_video_transition' || PROJECT_TOOLS.has(call.name)
                ? await toolFunction(call.arguments, working, setWorking, addMessage, PROJECT_TOOLS.has(call.name) ? project : uploadedVideos)
                : await toolFunction(call.arguments, working, setWorking, addMessage);
              running = null;
              if (signal?.aborted) throw new Error('Job cancelled');
              const changed = working !== before;
              // A caption overlay follows edits that keep the timeline (a trim shifts it); any other edit clears it, with a note.
              if (changed && carryTrackOnEdit(before, working, call.name, call.arguments) === 'cleared') addMessage({ text: CAPTIONS_CLEARED_NOTICE });
              if (changed) media = await describeMedia(working, getCurrentFileMimeType());
              result = toolResultFor(text, getLastExecution(), changed ? media : undefined);
              if (result.ok) trackOnce('first_edit', { tool: call.name });
              if (call.name === 'generate_captions' || call.name === 'lyric_captions') {
                trackOnce('captions_start', { tool: call.name, ok: Boolean(result.ok) });
                if (call.arguments && (call.arguments.translate_language || call.arguments.target_language)) trackOnce('translate', { tool: call.name, ok: Boolean(result.ok) });
              }
              track('tool_executed', { tool: call.name, ok: Boolean(result.ok), engine: String(result.executedOn || 'browser').slice(0, 32), ms_bucket: msBucket(Date.now() - toolStartedAt) });
            }
            if (!result.ok) blocked = call.name;
          }
          const content = JSON.stringify(result);
          conversation.push({ role: 'tool', tool_call_id: call.id, content });
          messages.push({ role: 'tool', tool_call_id: call.id, name: call.name, content, id: nextId() });
        }
      } finally {
        running = null;
        setProcessing(false);
      }
    }
    throw new Error('The edit did not finish within the allowed number of steps');
  } finally {
    unsubscribe();
    setToolStatusListener(null);
  }
}
