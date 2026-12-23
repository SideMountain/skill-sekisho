// Decides what may stay in the agents' skill folders.
//
//   new      not approved, and new at this place or put there afresh: moved out, checked, put back if it passes
//   changed  approved before and edited since: fixed rules at once, reviewer once it is quiet, moved out if it fails
//
// Every error ends with the skill outside the folder.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { check as fullCheck, newHolds } from './check.mjs';
import { clearNote, isStrayNote, openHeld } from './held.mjs';
import { alive, exists, identity, under } from './home.mjs';
import { ReviewerUnavailable } from './review.mjs';
import { holdsSkill, isSkillItself, readTree, stampTree } from './tree.mjs';

const MINUTE = 60_000;
const TIMES = {
  settle: 1500, // a new skill has arrived when nothing has changed for this long
  settleMax: 30_000,
  quiet: 20_000, // an edit is finished when nothing has changed for this long
  quietMax: 5 * MINUTE,
  retry: [MINUTE, 5 * MINUTE, 15 * MINUTE, 60 * MINUTE], // when no reviewer could answer
  pause: MINUTE, // when a check broke off with an error
  error: 5000, // when something could not be looked at or moved. From the third time on, a minute
  claim: 45 * MINUTE,
};
const CHECKS_PER_HOUR = 6;
const PARALLEL = 3;
export const SELFTEST = 'sekisho-selftest-';

const pause = (ms) => new Promise((done) => setTimeout(done, ms));
const isOpen = (item) => ['moving', 'checking', 'waiting'].includes(item.state);
const ruleFinding = (rule, why, more = {}) => ({ from: 'rule', rule, file: '', line: 0, quote: '', why, ...more });
const RULES_ONLY = 'rules only';
const ALREADY_THERE = 'already there';
const stopped = (finding) => ({ outcome: 'hold', findings: [finding], notes: [], by: RULES_ONLY });
const passed = { outcome: 'pass', findings: [], notes: [], by: 'same contents' };

/** True for a place that is left alone. A skill right at that place counts all the same. */
export const isIgnored = (config, p) => config.ignore.includes(p) && !isSkillItself(p);

/** Everything at the top of the guarded folders that an agent could load. What cannot be looked at is listed with the error. */
export function listEntries(config) {
  const entries = [];
  const attempt = (at, fn) => {
    try {
      fn();
    } catch (error) {
      if (exists(at)) entries.push({ name: path.basename(at), path: at, kind: 'folder', real: at, error });
    }
  };
  const guardedElsewhere = (real) => config.folders.some((f) => under(f, real) && !isIgnored(config, path.join(f, path.relative(f, real).split(path.sep)[0])));
  for (const folder of config.folders) {
    attempt(folder, () => {
      for (const d of fs.readdirSync(folder, { withFileTypes: true })) {
        const at = path.join(folder, d.name);
        attempt(at, () => {
          if (isIgnored(config, at) || !holdsSkill(at)) return;
          const kind = d.isSymbolicLink() ? 'link' : d.isDirectory() ? 'folder' : 'file';
          const real = kind === 'link' ? fs.realpathSync(at) : at;
          if (kind !== 'link' || !guardedElsewhere(real)) entries.push({ name: d.name, path: at, kind, real });
        });
      }
    });
  }
  return entries;
}

/** What the decisions are based on, read once. */
export function stateOf(home, held = openHeld(home)) {
  const approvals = home.approvals();
  const seen = new Set([...approvals.places.values()].map((p) => p.real));
  return { config: home.config(), approvals, seen, held, items: held.list() };
}

/** Skills the user writes are checked once and then left alone. */
const isMine = (entry, { config, seen }) => seen.has(entry.real) && config.mine.some((m) => under(m, entry.real));

/**
 * Compares one entry with what has been approved. Changes nothing.
 *   approved        at this place, as it is
 *   same            the contents are approved, but this folder is new here
 *   mine            see isMine
 *   note, stray     our note, with and without a held skill
 *   late, replaced  something has arrived at the place of a held skill
 *   changed, new    has to be checked
 */
export function look(entry, state) {
  if (entry.error) throw entry.error;
  const { approvals, held, items } = state;
  const item = items.find((i) => i.from === entry.path && !i.added);
  if (item) {
    const where = held.place(item);
    if (where === 'note') return { state: 'note', item };
    return { state: item.kind === 'folder' && (where === 'late' || isOpen(item)) ? 'late' : 'replaced', item };
  }
  if (isMine(entry, state)) return { state: 'mine' };
  if (entry.kind === 'folder' && isStrayNote(entry.path, entry.name)) return { state: 'stray' };

  const known = approvals.places.get(entry.path);
  const sameFolder = Boolean(known) && known.as === identity(entry.path, entry.real);
  // Packages that a skill brought along belong to it. Others come from running it, and only their folders are noticed.
  const tree = readTree(entry.real, { runtime: Boolean(known?.packages) });
  if (tree.complete && !tree.planted.length) {
    const unchanged = known?.digest === tree.digest && (known.packages ? known.packages === tree.everything : sameFolder || !tree.runtime.length);
    if (unchanged) return { state: sameFolder ? 'approved' : 'same', tree, here: known.here };
    if (approvals.contents.has(tree.digest) && !tree.runtime.length && !tree.caches.length) return { state: 'same', tree };
  }
  return { state: sameFolder ? 'changed' : 'new', tree };
}

export function createGate(home, { check = fullCheck, times = {}, say = () => {} } = {}) {
  const held = openHeld(home);
  const T = { ...TIMES, ...times };
  const fine = new Map(); // entry path -> fingerprint of a version that may stay
  const watched = new Map(); // entry path -> fingerprint of a changed version that no fixed rule stops
  const firstSeen = new Map();
  const checked = new Map(); // entry path -> times of recent checks
  const running = new Map(); // contents and what they are compared with -> check in progress
  const broken = new Map(); // held id or entry path -> check that broke off with an error, not started again until later
  const busy = new Set();
  let failures = new Map(); // path -> passes in a row in which it could not be looked at or moved
  let fineFor = '';

  /** Adds an approval to the list without saving it. With `here`, it counts at this place alone. */
  function enter(approvals, tree, entry, how, { here, ...more } = {}) {
    home.keepFiles(entry.path, tree);
    approvals.places.set(entry.path, {
      digest: tree.digest,
      as: entry.as ?? identity(entry.now ?? entry.path, entry.real),
      real: entry.real,
      // Nobody knows whether packages that were there before sekisho came with the skill or from running it.
      packages: how !== ALREADY_THERE && tree.files.some((f) => f.late) ? tree.everything : undefined,
      here: here || undefined,
      at: new Date().toISOString(),
      how,
      ...more,
    });
    if (!here) approvals.contents.set(tree.digest, how);
  }
  function approve(tree, entry, how, more, approvals = home.approvals()) {
    enter(approvals, tree, entry, how, more);
    home.saveApprovals(approvals);
  }

  function takeOut(entry, details) {
    const item = held.takeOut(entry, details);
    fine.delete(entry.path);
    say({ event: 'out', item });
    home.log({ event: 'out', name: entry.name, path: entry.path, id: item.id, digest: details.digest });
    return item;
  }

  function dropCaches(root, files) {
    for (const file of files) fs.rmSync(path.join(root, file), { force: true });
  }

  /** Makes an added skill available in the other agents' folders. Returns what is linked and what is in the way. */
  function link(item) {
    return (item.links ?? []).map((folder) => {
      const at = path.join(folder, path.basename(item.from));
      try {
        if (!exists(at)) {
          fs.mkdirSync(folder, { recursive: true });
          fs.symlinkSync(item.from, at);
        }
        return { at, ok: fs.realpathSync(at) === fs.realpathSync(item.from) };
      } catch {
        return { at, ok: false };
      }
    });
  }

  const isDue = (item, now = Date.now()) => {
    if (busy.has(item.id) || broken.has(item.id)) return false;
    if (item.state === 'waiting') return (item.nextTry ?? 0) <= now;
    if (item.state !== 'checking') return false;
    const claim = item.claim;
    return !claim || claim.pid === process.pid || !alive(claim.pid) || now - claim.at > T.claim;
  };

  /** Finishes moves that were cut short, and gives up skills that nobody wants back. */
  function tidy(item, { approvals }) {
    if (['moving', 'returning'].includes(item.state)) {
      if (!held.recover(item) && item.state === 'returning' && exists(item.from)) link(item);
    } else if (!item.added && ['folder', 'link'].includes(item.kind) && held.place(item) === 'empty' && exists(path.dirname(item.from))) {
      held.putAside(item, 'dropped'); // Somebody removed the note.
      home.log({ event: 'dropped', name: item.name, path: item.from, id: item.id });
    } else if (['hold', 'block'].includes(item.state) && approvals.contents.has(item.digest) && item.digest === item.everything) {
      held.update(item, { state: 'checking' }); // The same contents have been approved somewhere else.
    }
  }

  /** One look at all skill folders. Moves out what may not stay, and returns what has to be checked. */
  const pass = () => home.withLock(() => {
    const now = Date.now();
    const jobs = [];
    const errors = [];
    let again = Infinity; // milliseconds until something has to be looked at again
    let unsure = false;
    const soon = (ms) => (again = Math.min(again, Math.max(ms, 100)));

    const version = ['config.json', 'approved.json'].map((f) => fs.statSync(home.at(f), { throwIfNoEntry: false })).map((st) => `${st?.ino} ${st?.size} ${st?.mtimeMs}`).join();
    if (version !== fineFor) for (const memo of [fine, watched]) memo.clear();
    fineFor = version;
    // File times are coarse. Two changes in one tick look the same, so a fingerprint counts only once it is a second old.
    const remember = (memo, entry, stamp, newest) => (now - newest > 1000 ? memo.set(entry.path, stamp) : (unsure = true));

    const state = stateOf(home, held);
    const before = failures;
    failures = new Map();
    const failed = (what, error) => {
      errors.push({ path: what, message: error.message });
      failures.set(what, (before.get(what) ?? 0) + 1);
      soon(failures.get(what) < 3 ? T.error : MINUTE);
    };
    for (const [key, { until, ...error }] of broken) {
      if (until <= now) broken.delete(key);
      else {
        errors.push(error);
        soon(until - now);
      }
    }
    for (const item of state.items) {
      try {
        tidy(item, state);
      } catch (error) {
        failed(item.from ?? item.id, error);
      }
    }
    state.items = held.list();
    const folders = new Set(state.config.folders);

    for (const entry of listEntries(state.config)) {
      try {
        if (entry.error) throw entry.error;
        if (isMine(entry, state)) continue;
        const known = state.approvals.places.get(entry.path);
        const { stamp, folders: inside, newest } = stampTree(entry.real, { runtime: Boolean(known?.packages) });
        for (const f of inside) folders.add(f);
        if (fine.get(entry.path) === stamp) continue;

        const quietFor = Math.max(0, now - newest);
        const { state: found, tree, item, here } = watched.get(entry.path) === stamp ? { state: 'changed' } : look(entry, state);
        if (tree?.planted.length) {
          dropCaches(entry.real, tree.planted); // Python makes its own again.
          soon(0);
        } else if (found === 'late') {
          held.gather(item);
          held.update(item, { state: 'checking', result: null, claim: null });
        } else if (found === 'approved' || found === 'same' || found === 'note') {
          if (found === 'same') approve(tree, entry, 'same contents', { here }, state.approvals);
          remember(fine, entry, stamp, newest);
          firstSeen.delete(entry.path);
        } else if (found === 'stray') {
          clearNote(entry.path);
        } else if (found === 'changed') {
          if (tree && newHolds(tree, home.approvedFiles(entry.path, known?.digest)).holds.length) {
            takeOut(entry, { digest: tree.digest });
            continue;
          }
          remember(watched, entry, stamp, newest);
          if (!firstSeen.has(entry.path)) firstSeen.set(entry.path, now);
          if (quietFor < T.quiet && now - firstSeen.get(entry.path) < T.quietMax) soon(T.quiet - quietFor);
          else if (!busy.has(entry.path) && !broken.has(entry.path)) jobs.push({ entry });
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
        if (exists(entry.path)) failed(entry.path, error);
        else soon(0);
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

  async function verdict(name, tree, place, { known, since }) {
    if (tree.complete) {
      const brought = tree.files.some((f) => f.late);
      if (known?.digest === tree.digest && (known.packages ? known.packages === tree.everything : !brought)) return { ...passed, compared: known.here };
      if (home.approvals().contents.has(tree.digest) && !brought) return passed;
    }
    const twin = held.list().find((i) => i.everything === tree.everything && ['hold', 'block'].includes(i.state) && i.result?.by !== RULES_ONLY);
    if (twin) return twin.result;
    if (checkedTooOften(place)) {
      return stopped(ruleFinding('changes-often', `changed more than ${CHECKS_PER_HOUR} times within an hour. If it is your own work or writes to its own folder, add its path to "mine"`));
    }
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

  /** The same contents in several folders are checked once, unless they are compared with different versions. */
  function verdictOnce(name, tree, place) {
    const known = home.approvals().places.get(place);
    const since = known ? home.approvedFiles(place, known.digest) : null;
    const key = createHash('sha256').update(JSON.stringify([tree.everything, known?.digest, since && [...since]])).digest('hex');
    if (!running.has(key)) running.set(key, verdict(name, tree, place, { known, since }).finally(() => running.delete(key)));
    return running.get(key);
  }

  const waitFor = (item, result) => {
    const tries = (item.tries ?? 0) + 1;
    return { state: 'waiting', tries, nextTry: Date.now() + T.retry[Math.min(tries, T.retry.length) - 1], result };
  };

  /** The place a held skill came from, while the skill itself is still in the holding area. */
  const placeOf = (item) => ({ path: item.from, now: held.skill(item), real: item.real ?? item.from });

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
    approve(tree, placeOf(item), 'checked', { by: result.by, here: result.compared });
    if (held.putBack(item)) return { ...item, ...facts, state: 'installed', links: link(item) };
    return held.update(item, { ...facts, state: 'hold', result: stopped(ruleFinding('place-taken', `it passed, but something else is now at ${item.from}`)) });
  }

  function settleInPlace(entry, tree, result) {
    home.log({ event: 'result', name: entry.name, path: entry.path, digest: tree.digest, outcome: result.outcome, by: result.by, cost: result.cost });
    firstSeen.delete(entry.path);
    if (result.outcome === 'pass') {
      approve(tree, entry, 'checked', { by: result.by, here: result.compared });
      dropCaches(entry.real, tree.caches);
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
        dropCaches(root, tree.caches);
      } catch (error) {
        tree = null;
        result = stopped(ruleFinding('unreadable', `cannot be read (${error.code ?? error.message})`));
      }
      result ??= await verdictOnce(item.name, tree, item.from);
      return await home.withLock(() => settleHeld(id, tree, result));
    } finally {
      busy.delete(id);
    }
  }

  async function runInPlace({ entry }) {
    const needed = await home.withLock(() => {
      if (busy.has(entry.path) || !exists(entry.path) || look(entry, stateOf(home, held)).state !== 'changed') return false;
      busy.add(entry.path);
      return true;
    });
    if (!needed) return null;
    try {
      const as = identity(entry.path, entry.real); // Taken before reading, so that another folder put there meanwhile is not the approved one.
      const tree = readTree(entry.real, { runtime: true });
      const result = await verdictOnce(entry.name, tree, entry.path);
      return await home.withLock(() => settleInPlace({ ...entry, as }, tree, result));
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
      const where = job.entry?.path ?? job.item.from;
      home.log({ event: 'error', path: where, message: String(error.stack ?? error).slice(0, 1000) });
      broken.set(job.item?.id ?? where, { until: Date.now() + T.pause, path: where, message: error.message });
      return null; // The next pass finds it in whatever state it is in.
    } finally {
      if (queue.length) queue.shift()();
      else free += 1;
    }
  }

  /** A person does not want to wait until the next try of what no reviewer could answer. */
  const retryNow = () => home.withLock(() => {
    for (const item of held.list()) if (item.state === 'waiting') held.update(item, { nextTry: 0 });
  });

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
    const state = stateOf(home, held);
    return listEntries(state.config).map((entry) => {
      const { name, path: at } = entry;
      try {
        return { name, path: at, state: look(entry, state).state };
      } catch (error) {
        return { name, path: at, state: 'error', message: error.message };
      }
    });
  }

  /** A person has read the findings and wants the skill anyway. */
  const approveHeld = (id, { by, reason }) => home.withLock(() => {
    const item = held.get(id);
    if (!item?.from) throw new Error(`nothing is held under the name ${id}`);
    let tree = readTree(held.contents(item), { runtime: true });
    if (!tree.complete) tree = readTree(held.contents(item)); // Without installed packages. There can be too many to read.
    if (!tree.complete) throw new Error(`cannot be approved, because it could not be read in full: ${tree.problems[0].message}`);
    dropCaches(held.contents(item), tree.caches);
    const place = held.place(item);
    if (!item.added && (place === 'late' || place === 'other')) throw new Error(`something else is now at ${item.from}. Move it away first`);
    approve(tree, placeOf(item), 'person', { by, reason, outcome: item.state });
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
      return held.takeIn(dir, { name, path: to }, { ...details, claim: { pid: process.pid, at: Date.now() } }); // Ours, so the watcher leaves it alone.
    });
    return (await run({ item })) ?? held.get(item.id);
  }

  /**
   * Approves what is installed now without checking it. A skill that cannot be read is left out and named. Any other
   * error ends the whole thing before the list is written, because every skill missing in the list would be moved out.
   */
  const baseline = () => home.withLock(() => {
    const config = home.config();
    const items = held.list();
    const approvals = { contents: new Map(), places: new Map() };
    const read = (entry) => {
      if (entry.error) throw entry.error;
      const tree = readTree(entry.real);
      if (!tree.complete && !config.mine.some((m) => under(m, entry.real))) throw new Error(tree.problems[0].message);
      const all = tree.runtime.length ? readTree(entry.real, { runtime: true }) : tree;
      return all.complete ? all : tree;
    };
    const found = listEntries(config).filter((e) => !items.some((i) => i.from === e.path)).map((entry) => {
      if (entry.error && config.folders.includes(entry.path)) throw entry.error; // Nobody knows what is in there.
      let tree = null;
      let problem;
      try {
        tree = read(entry);
      } catch (error) {
        problem = error.message;
      }
      if (tree) enter(approvals, tree, entry, ALREADY_THERE);
      return { ...entry, approved: Boolean(tree), problem };
    });
    home.saveApprovals(approvals);
    return found;
  });

  return { held, pass, run, guard, retryNow, survey, approve: approveHeld, add, drop, baseline, record: (tree, entry, how, more) => home.withLock(() => approve(tree, entry, how, more)) };
}
