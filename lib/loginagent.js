'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

// ---------------------------------------------------------------------------
// The login agent: a macOS LaunchAgent that runs `reckon archive --every <min>`
// at login (owner, 2026-11-27). Only `reckon archive --install` writes it and
// only `reckon archive --uninstall` removes it; nothing else requires this file.
//
// It writes one file outside ~/.cache/reckon/, the plist in
// ~/Library/LaunchAgents/, and runs three launchctl commands, all on reckon's own
// label: `bootout` and `bootstrap`, which change it, and `print`, which only asks
// whether it is loaded. It archives nothing itself.
//
// A result says what was measured: launchd is asked after every change.
//
// No EnvironmentVariables in the plist: launchd gives PATH=/usr/bin:/bin:/usr/sbin:/sbin,
// which holds every command the archiver calls (sh, ps, tail, launchctl, lsof, kill).
// ---------------------------------------------------------------------------

const LABEL = 'com.reckon.archive';

// ExitTimeOut: the seconds launchd waits after its SIGTERM before it sends SIGKILL (a bootout, a
// logout). Without the key, `launchctl print` showed "exit timeout = 5" on the owner's Mac
// (2026-11-27). On SIGTERM the archiver signals no further session and waits for the one in flight
// (lib/archiveloop.js stop()). In lib/act.js, for archive-ai-session, that one takes:
//   execute, `kill -TERM <pid>`: its timeoutMs, 10 s
//   settle: settleProcesses for 5 s, then the 250 ms sleep and one more process list started
//     before the end; the darwin processList gives its ps a 15 s timeout (and launchctl list,
//     run beside it, 6 s): 5 + 0.25 + 15 = 20.25 s
//   the actions.log line and the printed line: written at once, no command
// 10 + 20.25 = 30.25 s, rounded up to 35 s. A check that was in progress is not waited for.
const EXIT_TIMEOUT_S = 35;
// What waitUnloaded gives launchd to let the agent go: longer than EXIT_TIMEOUT_S, after which
// launchd kills it.
const UNLOAD_WAIT_S = EXIT_TIMEOUT_S + 5;
const UNLOAD_STEP_MS = 200;

const plistPath = (home) => path.join(home, 'Library', 'LaunchAgents', `${LABEL}.plist`);
const logPath = (home) => path.join(home, '.cache', 'reckon', 'archive.launchd.log');

const xml = (v) => String(v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const programArgs = ({ node, script, everyMin, idleMin }) => [node, script, 'archive', '--every', String(everyMin), '--idle', String(idleMin)];

function plist({ node, script, everyMin, idleMin, home }) {
  const log = xml(logPath(home));
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${LABEL}</string>
  <key>ProgramArguments</key>
  <array>
${programArgs({ node, script, everyMin, idleMin }).map((a) => `    <string>${xml(a)}</string>`).join('\n')}
  </array>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>ThrottleInterval</key>
  <integer>300</integer>
  <key>ExitTimeOut</key>
  <integer>${EXIT_TIMEOUT_S}</integer>
  <key>ProcessType</key>
  <string>Background</string>
  <key>StandardOutPath</key>
  <string>${log}</string>
  <key>StandardErrorPath</key>
  <string>${log}</string>
</dict>
</plist>
`;
}

// Throws when the command fails, with what it said on stderr. The question gets less time
// than the changes: the report asks it too. bootout gets more than EXIT_TIMEOUT_S, in case it
// waits for the job to exit: nobody measured whether it does.
const execTimeoutMs = (args) => (args[0] === 'print' ? 5000 : args[0] === 'bootout' ? (EXIT_TIMEOUT_S + 5) * 1000 : 30000);
const defaultExec = (cmd, args) => execFileSync(cmd, args, { stdio: ['ignore', 'ignore', 'pipe'], encoding: 'utf8', timeout: execTimeoutMs(args) });
// Blocks without spinning the CPU.
const defaultSleep = (ms) => { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); };

const said = (e) => String((e && (String(e.stderr || '').trim() || e.message)) || e).slice(0, 400);
const NOT_MAC = 'The login agent is macOS only (launchd). Nothing was written.';
const NO_UID = 'There is no user id to name the launchd domain with. Nothing was written.';
const ROOT_UID = 'The login agent belongs to the user who logs in, and this is uid 0 (root). Run the same command as your own user, without sudo. Nothing was written.';
// What follows every promise of "at the next login": a plist on disk is not the last word.
const UNLESS_OFF = 'unless it is turned off under Login Items in System Settings or with launchctl disable';
// uid 0 is not a user who logs in: no agent of this kind is asked about, written or removed for it.
const isUid = (uid) => Number.isInteger(uid) && uid > 0;

// Why install and uninstall will not start, or null. `untouched`: nothing was written and launchd
// was not asked anything.
function refusal(platform, uid) {
  const error = platform !== 'darwin' ? NOT_MAC : uid === 0 ? ROOT_UID : isUid(uid) ? null : NO_UID;
  return error && { ok: false, untouched: true, error };
}

// true: launchd has the agent loaded. false: it answered that it has not. null: it could not be asked.
function loaded({ uid, exec = defaultExec }) {
  if (!isUid(uid)) return null;
  try { exec('launchctl', ['print', `gui/${uid}/${LABEL}`]); return true; } catch (e) {
    return e && typeof e.status === 'number' && e.status !== 0 ? false : null;
  }
}

// bootout returns before launchd has let go of the label, and an agent in the middle of a pass
// settles the session it already signalled first; launchd kills it after EXIT_TIMEOUT_S. This asks
// again every UNLOAD_STEP_MS, for UNLOAD_WAIT_S of sleeps in all. Answers what loaded() said last.
function waitUnloaded({ uid, exec, sleep }) {
  let now = loaded({ uid, exec });
  for (let i = 0; i < (UNLOAD_WAIT_S * 1000) / UNLOAD_STEP_MS && now === true; i++) { sleep(UNLOAD_STEP_MS); now = loaded({ uid, exec }); }
  return now;
}

function install({ node, script, everyMin, idleMin, home = os.homedir(), uid, exec = defaultExec, sleep = defaultSleep, platform = process.platform }) {
  const refused = refusal(platform, uid);
  if (refused) return refused;
  const file = plistPath(home);
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.mkdirSync(path.dirname(logPath(home)), { recursive: true });
    fs.writeFileSync(file, plist({ node, script, everyMin, idleMin, home }), { mode: 0o644 });
    // The umask, or an older file, could leave another mode.
    fs.chmodSync(file, 0o644);
  } catch (e) { return { ok: false, error: `Could not write ${file}: ${e.message}` }; }
  // An older agent under the same label has to go first. None loaded is the usual case.
  try { exec('launchctl', ['bootout', `gui/${uid}/${LABEL}`]); } catch { /* nothing to replace */ }
  const before = waitUnloaded({ uid, exec, sleep });
  if (before === true) {
    return { ok: false, error: `The old agent is still running with the old settings: it did not stop in ${UNLOAD_WAIT_S} s. The plist at ${file} has the new ones, which apply at the next login, ${UNLESS_OFF}. To apply them now, run \`reckon archive --install\` again.` };
  }
  let failed = null, now = null;
  for (let tries = 0; tries < 3; tries++) {
    if (tries) sleep(1000);
    try { exec('launchctl', ['bootstrap', `gui/${uid}`, file]); } catch (e) {
      failed = failed || e;
      now = loaded({ uid, exec });
      if (now !== true) continue;
      // Loaded after a failed try: it is the new agent only if the old one was seen gone before.
      if (before === false) return { ok: true, plist: file, loaded: true };
      return { ok: false, error: `launchctl bootstrap failed: ${said(failed)}. launchd has an agent loaded with this label, but it could not be asked before whether the old one stopped, so it may be the old one, with the old settings. The plist at ${file} has the new ones: run \`reckon archive --install\` again to apply them.` };
    }
    now = loaded({ uid, exec });
    if (now === false) return { ok: false, error: `launchd accepted the agent but does not list it. The plist stays at ${file}: the agent should start at the next login, ${UNLESS_OFF}.` };
    return { ok: true, plist: file, loaded: now };
  }
  // A plist left behind would start at the next login without anybody knowing.
  let left = 'The plist was removed, so nothing starts at login.';
  try { fs.rmSync(file, { force: true }); } catch { left = `The plist could not be removed either: remove ${file}, or it starts at the next login, ${UNLESS_OFF}.`; }
  if (now === null) left += ` launchd could not be asked whether an agent is loaded. If one is, this stops it:\n    launchctl bootout gui/${uid}/${LABEL}`;
  return { ok: false, error: `launchctl bootstrap failed: ${said(failed)}. ${left}` };
}

// `was` and `now` are what loaded() answered before the bootout and after it; `stopped` is true only
// when both were answered and the agent went from loaded to not loaded.
function uninstall({ home = os.homedir(), uid, exec = defaultExec, sleep = defaultSleep, platform = process.platform }) {
  const refused = refusal(platform, uid);
  if (refused) return { ...refused, removed: false, stopped: false, was: null, now: null };
  const was = loaded({ uid, exec });
  try { exec('launchctl', ['bootout', `gui/${uid}/${LABEL}`]); } catch { /* not loaded */ }
  const now = waitUnloaded({ uid, exec, sleep });
  const stopped = was === true && now === false;
  const how = `this stops it:\n    launchctl bootout gui/${uid}/${LABEL}`;
  const file = plistPath(home);
  let removed = true;
  try { fs.unlinkSync(file); } catch (e) {
    if (e.code !== 'ENOENT') {
      let error = `Could not remove ${file}: ${e.message}. The file stayed.`;
      error += stopped ? ` The agent was stopped, but it comes back at the next login while the file exists, ${UNLESS_OFF}.`
        : ` While the file exists the agent starts at the next login, ${UNLESS_OFF}.`;
      if (now === true) error += ` launchd still has the agent loaded: ${how}`;
      if (now === null) error += ` launchd could not be asked whether the agent is loaded. If it is, ${how}`;
      return { ok: false, removed: false, stopped, was, now, error };
    }
    removed = false;
  }
  if (now === true) {
    return { ok: false, removed, stopped: false, was, now, error: `Nothing starts at the next login, but launchd still has the agent loaded. To stop it, run:\n    launchctl bootout gui/${uid}/${LABEL}` };
  }
  return { ok: true, removed, stopped, was, now };
}

const installed = (home = os.homedir()) => fs.existsSync(plistPath(home));

const unxml = (v) => v.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');

// What the report prints: the plist on disk, the two paths pinned in it, and what launchd says.
// The plist is the one written above, so its first two program arguments are Node and the script.
function status({ home = os.homedir(), uid, exec = defaultExec } = {}) {
  const file = plistPath(home);
  let text = '', present = true;
  try { text = fs.readFileSync(file, 'utf8'); } catch (e) { present = e.code !== 'ENOENT'; }
  const array = text.match(/<key>ProgramArguments<\/key>\s*<array>([\s\S]*?)<\/array>/);
  const args = array ? [...array[1].matchAll(/<string>([^<]*)<\/string>/g)].map((m) => unxml(m[1])) : [];
  const [node = null, script = null] = args.length >= 2 ? args : [];
  const nodeExists = !!node && fs.existsSync(node);
  const scriptExists = !!script && fs.existsSync(script);
  return { plist: present, file, node, script, nodeExists, scriptExists,
    broken: present && !(nodeExists && scriptExists), loaded: loaded({ uid, exec }) };
}

module.exports = { LABEL, EXIT_TIMEOUT_S, UNLOAD_WAIT_S, UNLESS_OFF, plistPath, logPath, programArgs, plist, loaded, refusal, install, uninstall, installed, status };
