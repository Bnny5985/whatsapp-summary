// Backups on this computer only: the work database and, once it exists, the memory of groups and contacts (knowledge.db).
//
//  - VACUUM INTO = a consistent copy while the app keeps running. Both files of one run carry the same time in their names.
//  - A copy gets its final name only after it was written, checked and flushed: a file named work-*.db / knowledge-*.db is whole.
//  - The memory is copied first. It points at messages, so every message it knows is also in the work copy made after it.
//  - The last 7 of each are kept, and an old one goes only after a new one was saved.
//  - The folder is the owner's only (macOS / Linux: 0700, files 0600; Windows: it inherits the rights of the user's data folder).
//  - The copies are not encrypted, like the databases themselves, and restoring is done by hand: both in SECURITY.md.
const fs = require('fs');
const path = require('path');

const KEEP = 7;
const PARTIAL = /^(?:work|knowledge)-\d+\.db\.partial(?:-journal|-wal|-shm)?$/;

/** Throws unless the file is a whole SQLite database. */
async function check(file) {
  const sqlite3 = require('sqlite3');
  const db = await require('sqlite').open({ filename: file, driver: sqlite3.Database, mode: sqlite3.OPEN_READONLY });
  try {
    const result = Object.values(await db.get('PRAGMA integrity_check') || {})[0];
    if (result !== 'ok') throw new Error(`the copy is damaged: ${String(result).slice(0, 200)}`);
  } finally { await db.close(); }
}

function createBackups({ dir, db, knowledge = null, log = () => {}, now = () => new Date() }) {
  const own = (target, mode) => { if (process.platform !== 'win32') try { fs.chmodSync(target, mode); } catch (e) { log(`Backup: could not limit access to ${path.basename(target)}: ${e.message}`); } };
  const clearPartials = () => { for (const f of fs.readdirSync(dir)) if (PARTIAL.test(f)) fs.rmSync(path.join(dir, f), { force: true }); };

  /** Writes and checks one copy under a temporary name. Returns the final name, or null when there is nothing to copy. */
  async function prepare(source, name) {
    const file = path.join(dir, `${name}.partial`);
    if ((await source.backupTo(file)) === false) return null;
    own(file, 0o600);
    await check(file);
    const fd = fs.openSync(file, 'r+');
    try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    return name;
  }
  function publish(name, kind) {
    fs.renameSync(path.join(dir, `${name}.partial`), path.join(dir, name));
    const all = fs.readdirSync(dir).filter((f) => new RegExp(`^${kind}-\\d+\\.db$`).test(f)).sort();
    for (const old of all.slice(0, -KEEP)) fs.rmSync(path.join(dir, old), { force: true });
  }

  async function backup() {
    const stamp = now().toISOString().slice(0, 19).replace(/[-:T]/g, '');
    const info = { at: Math.floor(Date.now() / 1000), ok: true };
    try {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      own(dir, 0o700);
      clearPartials();
      let memoryError = null; let memoryFile = null;
      if (knowledge) memoryFile = await prepare(knowledge, `knowledge-${stamp}.db`).catch((e) => { memoryError = e; return null; });
      const file = await prepare(db, `work-${stamp}.db`);
      publish(file, 'work');
      Object.assign(info, { file, size: fs.statSync(path.join(dir, file)).size, knowledge: null });
      if (memoryFile) { publish(memoryFile, 'knowledge'); info.knowledge = memoryFile; }
      // The work copy is kept, but a backup without the memory is not called a good one.
      if (memoryError) throw new Error(`knowledge.db was not backed up: ${memoryError.message}`);
    } catch (err) {
      Object.assign(info, { ok: false, error: err.message });
      throw err;
    } finally {
      try { clearPartials(); } catch { /* the folder itself could not be made */ }
      await db.setSetting('last_backup', JSON.stringify(info)).catch((e) => log(`Backup: the result was not remembered: ${e.message}`));
    }
    log(`Backup saved: ${info.file}${info.knowledge ? ` + ${info.knowledge}` : ''}`);
    return info;
  }

  let running = null;
  /** One backup at a time: a second request while one runs gets the same result. */
  const run = () => { running ??= backup().finally(() => { running = null; }); return running; };
  return { run };
}

module.exports = { createBackups, check };
