// The holding area. Skills are only ever moved, never deleted, so a wrong decision can be undone.
//
// The state of a held skill:
//   moving     on its way in, or the move was cut short
//   checking   has to be checked, or is being checked
//   waiting    no reviewer could answer, tried again later
//   hold       a person has to decide
//   block      works against the user
//   returning  on its way back, or the move was cut short
import fs from 'node:fs';
import path from 'node:path';
import { exists, readText } from './home.mjs';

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

const noteAt = (dir) => path.join(dir, 'SKILL.md');

/** A note whose skill is no longer in the holding area. */
export function isStrayNote(dir, name) {
  const text = readText(noteAt(dir)) ?? '';
  const id = /^- Otherwise run `sekisho show ([\w.-]+)`/m.exec(text)?.[1];
  return Boolean(id) && text === noteFor({ id, name }) && fs.readdirSync(dir).length === 1;
}

export function clearNote(dir) {
  fs.unlinkSync(noteAt(dir));
  removeEmpty(dir);
}

/** Returns false if something has arrived in the folder meanwhile. */
function removeEmpty(dir) {
  try {
    fs.rmdirSync(dir);
    return true;
  } catch (error) {
    if (['ENOTEMPTY', 'EEXIST'].includes(error.code)) return false;
    throw error;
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
    let raw = '';
    try {
      raw = fs.readFileSync(path.join(folder(id), 'meta.json'), 'utf8');
    } catch (error) {
      if (!['ENOENT', 'ENOTDIR'].includes(error.code)) throw error;
      if (!exists(folder(id))) return null;
    }
    try {
      return JSON.parse(raw);
    } catch {
      return { id, name: id, state: 'damaged' };
    }
  };
  const list = () => fs.readdirSync(home.at('held'), { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => get(d.name)).filter(Boolean);
  const update = (item, changes) => save({ ...item, ...changes });

  /** Makes a folder that nothing else uses. */
  function fresh(area, name) {
    for (let n = 1; ; n += 1) {
      const id = n === 1 ? name : `${name}-${n}`;
      try {
        fs.mkdirSync(home.at(area, id), { mode: 0o700 });
        return id;
      } catch (error) {
        if (error.code !== 'EEXIST') throw error;
      }
    }
  }
  const spareFolder = (area, item) => home.at(area, fresh(area, `${item.id}-${stamp()}`));

  function forget(item) {
    fs.rmSync(path.join(folder(item.id), 'meta.json'), { force: true });
    fs.rmdirSync(folder(item.id));
  }

  /** Whether the SKILL.md at the old place is the note. A full disk can have cut it short. */
  const hasNote = (item) => {
    const text = readText(noteAt(item.from));
    return text !== null && noteFor(item).startsWith(text);
  };

  /**
   * What is now at the place the skill came from:
   *   empty   nothing
   *   note    only our note, or a folder in which the note is still missing
   *   late    files that arrived after the skill was moved
   *   other   another version of the skill, or something else
   */
  function place(item) {
    const st = fs.lstatSync(item.from, { throwIfNoEntry: false });
    if (!st) return 'empty';
    if (!st.isDirectory() || item.kind === 'file') return 'other';
    const names = fs.readdirSync(item.from);
    if (!names.length) return 'note';
    if (hasNote(item)) return names.length === 1 ? 'note' : 'late';
    return names.some((n) => /^skill\.md$/i.test(n)) ? 'other' : 'late';
  }

  function leaveNote(item) {
    if (item.kind === 'file') return;
    try {
      fs.mkdirSync(item.from);
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    }
    if (place(item) !== 'note') return; // Something new is there already. The next pass looks at it.
    const note = noteAt(item.from);
    try {
      fs.writeFileSync(note, noteFor(item), { flag: exists(note) ? 'w' : 'wx' });
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    }
  }

  function removeNote(item) {
    if (hasNote(item)) fs.unlinkSync(noteAt(item.from));
  }

  /** Moves a skill from an agent's folder to the holding area. The record is written first, so a crash cannot lose it. */
  function takeOut(entry, details = {}) {
    const item = {
      id: fresh('held', safeName(entry.name)), name: entry.name, from: entry.path, kind: entry.kind, ...(entry.kind === 'link' ? { real: entry.real } : {}),
      since: new Date().toISOString(), state: 'moving',
    };
    try {
      save(item);
      fs.renameSync(entry.path, skill(item));
    } catch (error) {
      forget(item);
      if (error.code === 'EXDEV') throw new Error(`cannot be moved, because it is on another file system than ${home.root}. Set SEKISHO_HOME to a folder on the same one`);
      throw error;
    }
    leaveNote(item);
    return update(item, { state: 'checking', ...details });
  }

  /** Holds a fetched skill that has not been in an agent's folder yet. */
  function takeIn(dir, entry, details) {
    const item = { id: fresh('held', safeName(entry.name)), name: entry.name, from: entry.path, kind: 'folder', added: true, since: new Date().toISOString(), state: 'moving', ...details };
    try {
      save(item);
      fs.renameSync(dir, skill(item));
    } catch (error) {
      forget(item);
      throw error;
    }
    return update(item, { state: 'checking' });
  }

  /** Adds files that were written to the old place while the skill was being checked. The note stays where it is. */
  function gather(item) {
    const noted = hasNote(item);
    let spare;
    const makeWay = (file, rel) => {
      spare ??= spareFolder('replaced', item);
      fs.mkdirSync(path.dirname(path.join(spare, rel)), { recursive: true });
      fs.renameSync(file, path.join(spare, rel));
    };
    const move = (from, to, above) => {
      for (const name of fs.readdirSync(from)) {
        if (noted && from === item.from && name === 'SKILL.md') continue;
        const [a, b, rel] = [path.join(from, name), path.join(to, name), path.join(above, name)];
        const there = fs.lstatSync(b, { throwIfNoEntry: false });
        if (there?.isDirectory() && fs.lstatSync(a).isDirectory()) {
          move(a, b, rel);
          removeEmpty(a);
          continue;
        }
        if (there) makeWay(b, rel);
        fs.renameSync(a, b);
      }
    };
    move(item.from, skill(item), '');
    leaveNote(item);
  }

  /**
   * Returns false if something else is in the way. A skill that was added takes the place of the version before it.
   * The state is saved before the note goes, so that a failure in between is not taken for a user who removed the note.
   */
  function putBack(item) {
    const where = place(item);
    if (!item.added && ['late', 'other'].includes(where)) return false;
    update(item, { state: 'returning' });
    if (item.added) {
      if (where !== 'empty') fs.renameSync(item.from, path.join(spareFolder('replaced', item), path.basename(item.from)));
    } else if (where === 'note') {
      removeNote(item);
      if (!removeEmpty(item.from)) return false;
    }
    fs.mkdirSync(path.dirname(item.from), { recursive: true });
    fs.renameSync(skill(item), item.from);
    forget(item);
    return true;
  }

  /** Takes a held skill out of the way without deleting it. */
  function putAside(item, area) {
    const noted = item.from && !item.added && place(item) === 'note';
    const to = spareFolder(area, item);
    fs.renameSync(folder(item.id), to);
    if (noted) {
      removeNote(item);
      removeEmpty(item.from);
    }
    return to;
  }

  /** Finishes or undoes a move that was cut short. Returns null if the skill is not held any more. */
  function recover(item) {
    if (!exists(skill(item))) {
      forget(item);
      return null;
    }
    if (!item.added) leaveNote(item);
    return update(item, { state: 'checking', claim: null });
  }

  return { contents, skill, get, list, update, takeOut, takeIn, recover, place, gather, putBack, putAside };
}
