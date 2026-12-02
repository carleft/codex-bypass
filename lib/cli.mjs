#!/usr/bin/env node
// cli — the actual command surface. Runs from the runtime directory
// (~/.codex/codex-bypass) and is replaced by the bootstrap on update.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const RUNTIME_HOME = process.env.CODEX_BYPASS_HOME || path.resolve(HERE, '..');
const WATCH = path.join(HERE, 'watch.mjs');

const num = (v, def, min, max) => {
  const n = Number(v);
  return Number.isFinite(n) && n >= min && n <= max ? n : def;
};

const PORT = String(num(process.env.CODEX_CDP_PORT, 9333, 1, 65535));
const HOME = os.homedir();
const PIDFILE = process.env.CODEX_BYPASS_PID || path.join(HOME, '.codex', '.codex-bypass-watch.pid');
const LOCKFILE = process.env.CODEX_BYPASS_LOCK || path.join(HOME, '.codex', '.codex-bypass-watch.lock');
const STATUSFILE = process.env.CODEX_BYPASS_STATUS || path.join(RUNTIME_HOME, 'status.json');
const LOG = process.env.CODEX_BYPASS_LOG || '/tmp/codex-bypass-watch.log';
const APP_LOG = '/tmp/codex-bypass-app.log';

function discoverApp() {
  const explicit = process.env.CODEX_APP;
  if (explicit) return fs.existsSync(explicit) ? explicit : null;
  const candidates = [
    '/Applications/ChatGPT.app/Contents/MacOS/ChatGPT',
    path.join(HOME, 'Applications/ChatGPT.app/Contents/MacOS/ChatGPT'),
  ];
  for (const c of candidates) if (fs.existsSync(c)) return c;
  return candidates[0];
}

const APP = discoverApp();

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const QUIT_WAIT_MS = 300;
const QUIT_WAIT_TRIES = 10;
const PROC_WAIT_MS = 100;
const PROC_WAIT_TRIES = 20;
const APP_WAIT_MS = 500;
const APP_WAIT_TRIES = 60;

function logFd(file) {
  try { return fs.openSync(file, 'a'); } catch { return 'ignore'; }
}

async function cdpAlive() {
  try {
    const res = await fetch(`http://127.0.0.1:${PORT}/json/version`, { signal: AbortSignal.timeout(1500) });
    return res.ok;
  } catch { return false; }
}

function appRunning() {
  if (!APP) return false;
  return spawnSync('pgrep', ['-f', APP], { stdio: 'ignore' }).status === 0;
}

function pidAlive(pid) {
  if (!pid) return false;
  try { process.kill(pid, 0); return true; } catch { return false; }
}

function pidIsWatcher(pid) {
  if (!pid) return false;
  const r = spawnSync('ps', ['-p', String(pid), '-o', 'command='], { encoding: 'utf8' });
  return r.status === 0 && String(r.stdout || '').includes(WATCH);
}

function readPid(file) {
  try { return parseInt(fs.readFileSync(file, 'utf8').trim(), 10) || 0; } catch { return 0; }
}

function watcherPid() {
  const fromPid = readPid(PIDFILE);
  if (pidIsWatcher(fromPid)) return fromPid;
  const fromLock = readPid(LOCKFILE);
  if (pidIsWatcher(fromLock)) return fromLock;
  return 0;
}

function quitApp() {
  spawnSync('osascript', ['-e', 'tell application "ChatGPT" to quit'], { stdio: 'ignore' });
  for (let i = 0; i < QUIT_WAIT_TRIES && appRunning(); i++) spawnSync('sleep', [String(QUIT_WAIT_MS / 1000)]);
  if (appRunning() && APP) spawnSync('pkill', ['-f', APP], { stdio: 'ignore' });
}

async function launchApp() {
  if (!APP) return false;
  const fd = logFd(APP_LOG);
  const child = spawn(APP, [`--remote-debugging-port=${PORT}`, '--remote-allow-origins=*'], {
    detached: true,
    stdio: ['ignore', fd, fd],
  });
  child.unref();
  for (let i = 0; i < APP_WAIT_TRIES; i++) {
    if (await cdpAlive()) return true;
    await sleep(APP_WAIT_MS);
  }
  return false;
}

async function ensureApp() {
  if (await cdpAlive()) return true;
  if (!APP) {
    console.error('✗ 找不到 Codex 应用，可用 CODEX_APP=/path/to/ChatGPT 指定');
    return false;
  }
  if (appRunning()) {
    console.log('· Codex 正在运行但没有调试端口，重启以启用（当前窗口会重开）');
    quitApp();
    await sleep(500);
  }
  if (await launchApp()) return true;
  console.error(`✗ 调试端口 ${PORT} 没打开，见 ${APP_LOG}`);
  return false;
}

function ensureWatch() {
  const existing = watcherPid();
  if (existing) return existing;
  // clear stale bookkeeping only when the recorded owner is gone
  for (const f of [PIDFILE, LOCKFILE]) {
    const p = readPid(f);
    if (p && !pidAlive(p)) { try { fs.unlinkSync(f); } catch {} }
  }
  const fd = logFd(LOG);
  const child = spawn(process.execPath, [WATCH], {
    detached: true,
    stdio: ['ignore', fd, fd],
    env: {
      ...process.env,
      CODEX_CDP_PORT: PORT,
      CODEX_BYPASS_PID: PIDFILE,
      CODEX_BYPASS_LOCK: LOCKFILE,
      CODEX_BYPASS_STATUS: STATUSFILE,
      CODEX_BYPASS_LOG: LOG,
    },
  });
  child.unref();
  for (let i = 0; i < PROC_WAIT_TRIES; i++) {
    const p = watcherPid();
    if (p) return p;
    spawnSync('sleep', [String(PROC_WAIT_MS / 1000)]);
  }
  return 0;
}

function stopWatch() {
  const pid = watcherPid();
  if (!pid) {
    // nothing that is actually a watcher; clean stale files if their owner is gone
    for (const f of [PIDFILE, LOCKFILE]) {
      const p = readPid(f);
      if (p && !pidAlive(p)) { try { fs.unlinkSync(f); } catch {} }
    }
    console.log('watcher 未运行');
    return;
  }
  try { process.kill(pid); } catch {}
  for (let i = 0; i < PROC_WAIT_TRIES && pidAlive(pid); i++) spawnSync('sleep', [String(PROC_WAIT_MS / 1000)]);
  console.log(`watcher stopped (pid ${pid})`);
}

function tailLog(n) {
  try {
    const lines = fs.readFileSync(LOG, 'utf8').trimEnd().split('\n');
    return lines.slice(-n).join('\n');
  } catch { return ''; }
}

function runtimeVersion() {
  try { return JSON.parse(fs.readFileSync(path.join(RUNTIME_HOME, 'version.json'), 'utf8')); } catch { return null; }
}

function readStatus() {
  try { return JSON.parse(fs.readFileSync(STATUSFILE, 'utf8')); } catch { return null; }
}

function status() {
  const app = appRunning() ? '运行中' : '未运行';
  const pid = watcherPid();
  const watch = pid ? `运行中 (pid ${pid})` : '未运行';
  const v = runtimeVersion();
  if (v) console.log(`version: ${v.version} (${v.tag})`);
  console.log(`app:     ${app}`);
  console.log(`cdp:     ${cdpAlive() ? `是 (:${PORT})` : '否'}`);
  console.log(`watcher: ${watch}`);
  const st = readStatus();
  if (st && st.sessions && st.sessions.length) {
    for (const s of st.sessions) {
      console.log(`page:    ${s.status}${s.lastReason ? ` (${s.lastReason})` : ''}${s.attempts ? `, attempts ${s.attempts}` : ''}`);
    }
  } else if (st) {
    console.log('page:    (尚无页面会话)');
  }
  const t = tailLog(5);
  if (t) console.log('最近日志:\n' + t.split('\n').map((l) => '  ' + l).join('\n'));
}

const cmd = process.argv[2] || 'start';

if (cmd === '--version' || cmd === '-v' || cmd === 'version') {
  const v = runtimeVersion();
  console.log(v ? `${v.version} (${v.tag}, updated ${v.updatedAt})` : 'unknown');
} else if (cmd === 'start') {
  if (!(await ensureApp())) process.exit(1);
  const pid = ensureWatch();
  if (!pid) {
    console.error(`✗ watcher 起不来，见 ${LOG}`);
    process.exit(1);
  }
  console.log(`✓ codex 调试端口 :${PORT} 就绪，watcher 已在后台运行 (pid ${pid})`);
  console.log('  页面出现或重载时会自动注入；关终端不影响');
} else if (cmd === 'status') {
  status();
} else if (cmd === 'stop') {
  stopWatch();
} else if (cmd === 'restart') {
  stopWatch();
  const pid = ensureWatch();
  console.log(pid ? `watcher restarted (pid ${pid})` : `✗ 失败，见 ${LOG}`);
} else if (cmd === 'quit') {
  stopWatch();
  quitApp();
  console.log('app quit');
} else if (cmd === 'logs') {
  process.stdout.write(tailLog(40) + '\n');
  if (process.argv[3] === '-f') {
    spawn('tail', ['-n', '0', '-f', LOG], { stdio: 'inherit' });
  }
} else {
  console.error('用法: codex-bypass [start|status|stop|restart|quit|logs [-f]|--version]');
  process.exit(2);
}
