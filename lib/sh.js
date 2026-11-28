'use strict';
const { execFile } = require('node:child_process');
const { constants: { signals } } = require('node:os');

const SIGNAL_NUMBERS = new Set(Object.values(signals));
// A command that a signal Node did not send ended (a ctrl+c reaches the whole foreground process
// group, so the command too): what it wrote may not be the whole answer. With the ps pipeline of
// lib/platform/darwin.js and SIGINT to its process group, /bin/sh died by the signal in every run of
// one 500-run measurement; in another, 2 runs of 200 exited 130 (128 + SIGINT) with part of the
// output and no signal. Node's own timeout sets err.killed (and signal SIGTERM); maxBuffer sets
// neither killed nor signal. Neither is counted here.
const cutShort = (err, shell) => !err.killed && (!!err.signal || (shell && SIGNAL_NUMBERS.has(err.code - 128)));

// Run a command and return stdout. Never throws: a failure becomes { erro }.
// No shell by default, so a path with spaces can't turn into an injection.
// `cut: true` is added when cutShort() says so; ok, out and erro do not depend on it.
function run(cmd, args = [], { timeout = 20000, shell = false, maxBuffer = 32 * 1024 * 1024 } = {}) {
  return new Promise((resolve) => {
    execFile(shell ? '/bin/sh' : cmd, shell ? ['-c', cmd] : args, { timeout, maxBuffer, encoding: 'utf8' },
      (err, stdout, stderr) => {
        const cut = err && cutShort(err, shell) ? { cut: true } : {};
        if (err && !stdout) return resolve({ ok: false, out: '', erro: (stderr || err.message || '').trim().slice(0, 400), ...cut });
        resolve({ ok: true, out: String(stdout), erro: err ? (stderr || '').trim().slice(0, 200) : null, ...cut });
      });
  });
}

const sh = (cmdline, opts) => run(cmdline, [], { ...opts, shell: true });

// `du -sk` on a single path. Returns KB, or null.
async function duKB(target, timeout = 60000) {
  const r = await run('du', ['-sk', target], { timeout });
  if (!r.ok) return null;
  const n = parseInt(String(r.out).trim().split(/\s+/)[0], 10);
  return Number.isFinite(n) ? n : null;
}

// Size actually ON DISK (allocated blocks), not the apparent size.
// A sparse file lies about the latter: Docker.raw reports 1 TB and occupies 20.
// For a directory the blocks of every file have to be summed — reading the
// folder's own inode is how a 9.57 GB bundle once measured as zero.
async function realKB(target, timeout = 120000) {
  const isDir = await run('test', ['-d', target], { timeout: 4000 });
  if (isDir.ok) {
    const r = await run('find', [target, '-type', 'f', '-exec', 'stat', '-f', '%b', '{}', '+'], { timeout });
    if (!r.ok) return null;
    let blocks = 0;
    for (const l of r.out.split('\n')) { const n = parseInt(l, 10); if (Number.isFinite(n)) blocks += n; }
    return Math.round((blocks * 512) / 1024);
  }
  const r = await run('stat', ['-f', '%b', target], { timeout });
  if (!r.ok) return null;
  const blocks = parseInt(String(r.out).trim(), 10);
  return Number.isFinite(blocks) ? Math.round((blocks * 512) / 1024) : null;
}

const GB = (kb) => (kb == null ? null : +(kb / 1048576).toFixed(2));
const MB = (kb) => (kb == null ? null : +(kb / 1024).toFixed(1));

module.exports = { run, sh, duKB, realKB, GB, MB };
