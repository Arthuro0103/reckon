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
// ~/Library/LaunchAgents/, and runs two commands: `launchctl bootout` and
// `launchctl bootstrap`, both on reckon's own label. It archives nothing itself.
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

// Throws when the command fails, with what it said on stderr.
const defaultExec = (cmd, args) => execFileSync(cmd, args, { stdio: ['ignore', 'ignore', 'pipe'], encoding: 'utf8', timeout: 30000 });

const said = (e) => String((e && (String(e.stderr || '').trim() || e.message)) || e).slice(0, 400);
const NOT_MAC = 'The login agent is macOS only (launchd). Nothing was written.';

function install({ node, script, everyMin, idleMin, home = os.homedir(), uid, exec = defaultExec, platform = process.platform }) {
  if (platform !== 'darwin') return { ok: false, error: NOT_MAC };
  const file = plistPath(home);
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.mkdirSync(path.dirname(logPath(home)), { recursive: true });
    fs.writeFileSync(file, plist({ node, script, everyMin, idleMin, home }));
  } catch (e) { return { ok: false, error: `Could not write ${file}: ${e.message}` }; }
  // An older agent under the same label has to go first. None loaded is the usual case.
  try { exec('launchctl', ['bootout', `gui/${uid}/${LABEL}`]); } catch { /* nothing to replace */ }
  try { exec('launchctl', ['bootstrap', `gui/${uid}`, file]); } catch (e) {
    // A plist left behind would start at the next login without anybody knowing.
    let left = 'The plist was removed, so nothing starts at login.';
    try { fs.rmSync(file, { force: true }); } catch { left = `The plist could not be removed either: remove ${file}, or it starts at the next login.`; }
    return { ok: false, error: `launchctl bootstrap failed: ${said(e)}. ${left}` };
  }
  return { ok: true, plist: file };
}

function uninstall({ home = os.homedir(), uid, exec = defaultExec, platform = process.platform }) {
  if (platform !== 'darwin') return { ok: false, error: NOT_MAC };
  try { exec('launchctl', ['bootout', `gui/${uid}/${LABEL}`]); } catch { /* not loaded */ }
  const file = plistPath(home);
  try { fs.unlinkSync(file); } catch (e) {
    if (e.code === 'ENOENT') return { ok: true, removed: false };
    return { ok: false, error: `Could not remove ${file}: ${e.message}` };
  }
  return { ok: true, removed: true };
}

const installed = (home = os.homedir()) => fs.existsSync(plistPath(home));

module.exports = { LABEL, plistPath, logPath, programArgs, plist, install, uninstall, installed };
