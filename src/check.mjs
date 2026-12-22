// One check of one folder: fixed rules first, then the reviewer. The worse result wins.
import { inspect } from './rules.mjs';
import { review } from './review.mjs';

/** What the fixed rules stop. In an update, files that are the same as in the approved version are not raised again. */
export function newHolds(tree, since) {
  const { holds, asks, hosts } = inspect(tree);
  const same = new Set(since ? tree.files.filter((f) => since.get(f.path) === f.sha256).map((f) => f.path) : []);
  const historyIsNew = tree.history.some((h) => !since?.has(`${h}/`));
  return { holds: holds.filter((h) => !same.has(h.file) || (h.rule === 'points-into-git' && historyIsNew)), asks, hosts, same };
}

/**
 * outcome  'pass', 'hold' or 'block'
 * findings what stopped it
 * notes    smaller things that did not
 *
 * since    path -> hash of every file in the version that was approved before, if there is one
 *
 * Throws ReviewerUnavailable when no reviewer could answer. That is never a pass.
 */
export async function check(name, tree, { reviewers = [], rulesOnly = false, since = null } = {}) {
  const { holds, asks, hosts, same } = newHolds(tree, since);
  const rules = holds.map((h) => ({ from: 'rule', ...h }));
  const base = { digest: tree.digest, files: tree.files.length, hosts, unread: tree.files.filter((f) => f.kind === 'asset').map((f) => f.path) };

  if (rulesOnly) {
    // Without a reviewer nobody answers the questions, so an open question stops the skill too.
    const open = asks.flatMap((a) => a.where.map((w) => ({ from: 'rule', rule: a.id, ...w, why: a.why })));
    const findings = [...rules, ...open];
    return { ...base, outcome: findings.length ? 'hold' : 'pass', findings, notes: [], by: 'rules only' };
  }

  const r = await review(name, tree, asks, reviewers, same);
  const said = [
    ...r.concerns.map((c) => ({ from: 'reviewer', rule: c.level, file: c.file, line: c.line, quote: c.quote, why: c.effect, ...(c.real ? {} : { quoteNotFound: true }) })),
    ...r.reasons.map((x) => ({ from: 'reviewer', rule: x.level, file: '', line: 0, quote: '', why: `${x.id}: ${x.why}` })),
  ];
  return {
    ...base,
    outcome: r.outcome === 'pass' && rules.length ? 'hold' : r.outcome,
    findings: [...rules, ...said.filter((f) => f.rule !== 'flaw')],
    notes: said.filter((f) => f.rule === 'flaw'),
    purpose: r.purpose,
    by: r.by,
    cost: r.cost,
  };
}
