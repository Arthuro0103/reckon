'use strict';
// `reckon archive`: idle Claude Code sessions, judged by lib/archive.js and stopped by lib/act.js.
//
//   reckon archive                 report only: every live session and why it would or would not be archived
//   reckon archive --run           archive the idle ones once, then exit
//   reckon archive --every 5       archive the idle ones now and every 5 minutes, until ctrl+c
//   reckon archive --list          the sessions archived so far, each with the command that resumes it
//   reckon archive --install       macOS: a login agent that runs --every 5 from now on, at every login
//   reckon archive --uninstall     remove that login agent
//   --idle 15                      minutes without activity before a session counts as idle (5 at least)
//
// This process archives nothing unless --run or --every is given without --install. Writes only
// ~/.cache/reckon/actions.log (through lib/actlog.js), while --every runs ~/.cache/reckon/archive.pid
// (lib/archiveloop.js) and, with --install, the plist in ~/Library/LaunchAgents/ and the folder of
// its log in ~/.cache/reckon/ (lib/loginagent.js).
const os = require('node:os');
const path = require('node:path');
const act = require('../lib/act');
const actlog = require('../lib/actlog');
const archive = require('../lib/archive');
const loginagent = require('../lib/loginagent');

const HELP = `reckon archive                 report only: what would be archived, and why
reckon archive --run           archive the idle Claude Code sessions once
reckon archive --every <min>   archive now and every <min> minutes (until ctrl+c)
reckon archive --list          sessions archived so far, with the command that resumes each
reckon archive --install       macOS: start the archiver at every login, and now (--every 5 --idle 15 unless given)
reckon archive --uninstall     remove that login agent
  --idle <min>                 minutes without activity that make a session idle (default 15, at least 5)`;

function parse(argv) {
  const o = { run: false, every: null, list: false, install: false, uninstall: false, idleS: archive.DEFAULT_IDLE_S };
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
    } else if (a === '-h' || a === '--help') o.help = true;
    else return { error: `Unknown option: ${a}` };
  }
  if (o.install) {
    if (o.run || o.list || o.uninstall) return { error: '--install takes only --every and --idle: not --run, --list or --uninstall.' };
    if (o.every == null) o.every = 5;
  } else if (o.uninstall) {
    if (o.run || o.list || o.every != null) return { error: '--uninstall goes alone: not with --run, --every or --list.' };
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
  for (const x of r.results || []) {
    if (x.refused) console.log(`[${stamp()}] not archived, pid ${x.pid}: ${x.refused}`);
    else if (x.dryRun) console.log(`[${stamp()}] dry run, pid ${x.pid}: would run ${x.argv.join(' ')}`);
    else if (x.ok) console.log(`[${stamp()}] archived pid ${x.pid} (${short(x.cwd)}), ${Math.round((x.freedKB || 0) / 1024)} MB freed. Back with:\n    ${x.resume}`);
    else if (x.exitOk === false) console.log(`[${stamp()}] the stop to pid ${x.pid} failed: ${x.error}`);
    else console.log(`[${stamp()}] pid ${x.pid} is still running after the polite stop. Nothing more was sent.`);
  }
}

function list() {
  const rows = actlog.read(500).filter((e) => e.action === 'archive-ai-session' && e.ok && !e.dryRun && e.info);
  if (!rows.length) { console.log('No session has been archived yet.'); return; }
  for (const e of rows) {
    console.log(`${new Date(e.at).toLocaleString()}  ${short(e.info.cwd)}  ${Math.round((e.freedKB || 0) / 1024)} MB`);
    console.log(`    ${e.info.resume}`);
  }
}

function install(o) {
  const node = process.execPath, script = path.resolve(__dirname, 'reckon');
  const job = { node, script, everyMin: o.every, idleMin: o.idleS / 60 };
  const r = loginagent.install({ ...job, home, uid: process.getuid && process.getuid() });
  if (!r.ok) { console.error(`Not installed. ${r.error}`); process.exitCode = 1; return; }
  console.log(`Installed ${short(r.plist)}`);
  console.log(`At every login it runs:\n    ${loginagent.programArgs(job).join(' ')}`);
  console.log('launchd starts it now too. Only one archiving loop runs at a time: while another one does, this one retries every 5 minutes.');
  console.log(`Log: ${short(loginagent.logPath(home))}`);
  console.log('`reckon archive --uninstall` removes it.');
}

function uninstall() {
  const r = loginagent.uninstall({ home, uid: process.getuid && process.getuid() });
  if (!r.ok) { console.error(`Not uninstalled. ${r.error}`); process.exitCode = 1; return; }
  console.log(r.removed ? `Removed ${short(loginagent.plistPath(home))}: the archiver no longer starts at login.` : 'Not installed.');
}

function loginLine() {
  console.log(loginagent.installed(home)
    ? 'Login agent: installed, the archiver starts at login. `reckon archive --uninstall` removes it.'
    : 'Login agent: not installed. `reckon archive --install` makes the archiver start at login.');
}

async function main(argv) {
  const o = parse(argv);
  if (o.error) { console.error(`${o.error}\n\n${HELP}`); process.exitCode = 2; return; }
  if (o.help) { console.log(HELP); return; }
  // Before every path that archives: installing and removing the login agent stop here.
  if (o.install) { install(o); return; }
  if (o.uninstall) { uninstall(); return; }
  if (o.list) { list(); return; }
  if (!o.every) {
    const r = await act.archiveIdle({ idleS: o.idleS, run: o.run });
    if (!r.ok) { console.error(r.refused); process.exitCode = 1; return; }
    report(r); results(r);
    if (!o.run && process.platform === 'darwin') loginLine();
    return;
  }
  console.log(`[${stamp()}] archiving Claude Code sessions idle ${o.idleS / 60} min or more, every ${o.every} min. ctrl+c stops.`);
  const loop = require('../lib/archiveloop').start({ act, idleS: o.idleS, everyMs: o.every * 60000,
    onResult: (r) => (r.ok ? results(r) : console.log(`[${stamp()}] ${r.refused}`)),
    onNote: (t) => console.log(`[${stamp()}] ${t}`) });
  if (loop.error) { console.error(`Not started: ${loop.error}.`); process.exitCode = 1; return; }
  // A stop in the middle of a pass waits for it: a session already signalled still gets its log line.
  let stopping = false;
  const stop = async () => { if (stopping) return; stopping = true; await loop.stop(); process.exit(0); };
  for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(sig, stop);
}

main(process.argv.slice(3));
