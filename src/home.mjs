// sekisho's own folder: settings, the list of approved contents, the holding area and a log.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const DEFAULTS = {
  folders: ['~/.claude/skills', '~/.codex/skills', '~/.agents/skills'],
  ignore: ['~/.claude/skills/synced', '~/.codex/skills/.system'],
  mine: [],
  reviewers: [{ type: 'claude', model: 'claude-sonnet-5-5' }, { type: 'codex', model: 'gpt-6.2-sol' }],
  install: { to: '~/.agents/skills', links: [] },
};

const DIGEST = /^[0-9a-f]{64}$/;
const isRecord = (x) => Boolean(x) && typeof x === 'object' && !Array.isArray(x);

export class SetupProblem extends Error {}

export const expand = (p) => path.resolve(String(p).replace(/^~(?=\/|$)/, os.homedir()));
export const short = (p) => (p.startsWith(`${os.homedir()}/`) ? `~${p.slice(os.homedir().length)}` : p);
export const under = (parent, p) => p === parent || p.startsWith(parent.endsWith(path.sep) ? parent : parent + path.sep);

/** False also if something on the way there is not a folder. */
export function exists(p) {
  try {
    return Boolean(fs.lstatSync(p, { throwIfNoEntry: false }));
  } catch (error) {
    if (['ENOTDIR', 'ELOOP'].includes(error.code)) return false;
    throw error;
  }
}

/** The real place of a path, also when the last part does not exist yet. */
export function realPlace(p) {
  try {
    return fs.realpathSync(p);
  } catch {
    const parent = path.dirname(p);
    return parent === p ? p : path.join(realPlace(parent), path.basename(p));
  }
}

/** Tells a folder that was edited from one that was deleted and made again. For a link, what it leads to counts as well. */
export const identity = (p, target) => {
  const st = fs.lstatSync(p, { throwIfNoEntry: false });
  return st && `${st.ino}-${Math.round(st.birthtimeMs)}${target && st.isSymbolicLink() ? ` ${identity(target)}` : ''}`;
};

/** The text of a small, ordinary file, otherwise null. Never follows a link and never waits. */
export function readText(file, max = 1_000_000) {
  const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = fs.constants;
  let fd;
  try {
    fd = fs.openSync(file, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
    const st = fs.fstatSync(fd);
    return st.isFile() && st.size <= max ? fs.readFileSync(fd, 'utf8') : null;
  } catch (error) {
    if (['EMFILE', 'ENFILE', 'ENOMEM', 'EIO'].includes(error.code)) throw error; // Says nothing about the file.
    return null;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
};
export { alive };

const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

/** After a crash there is either the old text or the new one. */
function writeWhole(file, text) {
  const temp = `${file}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(temp, text, { mode: 0o600, flush: true });
    fs.renameSync(temp, file);
  } catch (error) {
    fs.rmSync(temp, { force: true });
    throw error;
  }
}

export function openHome(dir = process.env.SEKISHO_HOME || '~/.sekisho') {
  const root = expand(dir);
  const at = (...parts) => path.join(root, ...parts);

  const create = () => {
    for (const part of ['.', 'approved', 'held', 'replaced', 'dropped', 'fetched']) fs.mkdirSync(at(part), { recursive: true, mode: 0o700 });
    fs.chmodSync(root, 0o700);
  };

  /** Settings with every path made absolute. Anything odd is an error, so that a typing mistake cannot switch the check off. */
  const config = () => {
    let raw;
    try {
      raw = fs.readFileSync(at('config.json'), 'utf8');
    } catch (error) {
      if (error.code === 'ENOENT') throw new SetupProblem('sekisho is not set up yet. Run: sekisho init');
      throw error;
    }
    let given;
    try {
      given = JSON.parse(raw);
    } catch (error) {
      throw new SetupProblem(`${short(at('config.json'))} is not valid JSON (${error.message})`);
    }
    if (!isRecord(given) || !Object.hasOwn(given, 'folders')) throw new SetupProblem(`"folders" is missing in ${short(at('config.json'))}`);
    const unknown = Object.keys(given).find((key) => !Object.hasOwn(DEFAULTS, key));
    if (unknown !== undefined) throw new SetupProblem(`"${unknown}" in ${short(at('config.json'))} is not a setting of sekisho`);
    const c = { ...DEFAULTS, ...given };
    for (const key of ['folders', 'ignore', 'mine']) {
      if (!Array.isArray(c[key]) || c[key].some((p) => typeof p !== 'string' || !/^[~/]/.test(p))) {
        throw new SetupProblem(`"${key}" in ${short(at('config.json'))} must be a list of absolute paths`);
      }
      c[key] = [...new Set(c[key].map((p) => realPlace(expand(p))))];
    }
    if (!Array.isArray(c.reviewers) || c.reviewers.some((r) => !['claude', 'codex', 'command'].includes(r?.type) || (r.type === 'command' && !Array.isArray(r.command)))) {
      throw new SetupProblem(`"reviewers" in ${short(at('config.json'))} must be a list of { "type": "claude" | "codex" | "command" }`);
    }
    return c;
  };

  /**
   * What has been approved.
   *   contents  digest -> how. These contents may be used at any place
   *   places    path in a skill folder -> what was approved there last
   *     digest    of its contents
   *     as        which folder it was, see identity()
   *     real      where the contents are
   *     packages  digest of everything, if the skill brought installed packages along
   *     here      approved only in comparison with the version before, so the contents count at this place alone
   */
  const approvals = () => {
    let list = null;
    try {
      list = JSON.parse(fs.readFileSync(at('approved.json'), 'utf8'));
    } catch (error) {
      if (error.code && error.code !== 'ENOENT') throw error;
    }
    const whole = list?.version === 1 && isRecord(list.contents) && isRecord(list.places)
      && Object.keys(list.contents).every((d) => DIGEST.test(d))
      && Object.values(list.places).every((p) => isRecord(p) && DIGEST.test(p.digest));
    // With a part of the list, every skill that is missing in it would be sent to the holding area.
    if (!whole) throw new SetupProblem(`the list of approved skills (${short(at('approved.json'))}) is missing or damaged, so sekisho moves nothing. To approve what is installed now and go on from there, run: sekisho init`);
    return { contents: new Map(Object.entries(list.contents)), places: new Map(Object.entries(list.places)) };
  };
  const saveApprovals = ({ contents, places }) => writeWhole(at('approved.json'), JSON.stringify({ version: 1, contents: Object.fromEntries(contents), places: Object.fromEntries(places) }, null, 1));

  /** The files of the version last approved at a place, path -> hash, so that an update can be compared with it. */
  const filesOf = (place) => at('approved', `${createHash('sha256').update(place).digest('hex')}.json`);
  const approvedFiles = (place, digest) => {
    try {
      const kept = JSON.parse(fs.readFileSync(filesOf(place), 'utf8'));
      return kept.digest === digest ? new Map(kept.files) : null;
    } catch {
      return null; // Nothing to compare with, so everything counts as new.
    }
  };
  const keepFiles = (place, tree) => {
    const files = [...tree.files.map((f) => [f.path, f.sha256]), ...tree.history.map((h) => [`${h}/`, 'history'])];
    writeWhole(filesOf(place), JSON.stringify({ place, digest: tree.digest, files }));
  };

  /** What happened, for people to read later. Nothing depends on it, so a full disk may not stop anything here. */
  const log = (entry) => {
    try {
      fs.appendFileSync(at('log.jsonl'), `${JSON.stringify({ at: new Date().toISOString(), ...entry })}\n`, { mode: 0o600 });
    } catch {}
  };

  /** Runs fn while no other sekisho process changes anything. fn has to be quick and must not wait for anything. */
  const withLock = async (fn) => {
    const file = at('lock');
    for (let tries = 0; ; tries += 1) {
      try {
        fs.writeFileSync(file, String(process.pid), { flag: 'wx', mode: 0o600 });
        break;
      } catch (error) {
        if (error.code !== 'EEXIST') throw error;
      }
      const born = () => fs.statSync(file, { throwIfNoEntry: false })?.mtimeMs;
      const since = born();
      const age = Date.now() - (since ?? Date.now());
      const owner = Number(readText(file) || NaN);
      // After a restart the old number may belong to some other program, so age counts as well.
      if ((owner && !alive(owner)) || (!owner && age > 5000) || age > 300_000) {
        if (born() === since) fs.rmSync(file, { force: true }); // Otherwise somebody else has cleared it away already.
      } else if (tries > 600) throw new Error(`another sekisho process (${owner}) has been busy for 30 seconds`);
      else await sleep(50);
    }
    try {
      return fn();
    } finally {
      fs.rmSync(file, { force: true });
    }
  };

  return {
    root,
    at,
    create,
    config,
    approvals,
    saveApprovals,
    approvedFiles,
    keepFiles,
    withLock,
    log,
    writeConfig: (c) => writeWhole(at('config.json'), `${JSON.stringify(c, null, 2)}\n`),
    writeWhole,
  };
}
