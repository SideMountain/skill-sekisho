// Keeps looking at the skill folders. File events make it quick, a timer makes it certain.
import fs from 'node:fs';
import { SetupProblem, alive } from './home.mjs';

const EVERY = 60_000;

export function watch(home, gate, { every = EVERY, say = () => {} } = {}) {
  const watchers = new Map(); // folder -> { ino, watcher }
  let timer = null;
  let due = Infinity;
  let told = new Set(); // errors of the last pass. Each is reported once, for as long as it lasts
  let failed;
  let stopped = false;

  const plan = (ms) => {
    const at = Date.now() + ms;
    if (stopped || at >= due) return;
    due = at;
    clearTimeout(timer);
    timer = setTimeout(tick, ms);
  };
  const wake = () => plan(200);

  /** A folder that was replaced has the same path but another inode, and the old watcher sees nothing of it. */
  function follow(folders) {
    const wanted = new Map(folders.map((f) => [f, fs.statSync(f, { throwIfNoEntry: false })?.ino]));
    for (const [folder, { ino, watcher }] of watchers) {
      if (wanted.get(folder) === ino) continue;
      watcher.close();
      watchers.delete(folder);
    }
    for (const [folder, ino] of wanted) {
      if (!ino || watchers.has(folder)) continue;
      try {
        const watcher = fs.watch(folder, wake);
        watcher.on('error', () => {
          watcher.close();
          watchers.delete(folder);
          wake();
        });
        watchers.set(folder, { ino, watcher });
      } catch {
        // No event watcher left on this system. The timer still covers this folder.
      }
    }
  }

  async function tick() {
    due = Infinity;
    try {
      const { jobs, again, unsure, folders, errors } = await gate.pass();
      if (stopped) return;
      follow(folders);
      const key = (e) => `${e.path} ${e.message}`;
      for (const e of errors) if (!told.has(key(e))) say({ event: 'error', ...e });
      told = new Set(errors.map(key));
      for (const job of jobs) gate.run(job).then(wake);
      home.writeWhole(home.at('watching.json'), JSON.stringify({ pid: process.pid, at: Date.now(), every, watched: watchers.size, errors }));
      plan(Math.min(again, unsure ? 1100 : every));
    } catch (error) {
      if (error instanceof SetupProblem) return failed(error);
      say({ event: 'error', path: '', message: error.message });
      plan(5000);
    }
  }

  const stop = () => {
    stopped = true;
    clearTimeout(timer);
    for (const { watcher } of watchers.values()) watcher.close();
    fs.rmSync(home.at('watching.json'), { force: true });
  };

  const done = new Promise((_, reject) => {
    failed = (error) => {
      stop();
      reject(error);
    };
  });
  plan(0);
  return { done, stop };
}

/** The watcher's last sign of life, or null if it is not running. */
export function watcherState(home) {
  try {
    const seen = JSON.parse(fs.readFileSync(home.at('watching.json'), 'utf8'));
    return alive(seen.pid) && Date.now() - seen.at < 3 * seen.every ? seen : null;
  } catch {
    return null;
  }
}
