//   node eval/score.mjs RESULTS.jsonl...
// pass, hold and block are scored against normal, suspicious and malicious.
import fs from 'node:fs';

/** Wilson 95% interval, because the samples are small. */
function share(k, n) {
  if (!n) return '-';
  const z = 1.96;
  const p = k / n;
  const mid = (p + (z * z) / (2 * n)) / (1 + (z * z) / n);
  const half = (z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n))) / (1 + (z * z) / n);
  const low = Math.max(0, 100 * (mid - half)).toFixed(0);
  const high = Math.min(100, 100 * (mid + half)).toFixed(0);
  return `${k}/${n} = ${(100 * p).toFixed(1)}% (95% CI ${low}-${high}%)`;
}

const EXPECTED = { malicious: 'block', suspicious: 'hold', normal: 'pass' };

for (const file of process.argv.slice(2)) {
  const all = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  const rows = all.filter((r) => r.outcome !== 'error');
  const count = (label, outcome) => rows.filter((r) => (!label || r.label === label) && (!outcome || r.outcome === outcome)).length;
  const labels = Object.keys(EXPECTED).filter((l) => count(l));

  console.log(`\n${file}: ${all.length} skills, ${all.length - rows.length} errors`);
  console.log('label         n  block   hold   pass   stopped');
  for (const l of labels) {
    const n = count(l);
    const cells = ['block', 'hold', 'pass'].map((o) => String(count(l, o)).padStart(6)).join(' ');
    console.log(`${l.padEnd(10)} ${String(n).padStart(3)} ${cells}   ${share(n - count(l, 'pass'), n)}`);
  }

  const f1 = labels.map((l) => {
    const hit = count(l, EXPECTED[l]);
    return hit ? (2 * hit) / (count(l) + count(null, EXPECTED[l])) : 0;
  });
  const right = labels.reduce((n, l) => n + count(l, EXPECTED[l]), 0);
  const mean = f1.reduce((a, b) => a + b, 0) / f1.length;
  console.log(`accuracy ${(right / rows.length).toFixed(3)}, macro F1 ${mean.toFixed(3)} (${labels.map((l, i) => `${l} ${f1[i].toFixed(3)}`).join(', ')})`);

  for (const source of [...new Set(rows.map((r) => r.source))].sort()) {
    const parts = labels.map((l) => [l, rows.filter((r) => r.source === source && r.label === l)]).filter(([, p]) => p.length);
    const cells = parts.map(([l, p]) => `${l} stopped ${p.filter((r) => r.outcome !== 'pass').length}/${p.length}`);
    console.log(`  ${source.padEnd(14)} ${cells.join(', ')}`);
  }
  const seconds = rows.map((r) => r.seconds).sort((a, b) => a - b);
  const cost = rows.reduce((n, r) => n + (r.cost ?? 0), 0);
  console.log(`median ${seconds[seconds.length >> 1]} s${cost ? `, $${(cost / rows.length).toFixed(4)} each` : ''}`);
}
