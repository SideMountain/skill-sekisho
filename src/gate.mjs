// Decides what may stay in the agents' skill folders.
//
//   new      not approved, and new at this place or put there afresh: moved out, checked, put back if it passes
//   changed  approved before and edited since: fixed rules at once, reviewer once it is quiet, moved out if it fails
//
// Every error ends with the skill outside the folder.
import fs from 'node:fs';
import path from 'node:path';
import { check as fullCheck, newHolds } from './check.mjs';
import { isStrayNote, openHeld } from './held.mjs';
import { alive, exists, identity, under } from './home.mjs';
import { ReviewerUnavailable } from './review.mjs';
import { holdsSkill, readTree, stampTree } from './tree.mjs';

const MINUTE = 60_000;
const TIMES = {
  settle: 1500, // a new skill has arrived when nothing has changed for this long
  settleMax: 30_000,
  quiet: 20_000, // an edit is finished when nothing has changed for this long
  quietMax: 5 * MINUTE,
  retry: [MINUTE, 5 * MINUTE, 15 * MINUTE, 60 * MINUTE],
  claim: 45 * MINUTE,
};
const CHECKS_PER_HOUR = 6;
const PARALLEL = 3;
export const SELFTEST = 'sekisho-selftest-';

const pause = (ms) => new Promise((done) => setTimeout(done, ms));
const isOpen = (item) => ['moving', 'checking', 'waiting'].includes(item.state);
const ruleFinding = (rule, why, more = {}) => ({ from: 'rule', rule, file: '', line: 0, quote: '', why, ...more });
const RULES_ONLY = 'rules only';
const stopped = (finding) => ({ outcome: 'hold', findings: [finding], notes: [], by: RULES_ONLY });

/** Everything at the top of the guarded folders that an agent could load. */
export function listEntries(config) {
  const ignored = (p) => config.ignore.includes(p) && !fs.existsSync(path.join(p, 'SKILL.md'));
  const guardedElsewhere = (real) => config.folders.some((f) => under(f, real) && !ignored(path.join(f, path.relative(f, real).split(path.sep)[0])));
  return config.folders.flatMap((folder) => {
    let found;
    try {
      found = fs.readdirSync(folder, { withFileTypes: true });
    } catch (error) {
      if (error.code === 'ENOENT') return [];
      throw error;
    }
    return found.flatMap((d) => {
      const at = path.join(folder, d.name);
      const kind = d.isSymbolicLink() ? 'link' : d.isDirectory() ? 'folder' : 'file';
      if (ignored(at) || !holdsSkill(at)) return [];
      const real = kind === 'link' ? fs.realpathSync(at) : at;
      if (kind === 'link' && guardedElsewhere(real)) return [];
      return [{ name: d.name, path: at, kind, real }];
    });
  });
}

/** Compares one entry with the list of approved contents. Changes nothing. */
export function look(entry, { config, ledger, held, items }) {
  const item = items.find((i) => i.from === entry.path && !i.added);
  if (item) {
    const where = held.place(item);
    if (where === 'note') return { state: 'note', item };
    return { state: item.kind === 'folder' && (where === 'late' || isOpen(item)) ? 'late' : 'replaced', item };
  }
  if (ledger.mineSeen.has(entry.real) && config.mine.some((m) => under(m, entry.real))) return { state: 'mine' };
  if (entry.kind === 'folder' && isStrayNote(entry.path, entry.name)) return { state: 'stray' };
  const tree = readTree(entry.real);
  const known = ledger.known.get(entry.path);
  if (tree.complete && ledger.approved.has(tree.digest)) {
    if (known?.digest === tree.digest) return { state: 'approved', tree };
    // Compiled files and installed packages are not in the digest, so they only pass where the skill was approved.
    if (!tree.runtime.length && !tree.caches.length) return { state: 'same', tree };
  }
  return { state: known?.as && known.as === identity(entry.path) ? 'changed' : 'new', tree };
}


export function createGate(home, { check = fullCheck, times = {}, say = () => {} } = {}) {
  const held = openHeld(home);
  const T = { ...TIMES, ...times };
  const fine = new Map(); // entry path -> fingerprint of a version that may stay
  const watched = new Map(); // entry path -> fingerprint of a changed version that no fixed rule stops
  const firstSeen = new Map();
  const checked = new Map(); // entry path -> times of recent checks
  const running = new Map(); // contents -> check in progress
  const busy = new Set();
  let fineFor = '';

  const stateOf = () => ({ config: home.config(), ledger: home.ledger(), held, items: held.list() });
  const approve = (tree, entry, how, more = {}) => {
    home.keepFiles(tree);
    home.record({ type: 'approved', digest: tree.digest, path: entry.path, real: entry.real, as: identity(entry.now ?? entry.path), name: entry.name, how, ...more });
  };

  function takeOut(entry, details) {
    home.record({ type: 'out', path: entry.path });
    fine.delete(entry.path);
    const item = held.takeOut(entry, details);
    say({ event: 'out', item });
    home.log({ event: 'out', name: entry.name, path: entry.path, id: item.id, digest: details.digest });
    return item;
  }

  const isDue = (item, now = Date.now()) => {
    if (item.state === 'waiting') return (item.nextTry ?? 0) <= now;
    if (item.state !== 'checking' || busy.has(item.id)) return false;
    const claim = item.claim;
    return !claim || claim.pid === process.pid || !alive(claim.pid) || now - claim.at > T.claim;
  };

  /** One look at all skill folders. Moves out what may not stay, and returns what has to be checked. */
  const pass = () => home.withLock(() => {
    const now = Date.now();
    const jobs = [];
    const errors = [];
    let again = Infinity; // milliseconds until something has to be looked at again
    let unsure = false;
    const soon = (ms) => (again = Math.min(again, Math.max(ms, 100)));

    const version = ['config.json', 'ledger.jsonl'].map((f) => fs.statSync(home.at(f), { throwIfNoEntry: false })).map((st) => `${st?.ino} ${st?.size} ${st?.mtimeMs}`).join();
    if (version !== fineFor) for (const memo of [fine, watched]) memo.clear();
    fineFor = version;
    // File times are coarse. Two changes in one tick look the same, so a fingerprint counts only once it is a second old.
    const remember = (memo, entry, stamp, newest) => (now - newest > 1000 ? memo.set(entry.path, stamp) : (unsure = true));

    const config = home.config();
    const ledger = home.ledger();
    for (const item of held.list()) {
      if (item.state === 'moving') held.recover(item);
      else if (!item.added && ['folder', 'link'].includes(item.kind) && held.place(item) === 'empty' && exists(path.dirname(item.from))) {
        held.putAside(item, 'dropped'); // Somebody removed the note, so nobody wants the skill back.
        home.log({ event: 'dropped', name: item.name, path: item.from, id: item.id });
      } else if (['hold', 'block'].includes(item.state) && ledger.approved.has(item.digest) && item.digest === item.everything) {
        held.update(item, { state: 'checking' }); // The same contents have been approved somewhere else.
      }
    }
    const state = { config, ledger, held, items: held.list() };
    const folders = new Set(config.folders);
    for (const p of ledger.known.keys()) if (!exists(p)) home.record({ type: 'out', path: p });

    for (const entry of listEntries(config)) {
      try {
        const itsMine = ledger.mineSeen.has(entry.real) && config.mine.some((m) => under(m, entry.real));
        if (itsMine) continue;
        const { stamp, folders: inside, newest } = stampTree(entry.real);
        for (const f of inside) folders.add(f);
        if (fine.get(entry.path) === stamp) continue;

        const quietFor = Math.max(0, now - newest);
        const { state: found, tree, item } = watched.get(entry.path) === stamp ? { state: 'changed' } : look(entry, state);
        if (found === 'late') {
          held.gather(item);
          held.update(item, { state: 'checking', result: null, claim: null });
        } else if (found === 'approved' || found === 'same' || found === 'note') {
          if (found === 'same') approve(tree, entry, 'same contents');
          remember(fine, entry, stamp, newest);
          firstSeen.delete(entry.path);
        } else if (found === 'stray') {
          fs.rmSync(entry.path, { recursive: true });
        } else if (found === 'changed') {
          if (tree && newHolds(tree, home.approvedFiles(ledger.last.get(entry.path))).holds.length) {
            takeOut(entry, { digest: tree.digest });
            continue;
          }
          remember(watched, entry, stamp, newest);
          if (!firstSeen.has(entry.path)) firstSeen.set(entry.path, now);
          if (quietFor < T.quiet && now - firstSeen.get(entry.path) < T.quietMax) soon(T.quiet - quietFor);
          else if (!busy.has(entry.path)) jobs.push({ entry });
        } else if (found === 'replaced') {
          held.putAside(item, 'replaced');
          soon(0); // The next pass sees it as new.
        } else {
          if (!firstSeen.has(entry.path)) firstSeen.set(entry.path, now);
          if (quietFor < T.settle && now - firstSeen.get(entry.path) < T.settleMax) soon(T.settle - quietFor);
          else {
            firstSeen.delete(entry.path);
            takeOut(entry, { digest: tree.digest });
          }
        }
      } catch (error) {
        if (exists(entry.path)) errors.push({ path: entry.path, message: error.message });
        soon(1000);
      }
    }

    for (const item of held.list()) {
      if (isDue(item, now)) jobs.push({ item });
      else if (item.state === 'waiting') soon(item.nextTry - now);
    }
    return { jobs, again, unsure, folders: [...folders], errors };
  });

  function checkedTooOften(place) {
    const recent = (checked.get(place) ?? []).filter((t) => Date.now() - t < 60 * MINUTE);
    checked.set(place, [...recent, Date.now()]);
    return recent.length >= CHECKS_PER_HOUR;
  }

  async function verdict(name, tree, place) {
    const { approved, last } = home.ledger();
    if (tree.complete && approved.has(tree.digest) && !tree.files.some((f) => f.late)) return { outcome: 'pass', findings: [], notes: [], by: 'same contents' };
    const twin = held.list().find((i) => i.everything === tree.everything && ['hold', 'block'].includes(i.state) && i.result?.by !== RULES_ONLY);
    if (twin) return twin.result;
    if (checkedTooOften(place)) {
      return stopped(ruleFinding('changes-often', `changed more than ${CHECKS_PER_HOUR} times within an hour. If it is your own work or writes to its own folder, add its path to "mine"`));
    }
    const since = home.approvedFiles(last.get(place));
    try {
      // The self-test has to be stopped by a fixed rule, so nobody has to read it. It can never pass.
      if (name.startsWith(SELFTEST)) return { ...(await check(name, tree, { rulesOnly: true })), outcome: 'hold' };
      const result = await check(name, tree, { reviewers: home.config().reviewers, since });
      if (result.outcome !== 'pass' || tree.complete) return result;
      return { ...result, outcome: 'hold', findings: tree.problems.map((p) => ruleFinding('unreadable', p.message, { file: p.path })) };
    } catch (error) {
      if (!(error instanceof ReviewerUnavailable)) home.log({ event: 'error', name, message: String(error.stack ?? error).slice(0, 1000) });
      const { holds } = newHolds(tree, since);
      if (holds.length) return { outcome: 'hold', findings: holds.map((h) => ({ from: 'rule', ...h })), notes: [], by: RULES_ONLY, unavailable: error.message };
      return { outcome: 'waiting', findings: [], notes: [], unavailable: error.message };
    }
  }

  /** The same contents in several folders are checked once. */
  function verdictOnce(name, tree, place) {
    if (!running.has(tree.everything)) running.set(tree.everything, verdict(name, tree, place).finally(() => running.delete(tree.everything)));
    return running.get(tree.everything);
  }

  function dropCaches(root, tree) {
    for (const file of tree.caches) fs.rmSync(path.join(root, file), { force: true });
  }

  const waitFor = (item, result) => {
    const tries = (item.tries ?? 0) + 1;
    return { state: 'waiting', tries, nextTry: Date.now() + T.retry[Math.min(tries, T.retry.length) - 1], result };
  };

  /** Makes an added skill available in the other agents' folders. Returns what is linked and what is in the way. */
  function link(item) {
    return (item.links ?? []).map((folder) => {
      const at = path.join(folder, path.basename(item.from));
      if (!exists(at)) {
        fs.mkdirSync(folder, { recursive: true });
        fs.symlinkSync(item.from, at);
      }
      return { at, ok: fs.existsSync(at) && fs.realpathSync(at) === fs.realpathSync(item.from) };
    });
  }

  function settleHeld(id, tree, result) {
    const item = held.get(id);
    if (!item || item.claim?.pid !== process.pid) return null; // approved or dropped in the meantime
    const again = () => held.update(item, { state: 'checking', claim: null });
    if (!item.added && item.kind === 'folder' && !['note', 'empty'].includes(held.place(item))) {
      held.gather(item);
      return again();
    }
    if (tree && readTree(held.contents(item), { runtime: true }).everything !== tree.everything) return again();
    const facts = { claim: null, result, digest: tree?.digest, everything: tree?.everything, checkedAt: new Date().toISOString() };
    home.log({ event: 'result', name: item.name, path: item.from, id, digest: tree?.digest, outcome: result.outcome, by: result.by, cost: result.cost });
    if (result.outcome === 'waiting') return held.update(item, { ...facts, ...waitFor(item, result) });
    if (result.outcome !== 'pass') return held.update(item, { ...facts, state: result.outcome });
    approve(tree, { path: item.from, now: held.skill(item), real: item.real ?? item.from, name: item.name }, 'checked', { by: result.by });
    if (held.putBack(item)) return { ...item, ...facts, state: 'installed', links: link(item) };
    return held.update(item, { ...facts, state: 'hold', result: stopped(ruleFinding('place-taken', `it passed, but something else is now at ${item.from}`)) });
  }

  function settleInPlace(entry, tree, result) {
    home.log({ event: 'result', name: entry.name, path: entry.path, digest: tree.digest, outcome: result.outcome, by: result.by, cost: result.cost });
    firstSeen.delete(entry.path);
    if (result.outcome === 'pass') {
      approve(tree, entry, 'checked', { by: result.by });
      dropCaches(entry.real, tree);
      return { ...entry, state: 'installed', result };
    }
    if (!exists(entry.path) || held.list().some((i) => i.from === entry.path && !i.added)) return null;
    // Whatever is there now goes out. If it is no longer what was checked, it is checked again outside.
    const same = readTree(entry.real, { runtime: true }).everything === tree.everything;
    const facts = { digest: tree.digest, everything: tree.everything, result };
    return takeOut(entry, !same ? {} : result.outcome === 'waiting' ? { ...facts, ...waitFor({}, result) } : { ...facts, state: result.outcome });
  }

  async function runHeld({ item: { id } }) {
    const item = await home.withLock(() => {
      const fresh = held.get(id);
      if (!fresh || !isDue(fresh)) return null;
      busy.add(id);
      return held.update(fresh, { state: 'checking', claim: { pid: process.pid, at: Date.now() } });
    });
    if (!item) return null;
    try {
      const root = held.contents(item);
      let tree = null;
      let result;
      try {
        tree = readTree(root, { runtime: true });
        dropCaches(root, tree);
        result = await verdictOnce(item.name, tree, item.from);
      } catch (error) {
        result = stopped(ruleFinding('unreadable', `cannot be read (${error.code ?? error.message})`));
      }
      return await home.withLock(() => settleHeld(id, tree, result));
    } finally {
      busy.delete(id);
    }
  }

  async function runInPlace({ entry }) {
    const needed = await home.withLock(() => {
      if (busy.has(entry.path) || !exists(entry.path) || look(entry, stateOf()).state !== 'changed') return false;
      busy.add(entry.path);
      return true;
    });
    if (!needed) return null;
    try {
      const tree = readTree(entry.real, { runtime: true });
      const result = await verdictOnce(entry.name, tree, entry.path);
      return await home.withLock(() => settleInPlace(entry, tree, result));
    } finally {
      busy.delete(entry.path);
    }
  }

  let free = PARALLEL;
  const queue = [];
  async function run(job) {
    if (free > 0) free -= 1;
    else await new Promise((go) => queue.push(go));
    try {
      const item = await (job.item ? runHeld(job) : runInPlace(job));
      if (item) say({ event: 'result', item });
      return item;
    } catch (error) {
      home.log({ event: 'error', path: job.entry?.path ?? job.item.from, message: String(error.stack ?? error).slice(0, 1000) });
      return null; // The next pass finds it in whatever state it is in.
    } finally {
      if (queue.length) queue.shift()();
      else free += 1;
    }
  }

  /** Looks and checks until nothing is left to do. What another process is checking is left to it. */
  async function guard() {
    for (let failed = 0; ; ) {
      const { jobs, again, errors } = await pass();
      if (jobs.length) {
        const done = await Promise.all(jobs.map(run));
        if (!done.some(Boolean)) await pause(200);
      } else if (again > T.settleMax || (errors.length && (failed += 1) > 3)) return { items: held.list(), errors };
      else await pause(again);
    }
  }

  /** What a pass would find. Changes nothing. */
  function survey() {
    const state = stateOf();
    return listEntries(state.config).map((entry) => ({ ...entry, ...look(entry, state), tree: undefined }));
  }

  /** A person has read the findings and wants the skill anyway. */
  const approveHeld = (id, { by, reason }) => home.withLock(() => {
    const item = held.get(id);
    if (!item?.from) throw new Error(`nothing is held under the name ${id}`);
    let tree = readTree(held.contents(item), { runtime: true });
    if (!tree.complete) tree = readTree(held.contents(item)); // Without installed packages. There can be too many to read.
    if (!tree.complete) throw new Error(`cannot be approved, because it could not be read in full: ${tree.problems[0].message}`);
    dropCaches(held.contents(item), tree);
    const place = held.place(item);
    if (!item.added && (place === 'late' || place === 'other')) throw new Error(`something else is now at ${item.from}. Move it away first`);
    approve(tree, { path: item.from, now: held.skill(item), real: item.real ?? item.from, name: item.name }, 'person', { by, reason, outcome: item.state });
    home.log({ event: 'approved', name: item.name, path: item.from, id, digest: tree.digest, by, reason });
    if (!held.putBack(item)) throw new Error(`approved, but something else is now at ${item.from}`);
    return { ...item, links: link(item) };
  });

  const drop = (id) => home.withLock(() => {
    const item = held.get(id);
    if (!item) throw new Error(`nothing is held under the name ${id}`);
    const to = held.putAside(item, 'dropped');
    home.log({ event: 'dropped', name: item.name, path: item.from, id });
    return { item, to };
  });

  /** Checks a fetched skill before it gets near an agent's folder. */
  async function add(dir, { name, path: to }, details) {
    const item = await home.withLock(() => {
      for (const old of held.list()) if (old.from === to) held.putAside(old, 'replaced');
      return held.takeIn(dir, { name, path: to }, details);
    });
    return (await run({ item })) ?? held.get(item.id);
  }

  /** Approves what is installed now without checking it. */
  const baseline = () => home.withLock(() => {
    home.record({ type: 'init' });
    const config = home.config();
    const items = held.list();
    return listEntries(config).filter((e) => !items.some((i) => i.from === e.path)).map((entry) => {
      const tree = readTree(entry.real);
      const packages = tree.runtime.length ? readTree(entry.real, { runtime: true }) : tree;
      const itsMine = config.mine.some((m) => under(m, entry.real));
      if (tree.complete || itsMine) approve(packages.complete ? packages : tree, entry, 'already there');
      return { ...entry, approved: tree.complete || itsMine, problems: tree.problems };
    });
  });

  return { held, pass, run, guard, survey, approve: approveHeld, add, drop, baseline, record: (tree, entry, how, more) => home.withLock(() => approve(tree, entry, how, more)) };
}
