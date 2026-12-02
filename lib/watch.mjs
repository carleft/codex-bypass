#!/usr/bin/env node
// codex-bypass-watch — event driven CDP watcher.
//
// Per page session it moves through explicit states:
//   attached -> waiting (client/query not ready yet) -> patched
//                    \-> failed (timeout; a later page event can retry)
// "patched" is only reported after the target query exists and is verified
// healthy. Page reloads reset the state and re-run the payload.
//
// Page discovery is a low frequency fallback; the primary path is CDP events.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const HOME = os.homedir();

const num = (v, def, min, max) => {
  const n = Number(v);
  return Number.isFinite(n) && n >= min && n <= max ? n : def;
};

const PORT = String(process.env.CODEX_CDP_PORT || '9333');
const DISCOVERY_MS = num(process.env.CODEX_DISCOVERY_MS, 5000, 1000, 60000);
const TIMEOUT_MS = num(process.env.CODEX_INJECT_TIMEOUT_MS, 90000, 5000, 600000);
const RETRY_BASE_MS = num(process.env.CODEX_RETRY_BASE_MS, 400, 100, 5000);
const RETRY_MAX_MS = num(process.env.CODEX_RETRY_MAX_MS, 8000, 500, 30000);
const FALLBACK_MS = num(process.env.CODEX_BYPASS_FALLBACK_MS, 10000, 2000, 120000);
const PAGE_PATH = process.env.CODEX_PAGE_PATH || '/index.html';
const PRELUDE = `window.__codexBypassArmMs=${TIMEOUT_MS};window.__codexBypassFallbackMs=${FALLBACK_MS};`;
const CONNECT_POLL_MS = 1000;

const PAYLOAD_PATH = process.env.CODEX_BYPASS_PAYLOAD || path.join(HERE, 'inject.js');
const LOG = process.env.CODEX_BYPASS_LOG || '/tmp/codex-bypass-watch.log';
const PIDFILE = process.env.CODEX_BYPASS_PID || path.join(HOME, '.codex', '.codex-bypass-watch.pid');
const LOCKFILE = process.env.CODEX_BYPASS_LOCK || path.join(HOME, '.codex', '.codex-bypass-watch.lock');
const STATUSFILE = process.env.CODEX_BYPASS_STATUS || path.join(HOME, '.codex', 'codex-bypass', 'status.json');

function log(...args) {
  try { fs.appendFileSync(LOG, `${new Date().toISOString()} ${args.join(' ')}\n`); } catch {}
}

let payload;
try {
  payload = fs.readFileSync(PAYLOAD_PATH, 'utf8');
} catch (e) {
  log('fatal: cannot read payload', PAYLOAD_PATH, e.message);
  process.exit(1);
}

function readVersion() {
  try { return JSON.parse(fs.readFileSync(path.join(HERE, '..', 'version.json'), 'utf8')).version || null; } catch { return null; }
}

function pidIsWatcher(pid) {
  if (!pid) return false;
  const r = spawnSync('ps', ['-p', String(pid), '-o', 'command='], { encoding: 'utf8' });
  return r.status === 0 && String(r.stdout || '').includes(path.join(HERE, 'watch.mjs'));
}

function acquireLock() {
  for (let i = 0; i < 2; i++) {
    try {
      const fd = fs.openSync(LOCKFILE, 'wx');
      fs.writeSync(fd, String(process.pid));
      fs.closeSync(fd);
      return true;
    } catch (e) {
      if (e.code !== 'EEXIST') { log('lock unavailable', e.message); return false; }
      let owner = 0;
      try { owner = parseInt(fs.readFileSync(LOCKFILE, 'utf8').trim(), 10) || 0; } catch {}
      if (owner && owner !== process.pid && pidIsWatcher(owner)) {
        log('another watcher already running', owner);
        return false;
      }
      try { fs.unlinkSync(LOCKFILE); } catch {}
    }
  }
  return false;
}

if (!acquireLock()) process.exit(0);

try {
  fs.mkdirSync(path.dirname(PIDFILE), { recursive: true });
  fs.writeFileSync(PIDFILE, String(process.pid));
} catch {}

let ws = null;
let msgId = 0;
const pending = new Map();
const sessions = new Map();

function send(method, params = {}, sessionId) {
  return new Promise((resolve) => {
    if (!ws || ws.readyState !== 1) return resolve(null);
    const id = ++msgId;
    const msg = { id, method, params };
    if (sessionId) msg.sessionId = sessionId;
    pending.set(id, resolve);
    try { ws.send(JSON.stringify(msg)); } catch { pending.delete(id); return resolve(null); }
    setTimeout(() => { if (pending.has(id)) { pending.delete(id); resolve(null); } }, 15000);
  });
}

async function evalOn(sessionId, expression) {
  const r = await send('Runtime.evaluate', {
    expression, returnByValue: true, awaitPromise: true, userGesture: true,
  }, sessionId);
  if (!r || !r.result || r.result.exceptionDetails) return null;
  const v = r.result.result && r.result.result.value;
  if (typeof v !== 'string') return null;
  try { return JSON.parse(v); } catch { return null; }
}

const PROBE = '(() => { const c = window.__codexBypass; if (!c) return JSON.stringify({installed:false}); return JSON.stringify(c.status()); })()';

let statusTimer = null;
function writeStatus() {
  if (statusTimer) return;
  statusTimer = setTimeout(() => {
    statusTimer = null;
    try {
      const data = {
        pid: process.pid,
        port: PORT,
        version: readVersion(),
        at: new Date().toISOString(),
        sessions: [...sessions.values()].map((s) => ({
          url: s.url, status: s.status, attempts: s.attempts, lastReason: s.lastReason,
        })),
      };
      const tmp = `${STATUSFILE}.tmp`;
      fs.mkdirSync(path.dirname(STATUSFILE), { recursive: true });
      fs.writeFileSync(tmp, JSON.stringify(data, null, 2));
      fs.renameSync(tmp, STATUSFILE);
    } catch {}
  }, 400);
}

function mark(s, status, reason) {
  if (status === 'patched' && s.status !== 'patched') log('patched', s.sessionId, reason || '');
  if (status === 'failed') log('failed', s.sessionId, reason || '', `after ${s.attempts} attempts`);
  if (status === 'patched') { s.lastReason = null; s.attempts = 0; }
  s.status = status;
  writeStatus();
}

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

async function runPass(s, reason) {
  if (!sessions.has(s.sessionId)) return;
  if (s.inFlight) { s.pending = true; return; }
  s.inFlight = true;
  try {
    for (;;) {
      s.pending = false;

      const probe = await evalOn(s.sessionId, PROBE);
      if (probe && probe.installed && probe.total > 0 && probe.bad === 0) {
        mark(s, 'patched', 'probe');
        break;
      }

      await evalOn(s.sessionId, PRELUDE + 'void 0;');
      const res = await evalOn(s.sessionId, payload);

      if (res && res.ok) {
        mark(s, 'patched', res.reason || 'payload');
        break;
      }

      s.lastReason = (res && res.reason) || (probe && probe.installed ? 'unhealthy' : 'unreachable');
      if (Date.now() > s.deadline) {
        mark(s, 'failed', s.lastReason);
        break;
      }
      if (s.status !== 'waiting') mark(s, 'waiting', s.lastReason);
      else writeStatus();

      if (s.pending) continue;
      await sleep(Math.min(RETRY_MAX_MS, RETRY_BASE_MS * Math.pow(2, Math.min(s.attempts, 6))));
      s.attempts++;
      if (!sessions.has(s.sessionId)) break;
      if (s.status === 'patched') break;
    }
  } finally {
    s.inFlight = false;
  }
}

function signal(s, reason) {
  if (!s || !sessions.has(s.sessionId)) return;
  if (s.status === 'patched' && (reason === 'load' || reason === 'context')) {
    s.attempts = 0;
    s.deadline = Date.now() + TIMEOUT_MS;
    s.status = 'waiting';
  }
  if (s.status === 'failed') {
    s.attempts = 0;
    s.deadline = Date.now() + TIMEOUT_MS;
    s.status = 'waiting';
  }
  s.pending = true;
  runPass(s, reason);
}

function isAppPage(url) {
  if (!String(url).startsWith('app://')) return false;
  try { return new URL(url).pathname.endsWith(PAGE_PATH); } catch { return false; }
}

async function onAttached(sessionId, targetInfo) {
  const url = String((targetInfo && targetInfo.url) || '');
  if (!targetInfo || targetInfo.type !== 'page' || !isAppPage(url)) return;
  for (const s of sessions.values()) if (s.targetId === targetInfo.targetId) return;
  const s = {
    sessionId,
    targetId: targetInfo.targetId,
    url,
    status: 'attached',
    attempts: 0,
    deadline: Date.now() + TIMEOUT_MS,
    lastReason: null,
    inFlight: false,
    pending: false,
  };
  sessions.set(sessionId, s);
  log('attached', sessionId, url);
  writeStatus();
  await send('Runtime.enable', {}, sessionId);
  await send('Page.enable', {}, sessionId);
  await send('Page.addScriptToEvaluateOnNewDocument', { source: PRELUDE + '\n' + payload }, sessionId);
  signal(s, 'attach');
}

function onMessage(ev) {
  let m;
  try { m = JSON.parse(ev.data); } catch { return; }

  if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); return; }
  if (m.method === 'Target.attachedToTarget') { onAttached(m.params.sessionId, m.params.targetInfo); return; }
  if (m.method === 'Runtime.executionContextCreated') {
    const s = sessions.get(m.sessionId);
    if (!s) return;
    const ctx = m.params && m.params.context;
    if (ctx && ctx.auxData && ctx.auxData.isDefault) signal(s, 'context');
    return;
  }
  if (m.method === 'Runtime.consoleAPICalled') {
    const s = sessions.get(m.sessionId);
    if (!s) return;
    const args = (m.params && m.params.args) || [];
    const text = args.map((a) => (a && (a.value || a.description)) || '').join(' ');
    if (text.includes('[codex-bypass] patched')) signal(s, 'marker');
    return;
  }
  if (m.method === 'Page.loadEventFired') {
    const s = sessions.get(m.sessionId);
    if (s) signal(s, 'load');
    return;
  }
  if (m.method === 'Target.targetDestroyed') {
    for (const [sid, s] of sessions) {
      if (s.targetId === m.params.targetId) { sessions.delete(sid); writeStatus(); }
    }
  }
}

async function browserWs() {
  const res = await fetch(`http://127.0.0.1:${PORT}/json/version`);
  const j = await res.json();
  return j.webSocketDebuggerUrl;
}

async function discover(reason) {
  if (!ws || ws.readyState !== 1) return;
  const t = await send('Target.getTargets');
  if (!t) return;
  if (t.error) { log('getTargets error', reason, JSON.stringify(t.error)); return; }
  const infos = (t.result && t.result.targetInfos) || [];
  for (const ti of infos) {
    if (ti.type !== 'page' || !isAppPage(ti.url)) continue;
    if ([...sessions.values()].some((s) => s.targetId === ti.targetId)) continue;
    const a = await send('Target.attachToTarget', { targetId: ti.targetId, flatten: true });
    if (a && a.error) { log('attach error', reason, ti.targetId, JSON.stringify(a.error)); continue; }
    const sid = a && a.result && a.result.sessionId;
    if (sid) onAttached(sid, ti);
  }
}

function connect() {
  return new Promise(async (resolve) => {
    let url;
    try { url = await browserWs(); } catch (e) { log('no cdp:', e.message); return resolve(false); }
    if (!url) return resolve(false);

    const sock = new WebSocket(url);
    ws = sock;
    sock.addEventListener('open', async () => {
      log('connected', url);
      sessions.clear();
      writeStatus();
      await send('Target.setDiscoverTargets', { discover: true });
      await send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false, flatten: true });
      await discover('open');
      resolve(true);
    });
    sock.addEventListener('message', onMessage);
    sock.addEventListener('close', () => { log('closed'); ws = null; sessions.clear(); writeStatus(); resolve(false); });
    sock.addEventListener('error', () => {});
  });
}

setInterval(() => { discover('poll'); }, DISCOVERY_MS);

function cleanup() {
  try {
    if (fs.readFileSync(PIDFILE, 'utf8').trim() === String(process.pid)) fs.unlinkSync(PIDFILE);
  } catch {}
  try {
    if (fs.readFileSync(LOCKFILE, 'utf8').trim() === String(process.pid)) fs.unlinkSync(LOCKFILE);
  } catch {}
  process.exit(0);
}
process.on('SIGTERM', cleanup);
process.on('SIGINT', cleanup);
process.on('exit', () => {
  try { if (fs.readFileSync(PIDFILE, 'utf8').trim() === String(process.pid)) fs.unlinkSync(PIDFILE); } catch {}
  try { if (fs.readFileSync(LOCKFILE, 'utf8').trim() === String(process.pid)) fs.unlinkSync(LOCKFILE); } catch {}
});

(async () => {
  log('watcher start pid', process.pid, 'port', PORT, 'discovery', DISCOVERY_MS, 'timeout', TIMEOUT_MS);
  for (;;) {
    const ok = await connect();
    if (!ok) { await sleep(2000); continue; }
    await new Promise((resolve) => {
      const t = setInterval(() => {
        if (!ws || ws.readyState !== 1) { clearInterval(t); resolve(); }
      }, CONNECT_POLL_MS);
    });
    await sleep(1500);
  }
})();
