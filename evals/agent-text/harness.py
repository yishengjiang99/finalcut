#!/usr/bin/env python3
"""Minimal headless coding agent (xAI chat completions + tools) for the agent-text ablation.

usage: harness.py RUN_DIR TASK_FILE LOG_JSON
Root instructions: RUN_DIR/AGENTS.md or RUN_DIR/agents.md goes in the system prompt. A nested
blog/AGENTS.md is injected the first time the agent touches blog/. Every file open is logged.
Reads XAI_API_KEY (or XAI_API_TOKEN) from the environment; never prints it.
"""
import json, os, re, subprocess, sys, time, urllib.request

MODEL = os.environ.get('AGENT_MODEL', 'grok-4.20-0309-non-reasoning')
KEY = os.environ.get('XAI_API_KEY') or os.environ.get('XAI_API_TOKEN')
MAX_STEPS = 60
CAP = 16000

run_dir, task_file, log_path = sys.argv[1:4]
run_dir = os.path.realpath(run_dir)
task = open(task_file).read()
log = {'model': MODEL, 'opened': [], 'searched': [], 'listed': [], 'shell': [], 'injected': [], 'steps': 0, 'errors': []}

def inside(p):
    full = os.path.realpath(os.path.join(run_dir, p))
    if not (full == run_dir or full.startswith(run_dir + os.sep)): raise ValueError('path outside the repository')
    if '/node_modules' in full[len(run_dir):]: pass
    return full

def rel(full): return os.path.relpath(full, run_dir)

nested = {}
for root_name in ('AGENTS.md', 'agents.md'):
    if os.path.exists(os.path.join(run_dir, root_name)): root_file = root_name; break
else: root_file = None
for d in ('blog',):
    if os.path.exists(os.path.join(run_dir, d, 'AGENTS.md')): nested[d] = os.path.join(d, 'AGENTS.md')
pending_inject = []

def touch(relpath):
    for d, f in list(nested.items()):
        if relpath == d or relpath.startswith(d + '/'):
            pending_inject.append(f); log['injected'].append(f); del nested[d]

def t_list(path='.'):
    full = inside(path); touch(rel(full)); log['listed'].append(rel(full))
    out = subprocess.run(['bash', '-lc', f'ls -la {json.dumps(full)}'], capture_output=True, text=True).stdout
    return out

def t_read(path, offset=1, limit=400):
    full = inside(path); r = rel(full); touch(r); log['opened'].append(r)
    lines = open(full, errors='replace').read().split('\n')
    s = max(int(offset), 1) - 1
    chunk = lines[s:s + int(limit)]
    if not chunk: return f'(no lines: offset {s + 1} is past the end; the file has {len(lines)} lines)'
    return '\n'.join(f'{i + s + 1}|{l}' for i, l in enumerate(chunk)) + f'\n({len(lines)} lines total)'

def t_search(pattern, path='.'):
    full = inside(path); touch(rel(full))
    p = subprocess.run(['rg', '-n', '--no-heading', '-g', '!node_modules', '-g', '!package-lock.json', '--max-columns', '300', pattern, full], capture_output=True, text=True)
    out = p.stdout.replace(run_dir + '/', '')
    files = sorted({l.split(':', 1)[0] for l in out.splitlines() if ':' in l})
    log['searched'].append({'pattern': pattern, 'hit_files': files})
    return out or '(no matches)'

def t_write(path, content):
    full = inside(path); touch(rel(full)); os.makedirs(os.path.dirname(full), exist_ok=True)
    open(full, 'w').write(content); return f'wrote {rel(full)} ({len(content)} bytes)'

def t_replace(path, old, new):
    full = inside(path); touch(rel(full)); s = open(full).read()
    n = s.count(old)
    if n != 1: return f'error: old text found {n} times (must be exactly 1)'
    open(full, 'w').write(s.replace(old, new)); return 'ok'

MD = re.compile(r'[\w./-]+\.md\b')
def t_shell(command):
    log['shell'].append(command)
    for m in MD.findall(command): log['opened'].append('shell:' + m.lstrip('./'))
    for d in list(nested):
        if re.search(r'(^|[\s/])' + re.escape(d) + r'(/|\s|$)', command): touch(d)
    env = {k: v for k, v in os.environ.items() if re.fullmatch(r'PATH|HOME|USER|SHELL|LANG|LC_\w+|TERM|TMPDIR|NODE_\w+|NVM_\w+', k)}
    env['CI'] = '1'
    try:
        p = subprocess.run(['bash', '-lc', command], cwd=run_dir, capture_output=True, text=True, timeout=600, env=env)
        out = (p.stdout + p.stderr)
        return f'exit {p.returncode}\n' + (out[-CAP:] if len(out) > CAP else out)
    except subprocess.TimeoutExpired:
        return 'error: timed out after 600 s'

TOOLS = {
    'list_dir': (t_list, {'path': 'string'}),
    'read_file': (t_read, {'path': 'string', 'offset': 'integer', 'limit': 'integer'}),
    'search': (t_search, {'pattern': 'string', 'path': 'string'}),
    'write_file': (t_write, {'path': 'string', 'content': 'string'}),
    'replace_in_file': (t_replace, {'path': 'string', 'old': 'string', 'new': 'string'}),
    'shell': (t_shell, {'command': 'string'}),
    'finish': (None, {'summary': 'string'}),
}
REQUIRED = {'list_dir': [], 'read_file': ['path'], 'search': ['pattern'], 'write_file': ['path', 'content'],
            'replace_in_file': ['path', 'old', 'new'], 'shell': ['command'], 'finish': ['summary']}
DESC = {'list_dir': 'List a directory (relative to the repo root).', 'read_file': 'Read a file with line numbers.',
        'search': 'ripgrep regex search.', 'write_file': 'Create or overwrite a file.',
        'replace_in_file': 'Replace one exact, unique snippet in a file.',
        'shell': 'Run a bash command in the repo root (600 s timeout). node_modules is installed.',
        'finish': 'Call when the task is done.'}
tool_specs = [{'type': 'function', 'function': {'name': n, 'description': DESC[n], 'parameters': {
    'type': 'object', 'properties': {k: {'type': t} for k, t in spec[1].items()}, 'required': REQUIRED[n]}}} for n, spec in TOOLS.items()]

system = ('You are an autonomous coding agent working in a git repository (your working directory). '
          'Use the tools to inspect and change files and to run commands. Do not ask questions; '
          'complete the task, verify it, then call finish. Do not commit or push.')
if root_file:
    system += f'\n\n# Project instructions ({root_file})\n\n' + open(os.path.join(run_dir, root_file)).read()
messages = [{'role': 'system', 'content': system}, {'role': 'user', 'content': task}]

def call(msgs):
    body = json.dumps({'model': MODEL, 'messages': msgs, 'tools': tool_specs, 'tool_choice': 'auto'}).encode()
    for attempt in range(5):
        try:
            req = urllib.request.Request('https://api.x.ai/v1/chat/completions', data=body,
                                         headers={'Authorization': f'Bearer {KEY}', 'Content-Type': 'application/json'})
            return json.load(urllib.request.urlopen(req, timeout=300))
        except Exception as e:
            log['errors'].append(f'api attempt {attempt}: {type(e).__name__}: {str(e)[:200]}'); time.sleep(5 * (attempt + 1))
    raise RuntimeError('api failed')

usage = {'prompt_tokens': 0, 'completion_tokens': 0}
finished = None
t0 = time.time()
try:
    for step in range(MAX_STEPS):
        log['steps'] = step + 1
        r = call(messages)
        for k in usage: usage[k] += (r.get('usage') or {}).get(k, 0)
        msg = r['choices'][0]['message']
        messages.append({k: v for k, v in msg.items() if k in ('role', 'content', 'tool_calls')})
        calls = msg.get('tool_calls') or []
        if not calls:
            messages.append({'role': 'user', 'content': 'Continue with tools, or call finish when done.'}); continue
        for c in calls:
            name = c['function']['name']
            try: args = json.loads(c['function'].get('arguments') or '{}')
            except Exception: args = {}
            if name == 'finish': finished = args.get('summary', ''); out = 'ok'
            elif name in TOOLS:
                try: out = str(TOOLS[name][0](**args))
                except Exception as e: out = f'error: {type(e).__name__}: {e}'
            else: out = f'error: unknown tool {name}'
            if len(out) > CAP: out = out[:CAP] + f'\n... (truncated, {len(out)} chars)'
            messages.append({'role': 'tool', 'tool_call_id': c['id'], 'content': out})
        for f in pending_inject:
            messages.append({'role': 'user', 'content': f'# Instructions for this directory ({f})\n\n' + open(os.path.join(run_dir, f)).read()})
        pending_inject.clear()
        if finished is not None: break
except Exception as e:
    log['errors'].append(f'fatal: {type(e).__name__}: {e}')
log.update(usage=usage, finished=finished, seconds=round(time.time() - t0), transcript=messages[1:])
json.dump(log, open(log_path, 'w'), indent=1)
print(json.dumps({k: log[k] for k in ('steps', 'seconds', 'usage', 'errors')})[:500])
