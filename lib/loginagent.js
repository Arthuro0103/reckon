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
// than the changes: the report asks it too.
const defaultExec = (cmd, args) => execFileSync(cmd, args, { stdio: ['ignore', 'ignore', 'pipe'], encoding: 'utf8', timeout: args[0] === 'print' ? 5000 : 30000 });
// Blocks without spinning the CPU.
const defaultSleep = (ms) => { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); };

const said = (e) => String((e && (String(e.stderr || '').trim() || e.message)) || e).slice(0, 400);
const NOT_MAC = 'The login agent is macOS only (launchd). Nothing was written.';
const NO_UID = 'There is no user id to name the launchd domain with. Nothing was written.';
const isUid = (uid) => Number.isInteger(uid) && uid >= 0;

// true: launchd has the agent loaded. false: it answered that it has not. null: it could not be asked.
function loaded({ uid, exec = defaultExec }) {
  if (!isUid(uid)) return null;
  try { exec('launchctl', ['print', `gui/${uid}/${LABEL}`]); return true; } catch (e) {
    return e && typeof e.status === 'number' && e.status !== 0 ? false : null;
  }
}

// bootout returns before launchd has let go of the label: up to 5 s for that.
function waitUnloaded({ uid, exec, sleep }) {
  for (let i = 0; i < 25 && loaded({ uid, exec }) === true; i++) sleep(200);
}

function install({ node, script, everyMin, idleMin, home = os.homedir(), uid, exec = defaultExec, sleep = defaultSleep, platform = process.platform }) {
  if (platform !== 'darwin') return { ok: false, error: NOT_MAC };
  if (!isUid(uid)) return { ok: false, error: NO_UID };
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
  waitUnloaded({ uid, exec, sleep });
  let failed = null;
  for (let tries = 0; tries < 3; tries++) {
    if (tries) sleep(1000);
    try { exec('launchctl', ['bootstrap', `gui/${uid}`, file]); failed = null; break; } catch (e) { failed = e; }
  }
  const now = loaded({ uid, exec });
  if (!failed) {
    if (now === false) return { ok: false, error: `launchd accepted the agent but does not list it. The plist stays at ${file}: the agent should start at the next login.` };
    return { ok: true, plist: file };
  }
  const why = `launchctl bootstrap failed: ${said(failed)}.`;
  if (now === true) {
    return { ok: false, error: `${why} The old agent is still running with the old settings. The new ones apply at the next login; \`reckon archive --uninstall\` followed by \`reckon archive --install\` applies them now.` };
  }
  // A plist left behind would start at the next login without anybody knowing.
  let left = 'The plist was removed, so nothing starts at login.';
  try { fs.rmSync(file, { force: true }); } catch { left = `The plist could not be removed either: remove ${file}, or it starts at the next login.`; }
  return { ok: false, error: `${why} ${left}` };
}

function uninstall({ home = os.homedir(), uid, exec = defaultExec, sleep = defaultSleep, platform = process.platform }) {
  if (platform !== 'darwin') return { ok: false, error: NOT_MAC };
  if (!isUid(uid)) return { ok: false, error: NO_UID };
  try { exec('launchctl', ['bootout', `gui/${uid}/${LABEL}`]); } catch { /* not loaded */ }
  waitUnloaded({ uid, exec, sleep });
  const file = plistPath(home);
  let removed = true;
  try { fs.unlinkSync(file); } catch (e) {
    if (e.code !== 'ENOENT') return { ok: false, removed: false, error: `Could not remove ${file}: ${e.message}` };
    removed = false;
  }
  if (loaded({ uid, exec }) === true) {
    return { ok: false, removed, error: `Nothing starts at the next login, but launchd still has the agent loaded. To stop it, run:\n    launchctl bootout gui/${uid}/${LABEL}` };
  }
  return { ok: true, removed };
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

module.exports = { LABEL, plistPath, logPath, programArgs, plist, loaded, install, uninstall, installed, status };
