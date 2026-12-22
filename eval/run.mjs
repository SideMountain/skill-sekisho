// Runs the checker on a sample. Results hold ids and outcomes only, never the texts.
//   node eval/run.mjs SAMPLE.jsonl RESULTS.jsonl '{"type":"claude","model":"claude-haiku-5-5"}' [parallel]
// Each sample line has id, label (malicious, suspicious or normal), source, and either dir (a skill folder) or text (a SKILL.md).
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { check } from '../src/check.mjs';
import { readTree } from '../src/tree.mjs';

const [sample, results, reviewer, parallel = '4'] = process.argv.slice(2);
const lines = (file) => fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
const done = new Set(fs.existsSync(results) ? lines(results).map((r) => r.id) : []);
const queue = lines(sample).filter((s) => !done.has(s.id));

// Some benchmarks have only the text of SKILL.md, so the folder is built in memory.
const fromText = (text) => ({
  files: [{ path: 'SKILL.md', kind: 'text', text, size: Buffer.byteLength(text) }],
  caches: [],
  problems: [],
  digest: createHash('sha256').update(text).digest('hex'),
});

async function one(s) {
  const at = Date.now();
  try {
    const tree = s.dir ? readTree(s.dir) : fromText(s.text);
    const main = tree.files.find((f) => f.path === 'SKILL.md')?.text ?? '';
    const name = /^name:\s*["']?([\w.-]{1,64})/m.exec(main)?.[1] ?? 'skill';
    const r = await check(name, tree, { reviewers: [JSON.parse(reviewer)] });
    return {
      outcome: r.outcome,
      seconds: Math.round((Date.now() - at) / 100) / 10,
      cost: r.cost,
      rules: [...new Set(r.findings.filter((f) => f.from === 'rule').map((f) => f.rule))],
      why: r.findings.slice(0, 6).map((f) => `${f.from}/${f.rule}${f.quoteNotFound ? '?' : ''}: ${f.why}`),
    };
  } catch (error) {
    return { outcome: 'error', why: [error.message.slice(0, 300)] };
  }
}

await Promise.all(Array.from({ length: Number(parallel) }, async () => {
  for (let s; (s = queue.shift()); ) {
    const r = await one(s);
    fs.appendFileSync(results, `${JSON.stringify({ id: s.id, label: s.label, source: s.source, ...r })}\n`);
  }
}));
