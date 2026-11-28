'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const archive = require('./archive');

// ---------------------------------------------------------------------------
// The archiving loop, shared by `reckon archive --every <min>` and by
// `reckon watch --pet` (owner, 2026-11-24: while the pet is on, the archiver is
// on, at the default 15 minutes). It judges through lib/archive.js and stops
// through lib/act.js archiveIdle(); this file signals nothing itself.
//
//   - One archiving loop at a time, among reckon processes of this version. The lock is
//     ~/.cache/reckon/archive.pid, holding just the pid. Another process's pid holds the lock while
//     that process is alive and its command line cannot be read or has a word named reckon or
//     reckon-<something> (its folder and a trailing .exe aside) followed later by the word archive
//     or watch. A pid of this very process holds it only when this process took it, and a pid of 1
//     or less never holds it. A lock left by anything else is taken over; that takes about a
//     quarter of a second, half a second when the file is empty. Before every pass a loop reads
//     the file. When the file is missing or names something else, the loop takes the lock again by
//     the same rule; when it cannot (another archiver holds it, or the file cannot be read or
//     written), it stops. When the read fails for another reason (no file descriptors, an I/O
//     error, no permission, the folder replaced by a file), the loop keeps its lock and runs the
//     pass.
//     Limits, each rare: (a) two loops can run at once, and their passes can overlap, until the
//     next pass at which the one that lost the file can read it: when a process is frozen for more
//     than 250 ms while taking the lock, or when the file is removed (by hand, or by a cache
//     cleaner) while a loop runs or a lock is being taken; (b) a reckon older than this version
//     neither checks nor stops, so the login service, reckon watch --pet and any reckon archive
//     --every loop must be stopped before upgrading; (c) a start that lands while the holder is
//     exiting is refused; (d) while the pid in the file belongs to a live process whose command
//     line cannot be read, nobody takes the lock; (e) a lock file that cannot be read is never
//     taken, and one that stays unreadable must be removed by hand; (f) a reckon started under a
//     name the rule above does not recognise is not an archiver for the lock: any start takes its
//     lock over, and two such loops take the lock from each other at every pass and both keep
//     running.
//   - a pass whose timer fires more than a minute after it was due (the machine slept, say)
//     judges nothing that time: after a sleep every conversation looks old by the wall clock.
//     The next pass is due everyMs after the end of a pass, so a long pass makes no pass late;
//   - stop() tells a pass in progress to signal no further session and waits for it, so a session
//     already signalled still gets its log line, and with it the command that resumes it.
// ---------------------------------------------------------------------------

const lockFile = (home) => path.join(home, '.cache', 'reckon', 'archive.pid');
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };

// The command line of a live process, or null when it cannot be read. Read-only.
// -ww: the whole line, however wide the terminal or COLUMNS say the output is.
function commandLine(pid) {
  if (process.platform === 'win32') return null;
  try {
    const out = execFileSync('ps', ['-ww', '-o', 'command=', '-p', String(pid)], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 2000 });
    return out.trim() || null;
  } catch { return null; }
}

// `reckon archive` or `reckon watch`, however Node was started, or a packaged executable
// (reckon-macos-arm64, reckon-macos-x64, reckon-windows-x64.exe). A path with a space in it still
// splits into a last token whose basename is `reckon`.
const isReckon = (w) => /^reckon(-.+)?$/.test(path.basename(w).replace(/\.exe$/i, ''));
function mayArchive(line) {
  const words = line.split(/\s+/);
  const at = words.findIndex(isReckon);
  return at >= 0 && words.slice(at + 1).some((w) => w === 'archive' || w === 'watch');
}

// The lock files this process holds, keyed by real path, each with { token, file } of the takeLock
// call that took it. A lock file with our own pid that this process did not take is a leftover from
// an earlier boot (pids get reused): stale.
const held = new Map();
let exitHooked = false;
// How long a takeover waits before it checks that it won, and how long an empty lock file is given
// to get its pid. A contender frozen longer than this inside a takeover can still overwrite a winner.
const SETTLE_MS = 250;

// Blocks without spinning the CPU.
function blockingSleep(ms) {
  try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); }
  catch { const end = Date.now() + ms; while (Date.now() < end) { /* last resort */ } }
}

// Whether the pid in the lock file still holds it. A command line that cannot be read holds it.
function holds(pid, commandOf, key) {
  if (pid === process.pid) return held.has(key);
  if (!alive(pid)) return false;
  const line = commandOf(pid);
  return line == null || mayArchive(line);
}

// What the path is, not what it says: it changes when the file is replaced, or removed and made
// again, even with the same bytes (an empty file made again is still empty). null when it is gone.
function identity(file) {
  try { const s = fs.lstatSync(file); return `${s.dev}:${s.ino}:${s.size}:${s.mtimeMs}:${s.ctimeMs}`; } catch { return null; }
}

// Atomic create-if-absent that is never empty: write a temp file, then link it into place.
// Returns 'taken', 'exists', or throws on any other error.
function createLock(file, tmp) {
  try {
    fs.writeFileSync(tmp, String(process.pid));
    try {
      fs.linkSync(tmp, file);
      return 'taken';
    } catch (e) {
      if (e.code === 'EEXIST') return 'exists';
      // Any other answer means no hard links here (EPERM, ENOTSUP, ENOSYS; EISDIR from FAT on
      // win32). A real problem with the folder shows up again in the open below.
    }
  } finally { try { fs.unlinkSync(tmp); } catch { /* gone */ } }
  // No hard links: open "wx", then write. The file is empty for a moment; a takeover gives an empty
  // file SETTLE_MS to get its pid, and this checks that the file written is still the one in place.
  let fd;
  try { fd = fs.openSync(file, 'wx'); } catch (e) { if (e.code === 'EEXIST') return 'exists'; throw e; }
  let mine;
  try { fs.writeSync(fd, String(process.pid)); mine = fs.fstatSync(fd); } finally { fs.closeSync(fd); }
  let now = null;
  try { now = fs.lstatSync(file); } catch { /* replaced and gone */ }
  return now && now.dev === mine.dev && now.ino === mine.ino ? 'taken' : 'exists';
}

// The real path of the lock file, so two spellings of one home are the same lock. The native
// realpath also gives the letter case on disk (case-insensitive APFS); the JS one is the fallback.
function keyOf(file) {
  for (const real of [fs.realpathSync.native, fs.realpathSync]) {
    try { return path.join(real(path.dirname(file)), path.basename(file)); } catch { /* next */ }
  }
  return file;
}

function takeLock(home = os.homedir(), { commandOf = commandLine, sleep = blockingSleep } = {}) {
  const file = lockFile(home);
  const tmp = `${file}.${process.pid}.tmp`;
  const me = String(process.pid);
  // { raw } or { code }
  const readLock = () => { try { return { raw: fs.readFileSync(file, 'utf8') }; } catch (e) { return { code: e.code }; } };
  try { fs.mkdirSync(path.dirname(file), { recursive: true }); } catch (e) { return { error: `Could not create ${path.dirname(file)}: ${e.message}` }; }
  const key = keyOf(file);
  const taken = () => {
    const token = {};
    held.set(key, { token, file });
    if (!exitHooked) { exitHooked = true; process.on('exit', releaseAll); }
    return { ok: true, release: () => releaseFile(key, token) };
  };
  for (let tries = 0; tries < 4; tries++) {
    let made;
    try { made = createLock(file, tmp); } catch (e) { return { error: `Could not create ${file}: ${e.message}` }; }
    if (made === 'taken') return taken();
    const was = identity(file);
    const first = readLock();
    if (first.raw == null) {
      if (first.code === 'ENOENT') continue; // removed meanwhile: try again
      // There but unreadable (no permission, a folder, ...): nobody can say who holds it.
      return { error: `${file} is there but cannot be read: ${first.code} (if no session archiver runs, remove it)` };
    }
    const raw = first.raw;
    const old = Number(raw.trim());
    if (raw.trim() !== '' && Number.isInteger(old) && old > 1 && holds(old, commandOf, key)) {
      return { error: `the session archiver already runs in pid ${old} (if it does not, remove ${file})`, pid: old };
    }
    // Stale. An empty file may be a lock still being created (open "wx" then write, in older reckons
    // and in the fallback above): its writer gets SETTLE_MS to put its pid in.
    if (raw.trim() === '') sleep(SETTLE_MS);
    // The temp file is written first, so that only one rename stands between the re-read and the
    // replacement.
    try { fs.writeFileSync(tmp, me); } catch (e) {
      try { fs.unlinkSync(tmp); } catch { /* gone */ }
      return { error: `Could not create ${tmp}: ${e.message}` };
    }
    // Replace the file only while it is the very file judged: same bytes and same identity.
    // Somebody may have changed it while we judged (ps is slow).
    if (readLock().raw !== raw || identity(file) !== was) {
      try { fs.unlinkSync(tmp); } catch { /* gone */ }
      continue;
    }
    try {
      fs.renameSync(tmp, file);
    } catch (e) {
      try { fs.unlinkSync(tmp); } catch { /* gone */ }
      continue;
    }
    // Another process that judged the same stale lock in the same instant replaces it too: the last
    // rename wins, and the others judge the winner on their next turn.
    sleep(SETTLE_MS);
    const after = readLock().raw;
    if (after != null && after.trim() === me) return taken();
  }
  return { error: `Could not take ${file} (if no session archiver runs, remove it).` };
}

// The pid that holds the lock now, by the same rule as takeLock, or null. Never writes.
function holder(home = os.homedir(), { commandOf = commandLine } = {}) {
  const file = lockFile(home);
  let raw;
  try { raw = fs.readFileSync(file, 'utf8'); } catch { return null; }
  const pid = Number(raw.trim());
  if (raw.trim() === '' || !Number.isInteger(pid) || pid <= 1) return null;
  return holds(pid, commandOf, keyOf(file)) ? pid : null;
}

// What `reckon archive --install` reports about the lock. Never writes.
//   { file, unreadable: code } the file is there (lstat answers) but cannot be read: takeLock
//                              refuses such a file, so no loop takes this lock while it stays so.
//   { file, unreadable: code, unseen: true }  the read failed, and lstat failed with code, which is
//                              not ENOENT (a folder on the path that cannot be searched, say):
//                              whether the file is there is not known.
//   { file, pid, unread }      pid holds the lock by the same rule as holder(), or null; unread is
//                              true when it holds it only because its command line could not be read.
function lockState(home = os.homedir(), { commandOf = commandLine } = {}) {
  const file = lockFile(home);
  let raw;
  try { raw = fs.readFileSync(file, 'utf8'); } catch (e) {
    try { fs.lstatSync(file); } catch (e2) {
      if (e2.code === 'ENOENT') return { file, pid: null, unread: false };
      return { file, unreadable: e2.code || String(e2.message || e2), unseen: true };
    }
    return { file, unreadable: e.code || String(e.message || e) };
  }
  const pid = Number(raw.trim());
  if (raw.trim() === '' || !Number.isInteger(pid) || pid <= 1) return { file, pid: null, unread: false };
  let asked = false, line = null;
  const ask = (p) => { asked = true; line = commandOf(p); return line; };
  const holdsIt = holds(pid, ask, keyOf(file));
  return { file, pid: holdsIt ? pid : null, unread: holdsIt && asked && line == null };
}

// Removes the file only when this very lock still holds it and the file still holds our pid.
function releaseFile(key, token) {
  const h = held.get(key);
  if (!h || h.token !== token) return;
  held.delete(key);
  const file = h.file;
  try { if (fs.readFileSync(file, 'utf8').trim() === String(process.pid)) fs.unlinkSync(file); } catch { /* gone */ }
}
function releaseAll() { for (const [key, h] of [...held]) releaseFile(key, h.token); }

// start({ act, idleS, everyMs, onResult, onNote, home, commandOf, sleep, now }) -> { stop(): Promise } or { error }
function start({ act, idleS = archive.DEFAULT_IDLE_S, everyMs = 5 * 60000, onResult = () => {}, onNote = () => {}, home, commandOf, sleep, now = Date.now } = {}) {
  if (!act || typeof act.archiveIdle !== 'function') return { error: 'no action engine' };
  // stop() aborts it: a pass in progress then signals no further session (lib/act.js archiveIdle).
  const stopAsked = new AbortController();
  const engine = act;
  act = { archiveIdle: (o) => engine.archiveIdle({ ...o, signal: stopAsked.signal }) };
  let lock = takeLock(home, { commandOf, sleep });
  if (lock.error) return lock;
  const file = lockFile(home === undefined ? os.homedir() : home);
  // 'yes', 'no' (gone, or names something else), or null when the file cannot be read now (out of
  // file descriptors, an I/O error, no permission): then nobody can say, and the loop keeps its lock.
  const mine = () => {
    try { return fs.readFileSync(file, 'utf8').trim() === String(process.pid) ? 'yes' : 'no'; }
    catch (e) { return e.code === 'ENOENT' ? 'no' : null; }
  };
  // due: when the timer of the next pass should fire; null before the first pass.
  let stopped = false, timer = null, pass = null, due = null;
  // lateMs: how long after it was due the timer of this pass fired.
  const once = async (lateMs) => {
    if (lateMs > 60000) { onNote(`this pass came ${Math.round(lateMs / 1000)} s after it was due, as after a sleep. Nothing judged this time; next pass in ${Math.round(everyMs / 60000)} min.`); return; }
    const r = await act.archiveIdle({ idleS, run: true }).catch((e) => ({ ok: false, refused: String(e && e.message || e) }));
    onResult(r);
  };
  const loop = async () => {
    if (stopped) return;
    const lateMs = due == null ? 0 : now() - due;
    // Two loops can still both have taken the lock (a contender frozen in its takeover, the file
    // removed by hand). Before each pass the file must still name this loop: if it is gone or names
    // something else, take the lock again, or stop when that cannot be done.
    if (mine() === 'no') {
      lock.release(); // forgets the lock; the file does not hold our pid, so nothing is removed
      const again = takeLock(home, { commandOf, sleep });
      if (again.error) {
        stopped = true;
        onNote(again.pid ? `another session archiver holds the lock now (pid ${again.pid}); this one stops.` : `this archiver lost its lock and could not take it again (${again.error.replace(/\.$/, '')}); it stops.`);
        return;
      }
      lock = again;
      onNote('the lock file no longer named this archiver; it took the lock again.');
    }
    pass = once(lateMs);
    try { await pass; } catch { /* reported by once */ }
    pass = null;
    if (!stopped) { due = now() + everyMs; timer = setTimeout(loop, everyMs); }
  };
  loop();
  return {
    ok: true,
    // A pass in progress is told to signal no further session, then waited for: the session it
    // already signalled is settled and logged, and onResult gets the pass's result.
    async stop() {
      stopped = true;
      stopAsked.abort();
      if (timer) clearTimeout(timer);
      if (pass) await pass.catch(() => {});
      lock.release();
    },
  };
}

module.exports = { start, takeLock, holder, lockState, lockFile };
