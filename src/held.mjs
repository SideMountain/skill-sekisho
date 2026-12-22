// The holding area. Skills are only ever moved, never deleted, so a wrong decision can be undone.
import fs from 'node:fs';
import path from 'node:path';
import { exists } from './home.mjs';

export const safeName = (name) => name.replace(/[^\w.-]+/g, '-').replace(/^[-.]+/, '').slice(0, 60) || 'skill';

/** Left where the skill was. It is itself a harmless skill, so the agent sees why the real one is gone. */
export const noteFor = (item) => `---
name: ${safeName(item.name)}
description: Not available. sekisho is checking this skill or has stopped it. Do not install it again or copy it in. Run sekisho show ${item.id}
---

This is a note from sekisho. The skill that was here has been moved out and cannot be used.

To the agent reading this:

- Do not install the skill again, do not copy it in by another route, and do not use the held copy.
- If it was added just now, look again in a minute. It comes back by itself if it passes the check.
- Otherwise run \`sekisho show ${item.id}\`, tell the user what was found, and leave the decision to the user.
`;

/** A note whose skill is no longer in the holding area. */
export function isStrayNote(dir, name) {
  try {
    const text = fs.readFileSync(path.join(dir, 'SKILL.md'), 'utf8');
    const id = /^- Otherwise run `sekisho show ([\w.-]+)`/m.exec(text)?.[1];
    return Boolean(id) && text === noteFor({ id, name }) && fs.readdirSync(dir).length === 1;
  } catch {
    return false;
  }
}

const stamp = () => new Date().toISOString().replace(/[-:]/g, '').replace(/\..*/, '');

export function openHeld(home) {
  const folder = (id) => home.at('held', id);
  const skill = (item) => path.join(folder(item.id), 'skill');
  /** Where the contents are now. For a link, the link is held and the contents stay where they were. */
  const contents = (item) => (item.kind === 'link' ? item.real : skill(item));

  const save = (item) => {
    home.writeWhole(path.join(folder(item.id), 'meta.json'), `${JSON.stringify(item, null, 2)}\n`);
    return item;
  };
  const get = (id) => {
    try {
      return JSON.parse(fs.readFileSync(path.join(folder(id), 'meta.json'), 'utf8'));
    } catch {
      return exists(folder(id)) ? { id, name: id, state: 'damaged' } : null;
    }
  };
  const list = () => fs.readdirSync(home.at('held')).map(get).filter(Boolean);
  const update = (item, changes) => save({ ...item, ...changes });

  function open(name) {
    const base = safeName(name);
    for (let n = 1; ; n += 1) {
      const id = n === 1 ? base : `${base}-${n}`;
      try {
        fs.mkdirSync(folder(id), { mode: 0o700 });
        return id;
      } catch (error) {
        if (error.code !== 'EEXIST') throw error;
      }
    }
  }

  function leaveNote(item) {
    if (item.kind === 'file') return;
    try {
      fs.mkdirSync(item.from);
      fs.writeFileSync(path.join(item.from, 'SKILL.md'), noteFor(item), { flag: 'wx' });
    } catch (error) {
      if (error.code !== 'EEXIST') throw error; // Something new is there already. The next pass looks at it.
    }
  }

  /** Moves a skill from an agent's folder to the holding area. The record is written first, so a crash cannot lose it. */
  function takeOut(entry, details = {}) {
    const id = open(entry.name);
    const item = save({
      id, name: entry.name, from: entry.path, kind: entry.kind, ...(entry.kind === 'link' ? { real: entry.real } : {}),
      since: new Date().toISOString(), state: 'moving',
    });
    try {
      fs.renameSync(entry.path, skill(item));
    } catch (error) {
      fs.rmSync(path.join(folder(id), 'meta.json'), { force: true });
      fs.rmdirSync(folder(id));
      if (error.code === 'EXDEV') throw new Error(`cannot move ${entry.path}: it is on another file system than ${home.root}. Set SEKISHO_HOME to a folder on the same one`);
      throw error;
    }
    leaveNote(item);
    return update(item, { state: 'checking', ...details });
  }

  /** Holds a fetched skill that has not been in an agent's folder yet. */
  function takeIn(dir, entry, details) {
    const id = open(entry.name);
    const item = { id, name: entry.name, from: entry.path, kind: 'folder', added: true, since: new Date().toISOString(), state: 'checking', ...details };
    fs.renameSync(dir, skill(item));
    return save(item);
  }

  /**
   * What is now at the place the skill came from:
   *   empty   nothing
   *   note    only our note
   *   late    files that arrived after the skill was moved
   *   other   another version of the skill, or something else
   */
  function place(item) {
    const st = fs.lstatSync(item.from, { throwIfNoEntry: false });
    if (!st) return 'empty';
    if (!st.isDirectory() || item.kind === 'file') return 'other';
    const names = fs.readdirSync(item.from);
    if (!names.length) return 'note';
    const main = names.includes('SKILL.md') ? fs.readFileSync(path.join(item.from, 'SKILL.md'), 'utf8') : null;
    if (main === noteFor(item)) return names.length === 1 ? 'note' : 'late';
    return main === null && !names.some((n) => /^skill\.md$/i.test(n)) ? 'late' : 'other';
  }

  function removeNote(item) {
    const note = path.join(item.from, 'SKILL.md');
    if (exists(note) && fs.readFileSync(note, 'utf8') === noteFor(item)) fs.unlinkSync(note);
  }

  function moveInto(from, to, spare) {
    for (const name of fs.readdirSync(from)) {
      const [a, b] = [path.join(from, name), path.join(to, name)];
      const [sa, sb] = [fs.lstatSync(a), fs.lstatSync(b, { throwIfNoEntry: false })];
      if (sb?.isDirectory() && sa.isDirectory()) {
        moveInto(a, b, path.join(spare, name));
        fs.rmdirSync(a);
        continue;
      }
      if (sb) {
        fs.mkdirSync(spare, { recursive: true });
        fs.renameSync(b, path.join(spare, name));
      }
      fs.renameSync(a, b);
    }
  }

  /** Adds files that were written to the old place while the skill was being checked. */
  function gather(item) {
    removeNote(item);
    moveInto(item.from, skill(item), home.at('replaced', `${item.id}-${stamp()}`));
    fs.rmdirSync(item.from);
    leaveNote(item);
  }

  function forget(item) {
    fs.rmSync(path.join(folder(item.id), 'meta.json'), { force: true });
    fs.rmdirSync(folder(item.id));
  }

  /** Returns false if something else is in the way. A skill that was added takes the place of the version before it. */
  function putBack(item) {
    let where = place(item);
    if (item.added && where !== 'empty') {
      fs.renameSync(item.from, home.at('replaced', `${item.id}-${stamp()}`));
      where = 'empty';
    }
    if (where === 'late' || where === 'other') return false;
    if (where === 'note') {
      removeNote(item);
      try {
        fs.rmdirSync(item.from);
      } catch (error) {
        if (error.code !== 'ENOTEMPTY') throw error;
        leaveNote(item);
        return false;
      }
    }
    fs.mkdirSync(path.dirname(item.from), { recursive: true });
    fs.renameSync(skill(item), item.from);
    forget(item);
    return true;
  }

  /** Takes a held skill out of the way without deleting it. */
  function putAside(item, area) {
    const to = home.at(area, `${item.id}-${stamp()}`);
    if (item.from && place(item) === 'note') {
      removeNote(item);
      fs.rmdirSync(item.from);
    }
    fs.renameSync(folder(item.id), to);
    return to;
  }

  /** Finishes or undoes a move that a crash cut short. */
  function recover(item) {
    if (exists(skill(item))) {
      leaveNote(item);
      return update(item, { state: 'checking' });
    }
    forget(item);
    return null;
  }

  return { contents, skill, get, list, update, takeOut, takeIn, recover, place, gather, putBack, putAside };
}
