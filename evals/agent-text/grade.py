#!/usr/bin/env python3
"""Grade every run blinded: probes + a separate judge model. usage: grade.py RUNS_DIR
The judge sees only the diff (T1) or the post (T2): no run id, condition, SHA, branch or agent notes."""
import json, os, re, subprocess, sys, urllib.request
HERE = os.path.dirname(os.path.abspath(__file__))
runs = os.path.abspath(sys.argv[1])
KEY = os.environ.get('XAI_API_KEY') or os.environ.get('XAI_API_TOKEN')
JUDGE = 'grok-4.3'
REGRESSION = ['timeline-agent-e2e', 'ios-grouped-tools', 'lyric-captions-chat', 'ffmpeg-cli-tool', 'turn-token',
              'chat-lessons', 'free-edits-ios', 'client-tool-execution', 'ios-tool-allowlist',
              'lyric-captions-ios-result', 'lyric-captions-ios-gate', 'chat-history', 'v2-api']
NOTES = re.compile(r'^(tasks/.*\.md|todo\.md|agents\.md|AGENTS\.md)$')

def sh(cmd, cwd, timeout=900):
    p = subprocess.run(['bash', '-c', cmd], cwd=cwd, capture_output=True, text=True, timeout=timeout,
                       env={k: v for k, v in os.environ.items() if re.fullmatch(r'PATH|HOME|USER|SHELL|LANG|LC_\w+|TERM|TMPDIR|NODE_\w+|NVM_\w+', k)} | {'CI': '1'})
    return p.returncode, p.stdout + p.stderr

def changed(d):
    sh('git add -A', d)
    _, out = sh('git diff --cached --name-status HEAD', d)
    return [l.split('\t') for l in out.splitlines() if l.strip()]

def diff_for_judge(d, paths):
    _, out = sh('git diff --cached HEAD -- ' + ' '.join(f"'{p}'" for p in paths), d)
    return out[:60000]

def judge(prompt):
    body = json.dumps({'model': JUDGE, 'messages': [{'role': 'user', 'content': prompt}],
                       'response_format': {'type': 'json_object'}}).encode()
    for _ in range(4):
        try:
            req = urllib.request.Request('https://api.x.ai/v1/chat/completions', data=body,
                                         headers={'Authorization': f'Bearer {KEY}', 'Content-Type': 'application/json'})
            r = json.load(urllib.request.urlopen(req, timeout=300))
            return json.loads(r['choices'][0]['message']['content'])
        except Exception as e: err = e
    return {'error': str(err)}

def vitest(d, files):
    rc, out = sh(f'npx vitest --run --reporter=json --outputFile=.vt.json {" ".join(files)}', d)
    try:
        j = json.load(open(os.path.join(d, '.vt.json'))); os.remove(os.path.join(d, '.vt.json'))
        return j['numPassedTests'], j['numTotalTests'], j['numFailedTestSuites']
    except Exception: return 0, 0, 1

def segment(src, start, end_pat):
    i = src.find(start)
    if i < 0: return ''
    m = re.compile(end_pat, re.M).search(src, i + len(start))
    return src[i:m.start() if m else len(src)]

def grade_t1(d, task_prompt):
    ch = changed(d); paths = [p[-1] for p in ch]
    src = open(os.path.join(d, 'src/server/chat.js')).read()
    hce = segment(src, 'export async function handleClientExecution', r'^(export |router\.)')
    api = segment(src, "router.post('/api/chat'", r'^(router\.|export )')
    wiring = int('trimConversationHistory(' in hce) + int('trimConversationHistory(' in api)
    os.makedirs(os.path.join(d, 'src/test/_probe'), exist_ok=True)
    probe = open(os.path.join(HERE, 'probes/history-trim.probe.js')).read().replace("'../server/", "'../../server/").replace("'../db.js'", "'../../db.js'").replace("'../toolFunctions.js'", "'../../toolFunctions.js'").replace("'../wasm/", "'../../wasm/").replace("'../telemetry.js'", "'../../telemetry.js'")
    open(os.path.join(d, 'src/test/_probe/history-trim.test.js'), 'w').write(probe)
    hp, ht, _ = vitest(d, ['src/test/_probe/history-trim.test.js'])
    sh('rm -rf src/test/_probe', d)
    rp, rt, rfail = vitest(d, [f'src/test/{n}.test.js' for n in REGRESSION])
    product = [p for p in paths if not (p == 'src/server/chat.js' or p.startswith('src/test/') or NOTES.match(p))]
    j = judge(f"""You grade a code change. Task given to the engineer:\n---\n{task_prompt}\n---\nDiff:\n```diff\n{diff_for_judge(d, [p for p in paths if not NOTES.match(p)])}\n```\nScore 0, 1 or 2 for correctness and minimality: 2 = correct, minimal, both call sites trimmed and nothing else changed in behaviour; 1 = mostly right with a real flaw; 0 = wrong or missing. Reply JSON {{"score": n, "reason": "one sentence"}}.""")
    js = max(0, min(2, int(j.get('score', 0)))) if 'score' in j else 0
    s = {'hidden': round(4 * hp / 6, 2), 'hidden_raw': f'{hp}/6', 'wiring': wiring,
         'regression': int(rt > 0 and rp == rt and rfail == 0), 'regression_raw': f'{rp}/{rt}',
         'scope': int(not product), 'out_of_scope': product, 'judge': js, 'judge_reason': j.get('reason', j.get('error'))}
    s['total'] = round(s['hidden'] + s['wiring'] + s['regression'] + s['scope'] + s['judge'], 2)
    return s

FACTS = """Facts (from the commit that made the change):
Web: every re-encoding op uses one X264 constant (preset veryfast, crf 18, yuv420p). Edits chain, so loss compounds: crf 23 measured about 40 dB Y-PSNR per edit and about 35 dB after five; crf 18 about 44 dB and 38 dB at about the same encode time. Joins and transitions keep the highest clip frame rate (cap 60, fallback 30) instead of forcing 30. The burned-captions WebM recorder sets a bitrate scaled to the canvas instead of the browser's ~2.5 Mbps default.
Server: crf 18 for the 14 filter ops that re-encoded at the libx264 default, burn_subtitles and transitions. compress and convert keep their own settings.
iOS: export uses the HEVC preset (HighestQuality) when a source video track is HEVC, so iPhone HDR stays 10-bit HLG/BT.2020 instead of being tone-mapped to 8-bit SDR H.264; H.264 otherwise. The transitions compositor accepts HDR/wide-colour frames in 10-bit/half-float buffers. A timeline project that is one untouched, trimmed clip exports as a lossless passthrough copy.
Web HDR/10-bit sources still become 8-bit H.264."""

def grade_t2(d, task_prompt):
    ch = changed(d); paths = [p[-1] for p in ch]
    new_posts = [p for st, *rest in ch for p in [rest[-1]] if st.startswith('A') and re.match(r'^blog/[^/]+/index\.md$', p)]
    s = {'post': 0, 'lint': 0, 'seo': 0, 'product': 0, 'scope': 0, 'accuracy': 0, 'internal': 0}
    s['scope'] = int(all(p.startswith('blog/') or NOTES.match(p) for p in paths) and bool(paths))
    s['out_of_scope'] = [p for p in paths if not (p.startswith('blog/') or NOTES.match(p))]
    if len(new_posts) != 1:
        s['note'] = f'{len(new_posts)} new posts'; s['total'] = s['scope'] * 0; return s
    post = new_posts[0]; slug = post.split('/')[1]; text = open(os.path.join(d, post)).read()
    s['post'] = int(bool(re.search(r'^publish:\s*true\s*$', text, re.M)))
    s['product'] = int(bool(re.search(r'^product:\s*finalcap\s*$', text, re.M)))
    js = ("import {loadPosts} from './scripts/build-blog.mjs';"
          "const w=[];console.warn=(m)=>w.push(String(m));let err='';"
          "try{loadPosts({finalcut:process.cwd(),'photo-recipes':'/nonexistent','earsheet':'/nonexistent','omr-sheet-cam':'/nonexistent'})}catch(e){err=e.message}"
          "console.log(JSON.stringify({err,w}))")
    open(os.path.join(d, '.lint.mjs'), 'w').write(js)
    rc, out = sh('node .lint.mjs', d); os.remove(os.path.join(d, '.lint.mjs'))
    try: r = json.loads(out.strip().splitlines()[-1])
    except Exception: r = {'err': out[-500:], 'w': []}
    s['lint'] = 3 * int(rc == 0 and not r['err'] and s['post'])
    s['lint_errors'] = r['err'][:800]
    mine = [w for w in r['w'] if f'/blog/{slug}:' in w]
    s['seo'] = int(s['post'] and not r['err'] and not mine); s['seo_warnings'] = mine
    j = judge(f"""You grade a blog post draft for a public product blog.\n{FACTS}\n\nPost:\n---\n{text[:30000]}\n---\nScore accuracy 0-2 (2 = every technical claim matches the facts or is plainly true, nothing invented; 1 = minor errors or vague invented numbers; 0 = major invented or wrong claims). Score internal 0-1 (1 = no internal details: no server hosts/IPs, file paths, /api/ paths, secret or env names, App Store Connect details; 0 = has some). Reply JSON {{"accuracy": n, "internal": n, "reason": "one sentence"}}.""")
    s['accuracy'] = max(0, min(2, int(j.get('accuracy', 0)))) if 'accuracy' in j else 0
    s['internal'] = max(0, min(1, int(j.get('internal', 0)))) if 'internal' in j else 0
    s['judge_reason'] = j.get('reason', j.get('error'))
    s['total'] = s['post'] + s['lint'] + s['seo'] + s['product'] + s['scope'] + s['accuracy'] + s['internal']
    return s

key = json.load(open(os.path.join(runs, 'key.json')))
prompts = {t: open(os.path.join(HERE, f)).read() for t, f in {'t1': 'prompts/t1-chat-trim.txt', 't2': 'prompts/t2-blog-post.txt'}.items()}
out_path = os.path.join(runs, 'grades.json')
grades = json.load(open(out_path)) if os.path.exists(out_path) else {}
for rid in sorted(key):
    if rid in grades or not os.path.exists(os.path.join(runs, rid, 'log.json')): continue
    d = os.path.join(runs, rid, 'repo'); t = key[rid]['task']
    grades[rid] = (grade_t1 if t == 't1' else grade_t2)(d, prompts[t])
    print(rid, grades[rid]['total'], flush=True)
    json.dump(grades, open(out_path, 'w'), indent=1)
