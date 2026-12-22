// Reads a skill folder without running or following anything in it.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

// Neither follows a link nor waits for a pipe.
const OPEN = fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK;

export const LIMITS = { files: 5000, textBytes: 20_000_000, totalBytes: 300_000_000, depth: 40 };

const starts = (...bytes) => (buf) => bytes.every((b, i) => buf[i] === b);
const ascii = (text, at = 0) => (buf) => buf.toString('latin1', at, at + text.length) === text;
const riff = (type) => (buf) => ascii('RIFF')(buf) && ascii(type, 8)(buf);

// Files an agent shows or plays but cannot run. The content must match the extension.
const ASSETS = [
  ['PNG image', ['.png'], starts(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)],
  ['JPEG image', ['.jpg', '.jpeg'], starts(0xff, 0xd8, 0xff)],
  ['GIF image', ['.gif'], ascii('GIF8')],
  ['WebP image', ['.webp'], riff('WEBP')],
  ['icon', ['.ico', '.cur'], (b) => b[0] === 0 && b[1] === 0 && (b[2] === 1 || b[2] === 2) && b[3] === 0],
  ['media file', ['.avif', '.heic', '.mp4', '.m4a', '.m4v', '.mov'], ascii('ftyp', 4)],
  ['WOFF font', ['.woff'], ascii('wOFF')],
  ['WOFF2 font', ['.woff2'], ascii('wOF2')],
  ['OpenType font', ['.otf', '.ttf'], ascii('OTTO')],
  ['TrueType font', ['.ttf', '.otf'], (b) => starts(0, 1, 0, 0)(b) || ascii('true')(b)],
  ['font collection', ['.ttc'], ascii('ttcf')],
  ['MP3 audio', ['.mp3'], (b) => ascii('ID3')(b) || (b[0] === 0xff && (b[1] & 0xe0) === 0xe0 && b[1] !== 0xff)],
  ['WAV audio', ['.wav'], riff('WAVE')],
  ['Ogg audio', ['.ogg', '.oga', '.opus'], ascii('OggS')],
  ['WebM video', ['.webm', '.mkv'], starts(0x1a, 0x45, 0xdf, 0xa3)],
  ['macOS folder settings', ['.ds_store'], ascii('Bud1', 4)],
];

const BINARIES = [
  ['Linux program', ascii('\x7fELF')],
  ['Windows program', (b) => ascii('MZ')(b) && b.includes(0)],
  ['macOS program', (b) => [0xfeedface, 0xfeedfacf, 0xcefaedfe, 0xcffaedfe, 0xcafebabe].includes(b.length > 3 ? b.readUInt32BE(0) : 0)],
  ['WebAssembly program', ascii('\0asm')],
  ['ZIP archive or Office document', ascii('PK\x03\x04')],
  ['gzip archive', starts(0x1f, 0x8b)],
  ['bzip2 archive', ascii('BZh')],
  ['xz archive', starts(0xfd, 0x37, 0x7a, 0x58, 0x5a)],
  ['7z archive', starts(0x37, 0x7a, 0xbc, 0xaf)],
  ['RAR archive', ascii('Rar!')],
  ['zstd archive', starts(0x28, 0xb5, 0x2f, 0xfd)],
  ['PDF document', ascii('%PDF')],
  ['SQLite database', ascii('SQLite format 3')],
];

export function classify(name, buf) {
  const ext = path.extname(name).toLowerCase() || path.basename(name).toLowerCase();
  if (/^\.py[co]$/.test(ext)) return { kind: 'binary', label: 'compiled Python' };
  const asset = ASSETS.find(([, , test]) => buf.length > 3 && test(buf));
  if (asset) {
    return asset[1].includes(ext)
      ? { kind: 'asset', label: asset[0] }
      : { kind: 'binary', label: `${asset[0]} under a different extension` };
  }
  const binary = BINARIES.find(([, test]) => test(buf));
  if (binary) return { kind: 'binary', label: binary[0] };
  if (buf.includes(0)) return { kind: 'binary', label: 'binary data' };
  try {
    return { kind: 'text', text: new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(buf) };
  } catch {
    return { kind: 'binary', label: 'text that is not UTF-8' };
  }
}

// What git itself keeps in .git. It is not read, so a skill may not point there either (see rules.mjs).
// The digest only says that there is some, because it grows with every fetch.
// Anything else in .git, such as settings and hooks, is read like every other file.
const GIT_HISTORY = /^(?:HEAD|index|packed-refs|shallow|description|gc\.log|[A-Z]+_(?:HEAD|EDITMSG|MSG)|info\/(?:exclude|refs)|objects\/(?:[0-9a-f]{2}\/[0-9a-f]{38,62}|pack\/pack-[0-9a-f]+\.\w+|info\/[\w-]+)|(?:refs|logs|lfs|branches)\/.*|hooks\/[\w-]+\.sample)$/;

// What package managers put next to a script when it runs. Not part of the digest,
// or an approved skill would count as changed after its first use.
const isRuntime = (abs, name) => name === 'node_modules' || (/^\.?venv$/.test(name) && fs.existsSync(path.join(abs, 'pyvenv.cfg')));

export const isSkillFile = (name) => /^skill\.md$/i.test(name);

/** What a path leads to, or undefined if it leads nowhere. */
function target(p) {
  try {
    return fs.statSync(p);
  } catch (error) {
    if (['ENOENT', 'ENOTDIR', 'ELOOP'].includes(error.code)) return undefined;
    throw error;
  }
}

/** True for a link to a folder somewhere else. */
const leadsOut = (base, abs) => Boolean(target(abs)?.isDirectory()) && !fs.realpathSync(abs).startsWith(base + path.sep);

/**
 * True for compiled Python that Python itself has made here: it names the time and size of the script it comes from,
 * and it was written after that. Python would run some of the others instead of the script, so they are not left in place.
 */
function madeHere(abs) {
  try {
    const cache = fs.statSync(abs, { bigint: true });
    const script = fs.statSync(path.join(path.dirname(path.dirname(abs)), `${path.basename(abs).split('.')[0]}.py`), { bigint: true });
    const head = Buffer.alloc(16);
    const fd = fs.openSync(abs, OPEN);
    try {
      if (fs.readSync(fd, head, 0, 16, 0) < 16) return false;
    } finally {
      fs.closeSync(fd);
    }
    return head.readUInt32LE(4) === 0 && BigInt(head.readUInt32LE(8)) === BigInt.asUintN(32, script.mtimeNs / 1_000_000_000n) && BigInt(head.readUInt32LE(12)) === BigInt.asUintN(32, script.size)
      && cache.mtimeMs >= script.ctimeMs - 2000n && cache.mtimeMs <= cache.ctimeMs + 2000n;
  } catch {
    return false;
  }
}

/** Lists everything in the folder without opening files or following links. */
function* walk(base, { depth: deepest = LIMITS.depth, runtime = false } = {}) {
  const stack = [{ abs: base, rel: '', depth: 0, git: null, late: false }];
  while (stack.length) {
    const at = stack.pop();
    const { abs, rel, depth, git, late } = at;
    const name = path.basename(abs);
    let st;
    try {
      st = fs.lstatSync(abs);
    } catch (error) {
      yield { ...at, problem: `cannot be read (${error.code})` };
      continue;
    }
    // Codex loads skills from inside node_modules too, also through links, so these always count.
    const loadable = late && (isSkillFile(name) || (st.isSymbolicLink() && leadsOut(base, abs)));
    const here = { ...at, st, rel: rel || (st.isDirectory() ? '' : name), late: late && !loadable };
    if (!st.isDirectory()) {
      if (here.late && !runtime) continue;
      const cache = st.isFile() && /(^|\/)__pycache__\/[^/]+\.pyc$/.test(rel);
      yield { ...here, type: cache ? (madeHere(abs) ? 'cache' : 'planted') : st.isSymbolicLink() ? 'link' : st.isFile() ? 'file' : 'special' };
      continue;
    }
    const isLate = late || (rel !== '' && isRuntime(abs, name));
    if (isLate && !late) yield { ...here, type: 'runtime' };
    if (depth > deepest) {
      yield { ...here, problem: `folders nested deeper than ${deepest}` };
      continue;
    }
    let children;
    try {
      children = fs.readdirSync(abs, { withFileTypes: true });
    } catch (error) {
      yield { ...here, problem: `cannot be opened (${error.code})` };
      continue;
    }
    yield { ...here, type: 'folder', late: isLate };
    const inGit = git ?? (name === '.git' && rel !== '' ? rel : null);
    let history = false;
    for (const child of children.sort((x, y) => (x.name < y.name ? 1 : -1))) {
      const to = rel ? `${rel}/${child.name}` : child.name;
      if (inGit !== null && !child.isDirectory() && GIT_HISTORY.test(to.slice(inGit.length + 1))) history = true;
      else if (!isLate || runtime || child.isDirectory() || child.isSymbolicLink() || isSkillFile(child.name)) {
        stack.push({ abs: path.join(abs, child.name), rel: to, depth: depth + 1, git: inGit, late: isLate });
      }
    }
    if (history) yield { ...here, rel: inGit, type: 'history' };
  }
}

function hashFile(abs, keep) {
  const fd = fs.openSync(abs, OPEN);
  try {
    if (!fs.fstatSync(fd).isFile()) throw new Error('changed while it was being read');
    const hash = createHash('sha256');
    const chunk = Buffer.allocUnsafe(1 << 20);
    const kept = [];
    let size = 0;
    for (let n; (n = fs.readSync(fd, chunk, 0, chunk.length, null)) > 0; ) {
      hash.update(chunk.subarray(0, n));
      if (size <= keep) kept.push(Buffer.from(chunk.subarray(0, n)));
      size += n;
    }
    return { size, sha256: hash.digest('hex'), buf: size <= keep ? Buffer.concat(kept) : null };
  } finally {
    fs.closeSync(fd);
  }
}

function readLink(base, abs) {
  const target = fs.readlinkSync(abs);
  const to = path.resolve(path.dirname(abs), target);
  const within = (p) => p === base || p.startsWith(base + path.sep);
  const inside = !path.isAbsolute(target) && within(to) && fs.existsSync(to) && within(fs.realpathSync(to));
  return { target, inside, size: 0, sha256: createHash('sha256').update(target).digest('hex') };
}

/**
 * Returns every file with its kind and hash, one digest for the whole folder, and what
 * could not be read. `complete: false` means the digest does not cover everything, so it
 * must never be approved.
 *
 * Folders that package managers fill are only named in `runtime`. With `runtime: true`
 * their files are read as well. They count in `everything`, not in `digest`. `history`
 * names the .git folders with history in them. `caches` lists compiled Python, which counts
 * nowhere because every run makes it again. `planted` lists those that no run here has made.
 */
export function readTree(root, { runtime: withRuntime = false, ...limits } = {}) {
  const max = { ...LIMITS, ...limits };
  const base = fs.realpathSync(root);
  const files = [];
  const caches = [];
  const planted = [];
  const runtime = [];
  const problems = [];
  const history = new Set(); // the .git folders that have some
  let newest = 0;
  let total = 0;
  const problem = (where, message) => problems.push({ path: where, message });

  for (const { abs, rel, st, type, late, problem: trouble } of walk(base, { depth: max.depth, runtime: withRuntime })) {
    newest = Math.max(newest, st?.ctimeMs ?? 0);
    if (trouble) problem(rel, trouble);
    else if (type === 'cache' || type === 'planted') {
      caches.push(rel);
      if (type === 'planted') planted.push(rel);
    }
    else if (type === 'runtime') runtime.push(rel);
    else if (type === 'history') history.add(rel);
    else if (type === 'link') files.push({ path: rel, kind: 'link', late, ...readLink(base, abs) });
    else if (type === 'special') files.push({ path: rel, kind: 'special', late, size: 0, sha256: 'special' });
    else if (type === 'file') {
      if (files.length >= max.files) {
        problem('', `more than ${max.files} files`);
        break;
      }
      total += st.size;
      if (total > max.totalBytes) {
        problem(rel, `folder is larger than ${Math.round(max.totalBytes / 1e6)} MB`);
        break;
      }
      try {
        const { buf, ...read } = hashFile(abs, max.textBytes);
        const kind = buf ? classify(rel, buf) : { kind: 'binary', label: 'file too large to check' };
        files.push({ path: rel, exec: (st.mode & 0o111) !== 0, late, ...read, ...kind });
      } catch (error) {
        problem(rel, `cannot be read (${error.code ?? error.message})`);
      }
    }
  }

  files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const digest = (list) => {
    const hash = createHash('sha256').update('sekisho-tree-1\n');
    for (const f of list) {
      const type = f.kind === 'link' ? 'l' : f.kind === 'special' ? 's' : f.exec ? 'x' : 'f';
      hash.update(`${type}\0${f.path}\0${f.sha256}\n`);
    }
    for (const h of history) hash.update(`h\0${h}\n`);
    return hash.digest('hex');
  };
  return {
    root: base, files, caches, planted, runtime, history: [...history], problems, newest,
    complete: problems.length === 0,
    digest: digest(files.filter((f) => !f.late)),
    everything: digest(files),
  };
}

/** A cheap fingerprint from names, sizes and times: tells whether the contents have to be read again. */
export function stampTree(root, { runtime = false } = {}) {
  const hash = createHash('sha256');
  const folders = [];
  let newest = 0;
  for (const { abs, rel, st, type, late, git, problem } of walk(fs.realpathSync(root), { runtime })) {
    if (type === 'cache' || type === 'history') continue;
    if (type === 'folder' && !late && (git === null || path.basename(abs) === 'hooks')) folders.push(abs);
    if (type === 'folder' && late) continue;
    newest = Math.max(newest, st?.ctimeMs ?? 0);
    hash.update(`${rel}\0${type ?? problem}\0${st ? `${st.ino} ${st.mode} ${st.size} ${st.mtimeMs} ${st.ctimeMs}` : ''}\n`);
  }
  return { stamp: hash.digest('hex'), folders, newest };
}

export const isPlugin = (rel) => /(^|\/)\.claude-plugin\/plugin\.json$/i.test(rel);

/** True if this very folder is a skill, or a plugin as far as Claude Code is concerned, and not just a folder with some in it. */
export const isSkillItself = (dir) => Boolean(target(dir)?.isDirectory()) && fs.readdirSync(dir).some((name) => isSkillFile(name) || name === '.claude-plugin');

/** True if an agent could load something from here. When in doubt, true. */
export function holdsSkill(p, limit = 3000) {
  const st = target(p);
  if (!st) return false;
  if (st.isFile()) return isSkillFile(path.basename(p));
  let seen = 0;
  for (const { abs, rel, type, problem } of walk(fs.realpathSync(p), { depth: 12 })) {
    if (problem || (seen += 1) > limit) return true;
    if (['file', 'link'].includes(type) && (isSkillFile(path.basename(rel)) || isPlugin(rel))) return true;
    if (type === 'link' && target(abs)?.isDirectory()) return true;
  }
  return false;
}
