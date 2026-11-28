'use strict';
// `reckon archive`: idle Claude Code sessions, judged by lib/archive.js and stopped by lib/act.js.
//
//   reckon archive                 report only: every live session and why it would or would not be archived
//   reckon archive --run           archive the idle ones once, then exit
//   reckon archive --every 5       archive the idle ones now and every 5 minutes, until ctrl+c, or
//                                  until it loses its lock and cannot take it back (lib/archiveloop.js)
//   reckon archive --list          the sessions archived so far, each with the command that resumes it
//   reckon archive --install       macOS: a login agent that runs --every 5 at every login, unless it is
//                                  turned off, and now if launchd loads it; it archives once it holds the lock
//   reckon archive --uninstall     remove that login agent
//   --idle 15                      minutes without activity before a session counts as idle (5 at least)
//
// This process archives nothing unless --run or --every is given without --install. Writes only
// ~/.cache/reckon/actions.log (through lib/actlog.js), while --every runs ~/.cache/reckon/archive.pid
// and, for a moment while taking that lock, archive.pid.<pid>.tmp beside it (lib/archiveloop.js) and,
// with --install, the plist in ~/Library/LaunchAgents/ and the folder of its log in ~/.cache/reckon/
// (lib/loginagent.js). Run as the login agent, it empties that log,
// ~/.cache/reckon/archive.launchd.log, once it passes 1 MB: at start, and after each pass that is not
// skipped as late.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const act = require('../lib/act');
const actlog = require('../lib/actlog');
const archive = require('../lib/archive');
const archiveloop = require('../lib/archiveloop');
const loginagent = require('../lib/loginagent');

const HELP = `reckon archive                 report only: what would be archived, and why
reckon archive --run           archive the idle Claude Code sessions once
reckon archive --every <min>   archive now and every <min> minutes (until ctrl+c, or until it loses its lock and cannot take it back)
reckon archive --list          sessions archived so far, with the command that resumes each
reckon archive --install       macOS: start the archiver at every login unless it is turned off, and now
                               if launchd loads it; it archives once it holds the lock (--every 5 --idle 15 unless given)
reckon archive --uninstall     remove that login agent
  --idle <min>                 minutes without activity that make a session idle (default 15, at least 5)`;

function parse(argv) {
  const o = { run: false, every: null, list: false, install: false, uninstall: false, idleS: archive.DEFAULT_IDLE_S };
  let idle = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--run') o.run = true;
    else if (a === '--list') o.list = true;
    else if (a === '--install') o.install = true;
    else if (a === '--uninstall') o.uninstall = true;
    else if (a === '--every') {
      const n = Number(argv[++i]);
      if (!(n >= 1 && n <= 120)) return { error: '--every takes minutes, from 1 to 120.' };
      o.every = n;
    } else if (a === '--idle') {
      const s = archive.parseIdle(argv[++i]);
      if (s == null) return { error: `--idle takes minutes, ${archive.IDLE_FLOOR_S / 60} at least.` };
      o.idleS = s;
      idle = true;
    } else if (a === '-h' || a === '--help') o.help = true;
    else return { error: `Unknown option: ${a}` };
  }
  if (o.install) {
    if (o.run || o.list || o.uninstall) return { error: '--install takes only --every and --idle: not --run, --list or --uninstall.' };
    if (o.every == null) o.every = 5;
  } else if (o.uninstall) {
    if (o.run || o.list || o.every != null || idle) return { error: '--uninstall goes alone: not with --run, --every, --idle or --list.' };
  } else if (o.every != null) o.run = true;
  return o;
}

const home = os.homedir();
const short = (p) => (p.startsWith(home + '/') ? '~' + p.slice(home.length) : p);
const stamp = () => new Date().toTimeString().slice(0, 8);

function report(r) {
  const sessions = r.sessions || [];
  if (!sessions.length) { console.log('No live Claude Code session was found in ~/.claude/sessions/.'); return; }
  for (const s of sessions) {
    const head = `${s.archive ? 'IDLE ' : 'keep '} pid ${s.pid}  ${s.mb == null ? '?' : s.mb} MB  ${short(s.cwd)}  (${s.entrypoint || '?'})`;
    console.log(head);
    console.log(`      ${s.archive ? s.proof : s.why}`);
  }
  const idle = sessions.filter((s) => s.archive);
  const mb = idle.reduce((t, s) => t + (s.mb || 0), 0);
  console.log(`\n${idle.length} of ${sessions.length} session(s) idle for ${r.idleS / 60} min or more, about ${mb} MB.`
    + (r.ran ? '' : idle.length ? ' Nothing was done. `reckon archive --run` archives them.' : ''));
}

function results(r) {
  // A stop asked while the sessions were being read (lib/act.js archiveIdle): this line is the pass.
  if (r.notJudged) { console.log(`[${stamp()}] a stop was asked while the sessions were being read: none was judged, and nothing was sent to any session.`); return; }
  for (const x of r.results || []) {
    if (x.refused) console.log(`[${stamp()}] not archived, pid ${x.pid}: ${x.refused}`);
    else if (x.dryRun) console.log(`[${stamp()}] dry run, pid ${x.pid}: would run ${x.argv.join(' ')}`);
    else if (x.ok) console.log(`[${stamp()}] archived pid ${x.pid} (${short(x.cwd)}), ${Math.round((x.freedKB || 0) / 1024)} MB freed. Back with:\n    ${x.resume}`);
    else if (x.exitOk === false) console.log(`[${stamp()}] the stop to pid ${x.pid} failed: ${x.error}`);
    else console.log(`[${stamp()}] pid ${x.pid} is still running after the polite stop. Nothing more was sent.`);
  }
  if (!r.stopped) return;
  // A stop was asked before the pass returned: one line, by how far the pass got.
  const reached = (r.results || []).length, left = r.notReached || 0;
  const line = left && reached ? `the pass stopped on request: ${left} more idle session(s) were not reached, and nothing was sent to them.`
    : left ? `the pass stopped on request before it reached any idle session: ${left} idle session(s) were not reached, and nothing was sent to them.`
      : reached ? 'a stop was asked before the pass ended; it had already reached every idle session, so none was left unreached.'
        : 'a stop was asked before the pass ended; it found no idle session, so none was left unreached.';
  console.log(`[${stamp()}] ${line}`);
}

function list() {
  const rows = actlog.read(500).filter((e) => e.action === 'archive-ai-session' && e.ok && !e.dryRun && e.info);
  if (!rows.length) { console.log('No session has been archived yet.'); return; }
  for (const e of rows) {
    console.log(`${new Date(e.at).toLocaleString()}  ${short(e.info.cwd)}  ${Math.round((e.freedKB || 0) / 1024)} MB`);
    console.log(`    ${e.info.resume}`);
  }
}

const uid = () => process.getuid && process.getuid();

// After a stop: exit 0 once each of stdout and stderr has written everything or failed. On macOS a
// write to a pipe can still be queued when it returns, and process.exit drops what is queued (Node 24
// on Darwin 25.6: 64 KB of a 4 MB write reached the reader). A file is written at once. A pipe whose
// reader is gone (EPIPE) and a terminal that was closed (EIO) fail the write with an 'error' event,
// which ends the wait here instead of the process.
async function exitWhenWritten(streams) {
  await Promise.all(streams.map((s) => new Promise((done) => { s.once('error', done); s.write('', done); })));
  process.exit(0);
}

// Node creates process.stdout and process.stderr when they are first read. On a terminal that was
// closed, a first read after the stop did not return (Node 24 on Darwin 25.6, a pseudo-terminal
// whose other end was closed: the process stayed asleep, 0% CPU). So both are created here, before
// any stop can arrive.
const outputs = () => [process.stdout, process.stderr];

function install(o) {
  const node = process.execPath, script = path.resolve(__dirname, 'reckon');
  const job = { node, script, everyMin: o.every, idleMin: o.idleS / 60 };
  // A refused install reads no lock and runs no ps.
  const refused = loginagent.refusal(process.platform, uid());
  if (refused) { console.error(refused.error); process.exitCode = 1; return; }
  // Who holds the archiver's lock, before and after: the same pid both times held it all along (a
  // loop, or a live process whose command line could not be read), so the new agent waits for it.
  const before = archiveloop.lockState(home);
  const r = loginagent.install({ ...job, home, uid: uid() });
  if (r.untouched) { console.error(r.error); process.exitCode = 1; return; }
  if (!r.ok) {
    // Some failures leave the plist in place, and then "not installed" would be false.
    console.error(`${loginagent.installed(home) ? 'The install did not finish.' : 'Not installed.'} ${r.error}`);
    process.exitCode = 1; return;
  }
  const after = archiveloop.lockState(home);
  const other = before.pid != null && after.pid === before.pid ? after.pid : null;
  // takeLock writes its temporary file in the lock's folder. A folder that is missing is made by
  // takeLock itself, so only another answer is reported.
  let noWrite = null;
  try { fs.accessSync(path.dirname(after.file), fs.constants.W_OK | fs.constants.X_OK); } catch (e) { if (e.code !== 'ENOENT') noWrite = e.code || String(e.message || e); }
  console.log(`Installed ${short(r.plist)}`);
  console.log(`At every login, ${loginagent.UNLESS_OFF}, it runs:\n    ${loginagent.programArgs(job).join(' ')}`);
  console.log(r.loaded ? 'launchd loaded the agent.' : 'launchd accepted the agent, but could not be asked whether it is loaded.');
  if (after.unreadable && after.unseen) {
    // lstat failed too, with another answer than ENOENT: nobody saw the file. takeLock writes its
    // temporary file beside it, through the same folders, so the agent exits at every start. Exit 1,
    // although the agent is installed.
    console.error(`${short(after.file)} cannot be looked up (${after.unreadable}), so whether it is there is not known. The agent creates its lock file through the same folders: it starts no archiving loop while this stays so, and retries every 5 minutes. ${short(path.dirname(after.file))} and every folder above it must be a folder you can open.`);
    process.exitCode = 1;
  } else if (after.unreadable) {
    // takeLock refuses such a file: the agent exits at every start, so nothing is archived until
    // somebody acts. Exit 1, although the agent is installed.
    console.error(`${short(after.file)} is there but cannot be read (${after.unreadable}): the agent starts no archiving loop while it stays so, and retries every 5 minutes. If no session archiver runs, remove that file.`);
    process.exitCode = 1;
  } else if (noWrite) {
    // access(W_OK | X_OK) failed on the lock's folder: takeLock cannot create its file there.
    console.error(`This user cannot create files in ${short(path.dirname(after.file))} (${noWrite}): the agent cannot create its lock file there, so it starts no archiving loop while that stays so, and retries every 5 minutes.`);
    process.exitCode = 1;
  } else if (other && after.unread) console.log(`The lock file ${short(after.file)} names pid ${other}, which is alive; what it runs could not be read. The agent retries every 5 minutes and starts archiving when that process stops.`);
  else if (other) console.log(`An archiving loop already runs in pid ${other}: the agent retries every 5 minutes and starts archiving when that loop stops.`);
  else {
    console.log(`The agent's first pass archives the Claude Code sessions idle for ${job.idleMin} min or more.`);
    console.log('Only one archiving loop runs at a time: while another one does, this one retries every 5 minutes.');
  }
  console.log(`Pinned in the plist:\n    Node:   ${node}\n    reckon: ${script}`);
  console.log('If either one moves, run `reckon archive --install` again.');
  if (script.includes('/_npx/')) console.log('Warning: this reckon runs from the npx cache (/_npx/), which can be deleted at any time. Install reckon in a folder that stays, then run --install from there.');
  console.log(`Log: ${short(loginagent.logPath(home))}`);
  console.log('`reckon archive --uninstall` removes it.');
}

// A successful uninstall, by what was removed and what launchd answered before (was) and after (now).
function uninstallSays(r) {
  const gone = `Removed ${short(loginagent.plistPath(home))}`;
  const unasked = `launchd could not be asked whether the agent is loaded now. If it is, this stops it:\n    launchctl bootout gui/${uid()}/${loginagent.LABEL}`;
  if (r.now === null) return r.removed ? `${gone}: the archiver no longer starts at login. Also, ${unasked}` : `There is no plist, and ${unasked}`;
  if (r.removed) return r.was === true ? `${gone} and stopped the agent: the archiver no longer starts at login.` : `${gone}: the archiver no longer starts at login. The agent is not loaded.`;
  return r.was === true ? 'There was no plist, but the agent was loaded: it is stopped now.' : 'Not installed.';
}

function uninstall() {
  const r = loginagent.uninstall({ home, uid: uid() });
  if (r.untouched) { console.error(r.error); process.exitCode = 1; return; }
  if (!r.ok) {
    // "Not uninstalled" only when the plist was not removed and the agent was not stopped either.
    const nothing = !r.removed && (r.was === false || r.now === true);
    console.error(`${nothing ? 'Not uninstalled.' : 'The uninstall did not finish.'} ${r.error}`);
    process.exitCode = 1; return;
  }
  console.log(uninstallSays(r));
}

// What was measured: the plist, the two paths pinned in it, and what launchd answers.
function loginSays(s) {
  const unasked = 'launchd could not be asked whether it is loaded';
  if (!s.plist) {
    if (s.loaded) return 'loaded without its plist: it runs until you log out. `reckon archive --uninstall` stops it.';
    const how = '`reckon archive --install` makes the archiver start at login.';
    return s.loaded === false ? `not installed. ${how}` : `no plist, and ${unasked}. ${how}`;
  }
  if (s.broken) {
    const gone = [!s.nodeExists && s.node, !s.scriptExists && s.script].filter(Boolean);
    const what = !s.node || !s.script ? `${short(s.file)} cannot be read as reckon's plist` : `${gone.join(' and ')} no longer ${gone.length > 1 ? 'exist' : 'exists'}`;
    return `broken: ${what}. Run \`reckon archive --install\` again.${s.loaded == null ? ` Also, ${unasked}.` : ''}`;
  }
  if (s.loaded) return 'installed and loaded: the archiver starts at login. `reckon archive --uninstall` removes it.';
  if (s.loaded === false) return `installed, not loaded now. It should start at the next login, ${loginagent.UNLESS_OFF}. If it is not turned off, \`reckon archive --install\` loads it now.`;
  return `installed (the plist is there, and so are the two paths in it), but ${unasked}.`;
}

function loginLine() {
  console.log(`Login agent: ${loginSays(loginagent.status({ home, uid: uid() }))}`);
}

// launchd appends to the agent's log for as long as the agent is installed. It opens
// StandardOutPath for append (measured on Darwin 25.6: `lsof +fg` shows R,W,AP on two running
// agents), so a log cut to nothing grows from zero.
const LOG_CAP = 1024 * 1024;
function capLog() {
  if (process.env.XPC_SERVICE_NAME !== loginagent.LABEL) return;
  try {
    const file = loginagent.logPath(home);
    if (fs.statSync(file).size > LOG_CAP) fs.truncateSync(file, 0);
  } catch { /* the log stays as it is */ }
}

async function main(argv) {
  capLog();
  const o = parse(argv);
  if (o.error) { console.error(`${o.error}\n\n${HELP}`); process.exitCode = 2; return; }
  if (o.help) { console.log(HELP); return; }
  // Before every path that archives: installing and removing the login agent stop here.
  if (o.install) { install(o); return; }
  if (o.uninstall) { uninstall(); return; }
  if (o.list) { list(); return; }
  if (!o.every) {
    // --run: on SIGINT, SIGTERM or SIGHUP the pass signals no further session; the one already
    // signalled is settled, logged and printed first. A second signal meanwhile changes nothing.
    // Then the process exits 0, without waiting for a check that was still running. A pass that
    // returns with the stop already asked has ok: true (a stop during the reading part gives
    // notJudged), so no refusal reaches that exit.
    const asked = new AbortController();
    const streams = outputs();
    if (o.run) for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(sig, () => asked.abort());
    let printed = false;
    try {
      const r = await act.archiveIdle({ idleS: o.idleS, run: o.run, signal: asked.signal });
      if (!r.ok) { console.error(r.refused); process.exitCode = 1; } else { if (!r.notJudged) report(r); results(r); }
      printed = true;
    } finally {
      // The report ends with it, even when the sessions could not be listed.
      if (!o.run && process.platform === 'darwin') loginLine();
    }
    if (printed && asked.signal.aborted) await exitWhenWritten(streams);
    return;
  }
  const streams = outputs();
  const loop = archiveloop.start({ act, idleS: o.idleS, everyMs: o.every * 60000,
    // The log is cut after the pass and before its lines, so what the pass did stays in it. The lines
    // printed before the pass (the start line, a note) go with the cut.
    onResult: (r) => { capLog(); if (r.ok) results(r); else console.log(`[${stamp()}] ${r.refused}`); },
    onNote: (t) => console.log(`[${stamp()}] ${t}`) });
  if (loop.error) { console.error(`Not started: ${loop.error}.`); process.exitCode = 1; return; }
  console.log(`[${stamp()}] archiving Claude Code sessions idle ${o.idleS / 60} min or more, every ${o.every} min. ctrl+c stops.`);
  // A stop in the middle of a pass signals no further session and waits for the one in flight: it
  // is settled, gets its log line and its line here (lib/archiveloop.js stop()).
  let stopping = false;
  const stop = async () => { if (stopping) return; stopping = true; await loop.stop(); await exitWhenWritten(streams); };
  for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(sig, stop);
}

main(process.argv.slice(3));
