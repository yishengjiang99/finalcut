import { useEffect, useRef } from 'react';
import { track } from './telemetry.js';
import logoUrl from './brand/logo-96.webp';
import posterUrl from './brand/explainer-poster.webp';
import explainerVideoUrl from '../docs/finalcap-explainer.mp4';

// Landing page for grepawk.com. It is pre-rendered into dist/index.html at build time
// (scripts/prerender-landing.mjs) so crawlers and first paint get real content before the JS
// bundle runs; React then replaces it with this same component. Keep every claim true for
// the main route: editing runs in the browser (ffmpeg.wasm), the video file is not uploaded to
// edit, and a step that needs the server asks first (see public/legal/privacy.html).

export const landingStats = [
  ['33', 'Effects in one shared registry'],
  ['0', 'Uploads needed to edit'],
  ['9:16 · 1:1 · 16:9', 'Social formats'],
  ['MP4 · WebM · MOV', 'Export formats']
];

export const landingFeatures = [
  ['💬', 'Edit video by chat', 'Describe the edit in plain English. Trim, crop, resize, rotate or add text, join clips, or cut out a middle section and join the rest. Ask for several edits in one message and FinalCap runs them in order, as a plan.', 'cut out 0:08–0:14 and join the rest'],
  ['🔤', 'Auto captions and subtitles', 'Transcribe speech in your browser (or in the cloud, audio only, if you opt in), translate the captions on our server, and burn them in at the top or bottom. Bilingual captions show the original line with its translation, and songs can get lyric captions matched to the words.', 'add Spanish captions'],
  ['🎨', 'Color and transitions', 'Brightness, contrast, saturation, hue, color filters and transitions between clips. Each one is an FFmpeg filter, and each can be aimed at a whole clip or at a time range inside it, such as just the middle six seconds.', 'warm up the middle six seconds'],
  ['📱', 'Resize for Reels, TikTok and Shorts', 'Reframe to 9:16 for Reels, TikTok and Shorts, 1:1 for feeds or 16:9 for YouTube with one sentence.', 'make it vertical'],
  ['⚡', 'Speed and audio', 'Change speed, volume and fades, normalize loudness, equalize, and trim silence from the start or end.', 'make it 2x faster'],
  ['📦', 'Convert and export', 'Convert to MP4, WebM, MOV or MKV, or extract the audio as MP3, WAV or AAC, rendered in your browser.', 'convert to WebM']
];

export const landingSteps = [
  ['Open your video', 'Pick a video or audio file, or try the built-in sample. Opening a file does not upload it.', '"sample-lake.mp4 attached ✓"'],
  ['Describe the edit', "Type it the way you'd brief an editor. Ask follow-ups, stack changes, and go back to any earlier version.", '"Cut the boring middle and punch up the colors"'],
  ['Download the result', "FFmpeg renders the edit in your browser. Save the file when it's ready.", '"✓ Done. Download MP4"']
];

export const landingAnalysis = [
  ['🎬', 'Scenes and shots', 'Every cut in the clip, listed with its start time. Jump to a scene or trim by scene instead of scrubbing through the timeline.', 'where does the second scene start?'],
  ['🔇', 'Silence and black frames', 'Quiet stretches and black segments come back as time ranges, so you can cut them, keep them or skip them.', 'where are the silent parts?'],
  ['🔊', 'Loudness, measured', 'Integrated loudness in LUFS and true peak in dBTP for the whole clip, measured from the audio itself.', 'how loud is this clip?'],
  ['🔎', 'Find a moment', 'Once a clip has captions, search for a word or phrase and get the timestamp where it is said, with the matching caption line as the evidence.', 'find where I say welcome back']
];

// Keep these answers identical to the FAQPage JSON-LD in index.html.
export const landingFaq = [
  ['Does FinalCap upload my video?', 'For edits, no: trimming, effects, captions and export run in your browser, so your video file stays on your device. Media analysis is the exception. It runs on our server, and the editor asks for your explicit OK before uploading a clip for it. A few optional steps send audio only, never the video: cloud transcription if you opt in, and lyric captions.'],
  ['How do captions work?', 'A Whisper speech model runs in your browser (WebGPU or WebAssembly) and transcribes the audio on your device. FinalCap can burn the captions into the video or export them as SRT and VTT files. Translating captions sends only the caption text to the server.'],
  ['What can I edit?', 'Trim and join clips, cut out a middle section and join the rest in one step, crop and resize (9:16, 1:1 and 16:9), change speed, adjust color, add text and transitions, fix audio, and convert or export to MP4, WebM, MOV or MKV. Effects can be aimed at one clip or at a time range inside it.'],
  ['Can FinalCap find a moment in my video?', 'Yes, in the web editor. Ask it to analyze the clip, then ask where the silent parts are, where the screen goes black, how loud it is, or, once the clip has captions, when a word or phrase is said. The answers come from measurements our server takes after you approve the upload. Media analysis is not in the iPhone app yet.'],
  ['What does the AI see?', 'Your typed request and up to four small still frames from the video, so it can plan the edit. The AI never receives the video file itself, and it can only choose edits FinalCap knows how to run. When you approve a media analysis, our server measures the clip and the AI answers from those measurements, with timestamps.'],
  ['Is FinalCap free?', 'FinalCap is free to try: the sample video works with no sign-in and no subscription. Editing your own videos needs a Google sign-in and a FinalCap subscription.'],
  ['Does FinalCap work on mobile?', 'Yes. FinalCap for iPhone is on the App Store, with the same chat-to-edit workflow and edits applied on your iPhone. The web editor runs in a desktop browser.']
];

export const landingExamples = [
  ['🏙️', 'linear-gradient(135deg,#1a2233,#2c3a58)', '"Convert to 9:16 for Instagram Reels"', '✓ Cropped to 1080×1920'],
  ['🎤', 'linear-gradient(135deg,#231a33,#3a2c58)', '"Generate captions and translate them to Spanish"', '✓ Captions transcribed, translated and burned in'],
  ['🌅', 'linear-gradient(135deg,#1a3327,#2c5844)', '"Trim 0:05–0:15, 2x speed, boost saturation"', '✓ 3 edits chained']
];

// Start the hero video only after the page has loaded, so its download does not compete with
// the first paint (the poster frame shows until then).
function useDeferredAutoplay(ref) {
  useEffect(() => {
    const video = ref.current;
    if (!video || typeof window === 'undefined') return undefined;
    let timer;
    const start = () => {
      timer = setTimeout(() => {
        video.muted = true;
        video.preload = 'auto';
        const playing = video.play?.();
        if (playing && typeof playing.catch === 'function') playing.catch(() => {});
      }, 1200);
    };
    if (document.readyState === 'complete') start();
    else window.addEventListener('load', start, { once: true });
    return () => {
      clearTimeout(timer);
      window.removeEventListener('load', start);
    };
  }, [ref]);
}

// Other apps by the same developer (cross-links only; these hosts have their own sitemaps).
const sisterApps = [
  {
    href: 'https://photo.grepawk.com/',
    cta: 'sister_photo',
    icon: '📷',
    name: 'ProTune AI Camera for iPhone',
    description: 'An AI camera that sets shutter, ISO, exposure, white balance and focus for the scene when you tap Auto Optimize. It changes the camera settings and applies no filters.',
    status: 'On the App Store',
  },
  {
    href: 'https://music.grepawk.com/',
    cta: 'sister_music',
    icon: '🎼',
    name: 'AI Music Radar: audio to sheet music',
    description: 'Play, sing or hum and AI Music Radar writes the notes live on your iPhone, then exports MIDI, MusicXML and PDF. Try the web demo today.',
    status: 'iPhone app coming soon',
  },
];

export default function Landing({ onGetStarted, onLoadSample, authError }) {
  const videoRef = useRef(null);
  useDeferredAutoplay(videoRef);

  return (
    <div className="fc landing">
      <nav className="lp-nav" aria-label="Main">
        <div className="wrap">
          <a className="lp-brand" href="/">
            <img src={logoUrl} alt="FinalCap logo" width="30" height="30" />
            FinalCap
          </a>
          <div className="lp-nav-links">
            <a href="#features">Features</a>
            <a href="#analysis">Analysis</a>
            <a href="#how">How it works</a>
            <a href="#examples">Examples</a>
            <a href="/blog">Blog</a>
            <a href="#privacy">Privacy</a>
            <a href="#faq">FAQ</a>
            <a href="/about">About</a>
          </div>
          <div className="spacer" />
          <button className="btn-ghost" onClick={onGetStarted}>Sign in</button>
          <button className="btn-primary" onClick={onGetStarted}>Get started free</button>
        </div>
      </nav>

      <header className="hero">
        <div className="wrap">
          <div>
            <div className="eyebrow"><span className="dot" /> AI video editor that runs in your browser</div>
            <h1>Edit video by <span className="grad">describing it.</span></h1>
            <p className="hero-sub">Type the edit you want, such as a trim, captions, a color change, a speed change or a new format. FinalCap turns your words into FFmpeg edits that run in your browser, so your video file is not uploaded to edit. Ask what is in a clip and it can measure the scenes, silences, black frames and loudness too.</p>

            {authError && <div className="auth-error">{authError}</div>}

            <div className="cta-row">
              <button className="btn-primary big" onClick={onGetStarted}>Start editing free</button>
              <button className="btn-secondary" onClick={onLoadSample}><span className="play">▶</span> Try the sample video</button>
            </div>
            <div className="micro-proof">
              <span><span className="ok">✓</span> Free to try</span>
              <span><span className="ok">✓</span> No credit card</span>
              <span><span className="ok">✓</span> No upload to edit</span>
            </div>
          </div>
          <div className="hero-visual" aria-hidden="true">
            <div className="editor-card">
              <div className="ec-video">
                <video ref={videoRef} src={explainerVideoUrl} poster={posterUrl} muted loop playsInline preload="none" width="640" height="360" />
                <span className="tag">preview</span>
              </div>
              <div className="ec-chat">
                <div className="ec-bubble user">Convert this to 9:16 for Reels and add burned-in captions</div>
                <div className="ec-bubble ai"><b>✓ Done</b>: cropped to 1080×1920, captions burned in.</div>
              </div>
            </div>
            <div className="float-card fc-1">
              <div className="ic">💬</div>
              <div>Captions generated<small>Translate to Spanish and more</small></div>
            </div>
            <div className="float-card fc-2">
              <div className="ic">⚙️</div>
              <div>Rendering in your browser…<div className="pbar-mini"><i /></div></div>
            </div>
          </div>
        </div>
      </header>

      <div className="stats">
        <div className="wrap">
          {landingStats.map(([num, label]) => (
            <div className="stat" key={label}>
              <div className="num"><span className="grad">{num}</span></div>
              <div className="lbl">{label}</div>
            </div>
          ))}
        </div>
      </div>

      <section className="block" id="features">
        <div className="wrap">
          <div className="kicker reveal">Features</div>
          <h2 className="sec reveal">An AI video editor you control with chat</h2>
          <p className="sec-sub reveal">FinalCap maps each plain-English request to FFmpeg filters and commands.</p>
          <div className="feat-grid">
            {landingFeatures.map(([icon, name, description, example]) => (
              <div className="feat reveal" key={name}>
                <div className="fic">{icon}</div>
                <h3>{name}</h3>
                <p>{description}</p>
                <span className="try">Try: "{example}" →</span>
              </div>
            ))}
          </div>
          <nav className="guides" aria-label="Step-by-step guides">
            <span>Step-by-step guides:</span>
            <a href="/add-subtitles">Add subtitles to a video</a>
            <a href="/translate-subtitles">Translate subtitles</a>
            <a href="/add-lyrics-to-video">Add lyrics to a video</a>
            <a href="/edit-video-without-uploading">Edit video without uploading</a>
            <a href="/about">About FinalCap</a>
            <a href="/finalcap-vs-capcut">FinalCap vs CapCut</a>
            <a href="/finalcap-vs-descript">FinalCap vs Descript</a>
          </nav>
          <div className="cta-row">
            <button className="btn-primary" onClick={onGetStarted}>Open the editor</button>
          </div>
        </div>
      </section>

      <section className="block alt" id="how">
        <div className="wrap">
          <div className="kicker reveal">How it works</div>
          <h2 className="sec reveal">How to edit a video by chat, in three steps</h2>
          <p className="sec-sub reveal">Open a file, type the edit, download the result.</p>
          <div className="steps">
            {landingSteps.map(([name, description, example], index) => (
              <div className="step reveal" key={name}>
                <div className="n">{index + 1}</div>
                <h3>{name}</h3>
                <p>{description}</p>
                <div className="eg">{example}</div>
              </div>
            ))}
          </div>
          <div className="cta-row">
            <button className="btn-primary" onClick={onGetStarted}>Open the editor</button>
          </div>
        </div>
      </section>

      <section className="block" id="examples">
        <div className="wrap">
          <div className="kicker reveal">Examples</div>
          <h2 className="sec reveal">Example prompts: trim, captions, 9:16 and more</h2>
          <p className="sec-sub reveal">Paste any of these into the editor.</p>
          <div className="examples">
            {landingExamples.map(([icon, background, prompt, result]) => (
              <div className="ex reveal" key={prompt}>
                <a className="thumb" style={{ background }} href={`/?start=sample&prompt=${encodeURIComponent(prompt.replace(/^"|"$/g, ''))}`} aria-label={`Try ${prompt} in the editor on the sample video`}>{icon}<span className="arrow" aria-hidden="true">→</span></a>
                <div className="cap">
                  <div className="q">{prompt}</div>
                  <div className="a">{result}</div>
                </div>
              </div>
            ))}
          </div>
          <div className="cta-row">
            <button className="btn-primary" onClick={onGetStarted}>Open the editor</button>
          </div>
        </div>
      </section>

      <section className="block alt" id="analysis">
        <div className="wrap">
          <div className="kicker reveal">Media analysis</div>
          <h2 className="sec reveal">Ask what is in the clip, not just what to do to it</h2>
          <p className="sec-sub reveal">Type "analyze this clip" and FinalCap measures the clip: scene changes, silences, black frames and loudness, each with timestamps taken from the measurement itself. Ask follow-ups in plain words and the answers cite that evidence, not an estimate.</p>
          <div className="feat-grid">
            {landingAnalysis.map(([icon, name, description, example]) => (
              <div className="feat reveal" key={name}>
                <div className="fic">{icon}</div>
                <h3>{name}</h3>
                <p>{description}</p>
                <span className="try">Try: "{example}" →</span>
              </div>
            ))}
          </div>
          <div className="feat-grid">
            <div className="feat reveal">
              <h3>Edits run on your device</h3>
              <p>Trimming, effects, captions and export run in your browser, with FFmpeg and Whisper compiled to WebAssembly. Your video file is not uploaded to edit.</p>
            </div>
            <div className="feat reveal">
              <h3>Analysis runs on our server, only with your OK</h3>
              <p>Measuring a clip needs the file on our server, so the editor shows an upload prompt first. The clip is sent only if you agree, and a declined prompt means nothing is uploaded.</p>
            </div>
          </div>
          <div className="cta-row">
            <button className="btn-primary" onClick={onGetStarted}>Analyze your first clip</button>
          </div>
        </div>
      </section>

      <section className="block" id="privacy">
        <div className="wrap">
          <div className="kicker reveal">Privacy</div>
          <h2 className="sec reveal">A private video editor that runs edits in your browser, not on our server</h2>
          <p className="sec-sub reveal">
            FinalCap reads your file straight from your device. Edits run in your browser with FFmpeg compiled to
            WebAssembly, and captions are transcribed by default with a speech model that also runs in your browser. To plan an
            edit, the AI receives your typed request and up to four small still frames, never the video file itself.
            Translating captions sends only the caption text. Media analysis is the one feature that needs the file on
            our server: the editor shows an upload prompt first, and the clip is sent only if you agree. If another step
            can't run in your browser, FinalCap asks before uploading anything; lyric captions, for example, send only
            the audio track.
            {' '}<a href="/legal/privacy.html">Read the privacy policy</a>.
          </p>
        </div>
      </section>

      <section className="block alt" id="iphone">
        <div className="wrap">
          <div className="kicker reveal">iPhone</div>
          <h2 className="sec reveal">FinalCap for iPhone is on the App Store</h2>
          <p className="sec-sub reveal">The same chat-to-edit workflow, with edits applied on your iPhone. <a href="https://apps.apple.com/us/app/finalcap-ai-video-editor/id6815060815" onClick={() => track('cta_click', { cta: 'app_store', placement: 'iphone_section' })}>Get FinalCap on the App Store</a>. Media analysis is not in the iPhone app yet; it is in the web editor above.</p>
        </div>
      </section>

      <section className="block" id="faq">
        <div className="wrap">
          <div className="kicker reveal">FAQ</div>
          <h2 className="sec reveal">Questions about FinalCap</h2>
          <div className="feat-grid">
            {landingFaq.map(([question, answer]) => (
              <div className="feat reveal" key={question}>
                <h3>{question}</h3>
                <p>{answer}</p>
              </div>
            ))}
          </div>
          <nav className="guides" aria-label="Learn more about FinalCap">
            <span>Learn more:</span>
            <a href="/edit-video-without-uploading">How no-upload editing works</a>
            <a href="/about">About FinalCap</a>
          </nav>
          <div className="cta-row">
            <button className="btn-primary" onClick={onGetStarted}>Open the editor</button>
          </div>
        </div>
      </section>

      <section className="block alt" id="more-apps" aria-labelledby="more-apps-title">
        <div className="wrap">
          <div className="kicker reveal">More apps</div>
          <h2 className="sec reveal" id="more-apps-title">More apps by the same developer</h2>
          <div className="feat-grid more-apps-grid">
            {sisterApps.map(({ href, cta, icon, name, description, status }) => (
              <a className="feat reveal more-app" key={href} href={href} onClick={() => track('cta_click', { cta, placement: 'more_apps' })}>
                <div className="fic" aria-hidden="true">{icon}</div>
                <h3>{name}</h3>
                <p>{description}</p>
                <span className="try">{status} →</span>
              </a>
            ))}
          </div>
        </div>
      </section>

      <div className="wrap">
        <div className="cta-band reveal">
          <h2>Edit your video with one sentence.</h2>
          <p>Open a video, describe your first edit, and download the result. It takes less than a minute, and edits run in your browser, so your video file stays on your device.</p>
          <div className="cta-row">
            <button className="btn-primary big" onClick={onGetStarted}>Start editing free</button>
            <button className="btn-secondary" onClick={onLoadSample}>Try with a sample video</button>
          </div>
        </div>
      </div>

      <footer>
        <div className="wrap">
          <span>FinalCap is an AI video editor that runs in your browser.</span>
          <div className="spacer" />
          <a href="/legal/privacy.html">Privacy</a>
          <a href="/legal/terms.html">Terms</a>
          <a href="/legal/licenses.html">Open-source licenses</a>
          <a href="/legal/support.html">Support</a>
          <a href="/blog">Blog</a>
          <a href="https://blog.grepawk.com/">blog.grepawk.com</a>
        </div>
        <nav className="wrap footer-more" aria-label="Guides">
          <span>Guides:</span>
          <a href="/add-subtitles">Add subtitles to a video</a>
          <a href="/translate-subtitles">Translate video subtitles</a>
          <a href="/add-lyrics-to-video">Add lyrics to a video</a>
          <a href="/edit-video-without-uploading">Edit video without uploading</a>
          <a href="/about">About FinalCap</a>
          <a href="/finalcap-vs-capcut">FinalCap vs CapCut</a>
          <a href="/finalcap-vs-descript">FinalCap vs Descript</a>
        </nav>
        <nav className="wrap footer-more" aria-label="More apps by the same developer">
          <span>More apps:</span>
          <a href="https://photo.grepawk.com/" onClick={() => track('cta_click', { cta: 'sister_photo', placement: 'footer' })}>ProTune AI Camera: auto shutter, ISO and focus for iPhone</a>
          <a href="https://music.grepawk.com/" onClick={() => track('cta_click', { cta: 'sister_music', placement: 'footer' })}>AI Music Radar: turn what you hear into sheet music</a>
        </nav>
      </footer>
    </div>
  );
}
