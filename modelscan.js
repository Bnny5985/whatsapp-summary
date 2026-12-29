// Looks for model files (*.gguf) on the fixed disks of this computer, or in a folder the user chose.
// Only folder listings are read here: no file is opened, nothing is written, copied, moved or downloaded. System folders, private
// application data, hidden folders and links to other places are not entered. A search has limits and can be cancelled at any time.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');

const LIMITS = { maxDirs: 400000, maxDepth: 16, maxFiles: 1000, timeMs: 10 * 60 * 1000 };
// Skipped at the top of a disk / anywhere. Models do not live there, and other programs' private data does.
const SKIP_TOP = new Set(['windows', 'windows.old', 'program files', 'program files (x86)', 'programdata', 'recovery', 'boot', 'perflogs', 'msocache', 'config.msi', 'system', 'library']);
const SKIP_ANY = new Set(['$recycle.bin', 'system volume information', 'appdata', 'node_modules', 'windowsapps', 'my drive', 'shared drives']);
const CLOUD = /^(onedrive|dropbox|google ?drive|icloud ?drive)/i; // opening a file there may download it
const HIDDEN_OK = new Set(['.lmstudio', '.ollama', '.cache']);    // hidden folders where model programs keep their files

const same = (p, platform = process.platform) => (platform === 'linux' ? path.resolve(p) : path.resolve(p).toLowerCase());
const skipName = (name, depth) => {
  const n = name.toLowerCase();
  return SKIP_ANY.has(n) || (depth === 0 && SKIP_TOP.has(n)) || (n.startsWith('.') && !HIDDEN_OK.has(n)) || CLOUD.test(n);
};

/**
 * -> { files: [full path], stores: [{ kind, path }], dirs, denied, skipped, stopped }
 * stopped: null = reached the end of its scope, else 'cancelled' | 'time' | 'limit'. That is never "the whole computer": `skipped`
 * folders are left out on purpose, and `denied` ones could not be opened.
 * stores: folders of Ollama and Hugging Face, whose model files have no .gguf name or are links (read by localmodels.js).
 * `skip`: folders that are never entered (the app's own data). onProgress({ root, dirs, found }) after every folder.
 */
async function scanForModels({ roots, skip = [], signal = null, limits = {}, onProgress = () => {} }) {
  const max = { ...LIMITS, ...limits };
  const until = Date.now() + max.timeMs;
  const never = new Set(skip.map((p) => same(p)));
  const seen = new Set();
  const files = []; const stores = [];
  let dirs = 0; let denied = 0; let skipped = 0;
  const result = (stopped) => ({ files, stores, dirs, denied, skipped, stopped });
  for (const root of roots) {
    const queue = [[path.resolve(root), 0]];
    for (let i = 0; i < queue.length; i++) {
      if (signal?.aborted) return result('cancelled');
      if (Date.now() > until) return result('time');
      if (dirs >= max.maxDirs || files.length >= max.maxFiles) return result('limit');
      const [dir, depth] = queue[i];
      queue[i] = null; // let go of folders that are done
      if (seen.has(same(dir)) || never.has(same(dir))) continue;
      seen.add(same(dir));
      dirs += 1;
      let entries = [];
      try { entries = await fs.promises.readdir(dir, { withFileTypes: true }); } catch { denied += 1; /* no permission, or gone */ }
      const folders = entries.filter((e) => e.isDirectory()).map((e) => e.name);
      if (folders.includes('manifests') && folders.includes('blobs')) { stores.push({ kind: 'ollama', path: dir }); onProgress({ root, dirs, found: files.length }); continue; }
      const hub = folders.some((n) => /^models--.+--/.test(n));
      if (hub) stores.push({ kind: 'hf', path: dir });
      for (const e of entries) {
        // A link or junction (reparse point) is neither a file nor a folder here, so it is never followed.
        if (e.isFile() && /\.gguf$/i.test(e.name)) files.push(path.join(dir, e.name));
        else if (e.isDirectory() && !(hub && /^(models|datasets|spaces)--/.test(e.name))) {
          if (depth < max.maxDepth && !skipName(e.name, depth)) queue.push([path.join(dir, e.name), depth + 1]); else skipped += 1;
        }
      }
      onProgress({ root, dirs, found: files.length });
    }
  }
  return result(null);
}

/** Answer of Win32_LogicalDisk -> ["C:\\", "F:\\"]. Type 3 = fixed disk; network (4) and removable (2) ones are left out. */
function parseDrives(text) {
  let list;
  try { list = [].concat(JSON.parse(text || '[]')); } catch { return []; }
  return list.filter((d) => d?.DriveType === 3 && /^[A-Z]:$/i.test(d.DeviceID || '') && !CLOUD.test(d.VolumeName || '')).map((d) => `${d.DeviceID.toUpperCase()}\\`);
}
/** Where a search of the whole computer starts: every fixed disk on Windows, the home folder elsewhere. */
async function fixedDrives({ platform = process.platform } = {}) {
  if (platform !== 'win32') return [os.homedir()];
  const ps = 'Get-CimInstance Win32_LogicalDisk -Filter "DriveType=3" | Select-Object DeviceID,DriveType,VolumeName | ConvertTo-Json -Compress';
  const out = await new Promise((resolve) => execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], { timeout: 15000, windowsHide: true }, (e, so) => resolve(e ? '' : so)));
  const found = parseDrives(out);
  return found.length ? found : [`${process.env.SystemDrive || 'C:'}\\`];
}

/** Model folders of known programs inside AppData, which a search does not enter otherwise. Only those that exist. */
function programFolders({ env = process.env, platform = process.platform } = {}) {
  if (platform !== 'win32') return [];
  const at = (base, ...p) => (base && path.isAbsolute(base) ? path.join(base, ...p) : null);
  return [at(env.APPDATA, 'Jan', 'data'), at(env.LOCALAPPDATA, 'nomic.ai', 'GPT4All'), at(env.LOCALAPPDATA, 'llama.cpp')]
    .filter((d) => { try { return d && fs.lstatSync(d).isDirectory(); } catch { return false; } });
}

/** A folder the user typed -> its real full path. Throws, in words for the user, when it may not be searched. */
function checkFolder(input, { drives, platform = process.platform }) {
  const text = String(input || '').trim().replace(/^"(.*)"$/, '$1');
  if (!text || text.length > 400 || text.includes('\0')) throw new Error('חסר נתיב של תיקייה');
  if (/^[\\/]{2}/.test(text)) throw new Error('אפשר לחפש רק בכוננים של המחשב הזה, לא ברשת');
  if (!path.isAbsolute(text) || (platform === 'win32' && !/^[a-z]:[\\/]/i.test(text))) throw new Error('צריך נתיב מלא, למשל F:\\models');
  let real;
  try { real = fs.realpathSync.native(text); if (!fs.statSync(real).isDirectory()) throw new Error('not a folder'); } catch { throw new Error('התיקייה לא נמצאה במחשב'); }
  // The real place counts: a mapped network drive or a link out of the disk ends here.
  if (!drives.some((d) => same(real, platform).startsWith(same(d, platform)))) throw new Error('אפשר לחפש רק בכונן קבוע של המחשב הזה');
  const top = real.slice(path.parse(real).root.length).split(/[\\/]/)[0].toLowerCase();
  if (['windows', '$recycle.bin', 'system volume information', 'recovery'].includes(top)) throw new Error('זו תיקיית מערכת');
  return real;
}

module.exports = { scanForModels, fixedDrives, parseDrives, programFolders, checkFolder, LIMITS };
