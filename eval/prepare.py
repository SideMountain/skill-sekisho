"""Unpacks a fixed choice of cases from SkillTrustBench. They contain real attacks: never install or run them.

  python eval/prepare.py DOWNLOADS OUT

DOWNLOADS holds these files from huggingface.co/datasets/cuhk-zhuque/SkillTrustBench (CC BY-NC-SA 4.0):
test_cases.jsonl, evaluation_subset_556_v1_1.jsonl, benchmark_full_v1.0.zip, skilltrustbench_556_v1_1.zip

OUT/dev.jsonl   80 cases, used while writing the prompt and the rules. None of them is among the 556.
OUT/test.jsonl  200 of the 556 cases the public leaderboard uses. Not looked at before the prompt was final.
"""
import hashlib
import json
import os
import sys
import zipfile

SEED = "sekisho-1"
DEV = {"malicious": 30, "suspicious": 20, "normal": 30}
TEST = {"malicious": 80, "suspicious": 40, "normal": 80}


def rows(path):
    with open(path) as f:
        return [json.loads(line) for line in f if line.strip()]


def choose(cases, plan):
    cases = sorted(cases, key=lambda c: hashlib.md5((c["id"] + SEED).encode()).hexdigest())
    left, chosen = dict(plan), []
    for c in cases:
        if left.get(c["judgment"], 0) > 0:
            left[c["judgment"]] -= 1
            chosen.append(c)
    assert not any(left.values()), left
    return chosen


def unpack(archive, prefix, cases, out, name):
    with zipfile.ZipFile(archive) as z, open(f"{out}/{name}.jsonl", "w") as index:
        names = [n for n in z.namelist() if not n.endswith("/")]
        for c in cases:
            start = f"{prefix}{c['id']}/"
            folder = os.path.abspath(f"{out}/{name}/{c['id']}")
            for n in names:
                if n.startswith(start):
                    target = os.path.abspath(os.path.join(folder, n[len(start):]))
                    assert target.startswith(folder + os.sep), n
                    os.makedirs(os.path.dirname(target), exist_ok=True)
                    with open(target, "wb") as f:
                        f.write(z.read(n))
            index.write(json.dumps({"id": c["id"], "label": c["judgment"], "source": c["source"], "dir": folder}) + "\n")


data, out = sys.argv[1:3]
fixed = rows(f"{data}/evaluation_subset_556_v1_1.jsonl")
taken = {c["id"] for c in fixed}
rest = [c for c in rows(f"{data}/test_cases.jsonl") if c["id"] not in taken]
os.makedirs(out, exist_ok=True)
unpack(f"{data}/benchmark_full_v1.0.zip", "benchmark_full_v1.0/", choose(rest, DEV), out, "dev")
unpack(f"{data}/skilltrustbench_556_v1_1.zip", "skilltrustbench_556_v1_1/cases/", choose(fixed, TEST), out, "test")
