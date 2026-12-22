// sekisho's own folder: settings, the list of approved contents, the holding area and a log.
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

export class SetupProblem extends Error {}

export const expand = (p) => path.resolve(String(p).replace(/^~(?=\/|$)/, os.homedir()));
export const short = (p) => (p.startsWith(`${os.homedir()}/`) ? `~${p.slice(os.homedir().length)}` : p);
export const under = (parent, p) => p === parent || p.startsWith(parent.endsWith(path.sep) ? parent : parent + path.sep);
export const exists = (p) => Boolean(fs.lstatSync(p, { throwIfNoEntry: false }));

/** The real place of a path, also when the last part does not exist yet. */
export function realPlace(p) {
  try {
    return fs.realpathSync(p);
  } catch {
    const parent = path.dirname(p);
    return parent === p ? p : path.join(realPlace(parent), path.basename(p));
  }
}

/** Tells a folder that was edited from one that was deleted and made again. */
export const identity = (p) => {
  const st = fs.lstatSync(p, { throwIfNoEntry: false });
  return st && `${st.ino}-${Math.round(st.birthtimeMs)}`;
};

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

function writeWhole(file, text) {
  const temp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temp, text, { mode: 0o600 });
  fs.renameSync(temp, file);
}

function appendLine(file, record) {
  // The blank line first keeps a line that was cut off by a crash from swallowing this one.
  fs.appendFileSync(file, `\n${JSON.stringify({ at: new Date().toISOString(), ...record })}`, { mode: 0o600 });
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
    let c;
    try {
      c = { ...DEFAULTS, ...JSON.parse(raw) };
    } catch (error) {
      throw new SetupProblem(`${short(at('config.json'))} is not valid JSON (${error.message})`);
    }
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
   * approved  digests that may be used
   * known     path in a skill folder -> what is approved there now: { digest, as }
   * last      path in a skill folder -> digest last approved there, also if it was moved out since
   * mineSeen  real places of skills that were approved at least once
   */
  const ledger = () => {
    let raw = '';
    try {
      raw = fs.readFileSync(at('ledger.jsonl'), 'utf8');
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    const approved = new Set();
    const known = new Map();
    const last = new Map();
    const mineSeen = new Set();
    let records = 0;
    for (const line of raw.split('\n')) {
      let r;
      try {
        r = JSON.parse(line);
      } catch {
        continue; // A damaged line approves nothing.
      }
      if (!r || typeof r !== 'object') continue;
      records += 1;
      if (r.type === 'approved' && DIGEST.test(r.digest)) {
        approved.add(r.digest);
        if (r.path) known.set(r.path, { digest: r.digest, as: r.as });
        if (r.path) last.set(r.path, r.digest);
        if (r.real) mineSeen.add(r.real);
      } else if (r.type === 'out') known.delete(r.path);
    }
    // Without this, losing the file would send every installed skill to the holding area.
    if (!records) throw new SetupProblem(`the list of approved skills (${short(at('ledger.jsonl'))}) is missing or empty. Run: sekisho init`);
    return { approved, known, last, mineSeen };
  };

  /** The files of an approved version, path -> hash, so that an update can be compared with it. */
  const approvedFiles = (digest) => {
    try {
      return new Map(JSON.parse(fs.readFileSync(at('approved', `${digest}.json`), 'utf8')));
    } catch {
      return null; // Nothing to compare with, so everything counts as new.
    }
  };
  const keepFiles = (tree) => {
    const files = [...(approvedFiles(tree.digest) ?? []), ...tree.files.map((f) => [f.path, f.sha256]), ...tree.history.map((h) => [`${h}/`, 'history'])];
    writeWhole(at('approved', `${tree.digest}.json`), JSON.stringify([...new Map(files)]));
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
      const age = Date.now() - (fs.statSync(file, { throwIfNoEntry: false })?.mtimeMs ?? Date.now());
      let owner = NaN;
      try {
        owner = Number(fs.readFileSync(file, 'utf8') || NaN);
      } catch {}
      // After a restart the old number may belong to some other program, so age counts as well.
      if ((owner && !alive(owner)) || (!owner && age > 5000) || age > 300_000) fs.rmSync(file, { force: true });
      else if (tries > 600) throw new Error(`another sekisho process (${owner}) has been busy for 30 seconds`);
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
    ledger,
    approvedFiles,
    keepFiles,
    withLock,
    record: (entry) => appendLine(at('ledger.jsonl'), entry),
    log: (entry) => appendLine(at('log.jsonl'), entry),
    writeConfig: (c) => writeWhole(at('config.json'), `${JSON.stringify(c, null, 2)}\n`),
    writeWhole,
  };
}
