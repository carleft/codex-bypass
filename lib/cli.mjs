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

const PORT = process.env.CODEX_CDP_PORT || '9333';
const APP = process.env.CODEX_APP || '/Applications/ChatGPT.app/Contents/MacOS/ChatGPT';
const PIDFILE = process.env.CODEX_BYPASS_PID || path.join(os.homedir(), '.codex', '.codex-bypass-watch.pid');
const LOG = process.env.CODEX_BYPASS_LOG || '/tmp/codex-bypass-watch.log';
const APP_LOG = '/tmp/codex-bypass-app.log';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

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
  return spawnSync('pgrep', ['-f', APP], { stdio: 'ignore' }).status === 0;
}

function watcherPid() {
  try { return parseInt(fs.readFileSync(PIDFILE, 'utf8').trim(), 10) || 0; } catch { return 0; }
}

function pidAlive(pid) {
  if (!pid) return false;
  try { process.kill(pid, 0); return true; } catch { return false; }
}

function quitApp() {
  spawnSync('osascript', ['-e', 'tell application "ChatGPT" to quit'], { stdio: 'ignore' });
  for (let i = 0; i < 10 && appRunning(); i++) spawnSync('sleep', ['0.3']);
  if (appRunning()) spawnSync('pkill', ['-f', APP], { stdio: 'ignore' });
}

async function launchApp() {
  const fd = logFd(APP_LOG);
  const child = spawn(APP, [`--remote-debugging-port=${PORT}`, '--remote-allow-origins=*'], {
    detached: true,
    stdio: ['ignore', fd, fd],
  });
  child.unref();
  for (let i = 0; i < 60; i++) {
    if (await cdpAlive()) return true;
    await sleep(500);
  }
  return false;
}

async function ensureApp() {
  if (await cdpAlive()) return true;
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
  const pid = watcherPid();
  if (pidAlive(pid)) return pid;
  const fd = logFd(LOG);
  const child = spawn(process.execPath, [WATCH], {
    detached: true,
    stdio: ['ignore', fd, fd],
    env: { ...process.env, CODEX_CDP_PORT: PORT, CODEX_BYPASS_PID: PIDFILE, CODEX_BYPASS_LOG: LOG },
  });
  child.unref();
  for (let i = 0; i < 10; i++) {
    const p = watcherPid();
    if (pidAlive(p)) return p;
    spawnSync('sleep', ['0.1']);
  }
  return 0;
}

function stopWatch() {
  const pid = watcherPid();
  if (!pidAlive(pid)) { console.log('watcher 未运行'); return; }
  try { process.kill(pid); } catch {}
  for (let i = 0; i < 20 && pidAlive(pid); i++) spawnSync('sleep', ['0.1']);
  try { if (watcherPid() === pid) fs.unlinkSync(PIDFILE); } catch {}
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

function status() {
  const app = appRunning() ? '运行中' : '未运行';
  const watchPid = watcherPid();
  const watch = pidAlive(watchPid) ? `运行中 (pid ${watchPid})` : '未运行';
  const v = runtimeVersion();
  if (v) console.log(`version: ${v.version} (${v.tag})`);
  console.log(`app:     ${app}`);
  console.log(`cdp:     ${cdpAlive() ? `是 (:${PORT})` : '否'}`);
  console.log(`watcher: ${watch}`);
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
  console.log(`✓ codex 调试端口 :${PORT} 就绪，watcher 已在后台注入 (pid ${pid})`);
  console.log('  关终端不影响；codex 重载/重启会自动补注入');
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
