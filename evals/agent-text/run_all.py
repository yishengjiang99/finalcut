#!/usr/bin/env python3
"""Run every (task, condition, replicate) in a fresh `git init` of the condition snapshot.
usage: run_all.py SNAPS_DIR RUNS_DIR [parallel]"""
import json, os, random, subprocess, sys
from concurrent.futures import ThreadPoolExecutor
HERE = os.path.dirname(os.path.abspath(__file__))
snaps, runs = map(os.path.abspath, sys.argv[1:3]); par = int(sys.argv[3]) if len(sys.argv) > 3 else 6
NODE_MODULES = os.path.join(HERE, '..', '..', 'node_modules')
TASKS = {'t1': 'prompts/t1-chat-trim.txt', 't2': 'prompts/t2-blog-post.txt'}
jobs = [(t, c, r) for t in TASKS for c in 'ABC' for r in (1, 2, 3)]
rng = random.Random(20261203); ids = rng.sample(range(100, 1000), len(jobs))
key = {f'r{i}': {'task': t, 'cond': c, 'rep': r} for i, (t, c, r) in zip(ids, jobs)}
os.makedirs(runs, exist_ok=True)
if not os.path.exists(os.path.join(runs, 'key.json')): json.dump(key, open(os.path.join(runs, 'key.json'), 'w'), indent=1)
key = json.load(open(os.path.join(runs, 'key.json')))
def run(rid):
    k = key[rid]; d = os.path.join(runs, rid, 'repo'); logp = os.path.join(runs, rid, 'log.json')
    if os.path.exists(logp): return rid, 'skip'
    sh = lambda *a, **kw: subprocess.run(a, check=True, capture_output=True, **kw)
    sh('rm', '-rf', d); os.makedirs(d)
    sh('bash', '-c', f'cp -a {snaps}/{k["cond"]}/. {d}/ && ln -s {os.path.realpath(NODE_MODULES)} {d}/node_modules')
    sh('bash', '-c', 'git init -q && git add -A && git -c user.email=e@x -c user.name=eval commit -qm base', cwd=d)
    p = subprocess.run([sys.executable, os.path.join(HERE, 'harness.py'), d, os.path.join(HERE, TASKS[k['task']]), logp], capture_output=True, text=True)
    return rid, (p.stdout + p.stderr)[-300:]
with ThreadPoolExecutor(par) as ex:
    for rid, out in ex.map(run, sorted(key)): print(rid, out, flush=True)
