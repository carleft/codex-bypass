#!/usr/bin/env node
// codex-bypass-watch — attach to the Codex CDP endpoint and keep the usage-limit
// bypass injected in every app:// page, including after reloads and app restarts.
//
// Event driven (Target.setAutoAttach + executionContextCreated / loadEventFired)
// with a low-frequency sweep as a safety net. Reconnects forever.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PORT = process.env.CODEX_CDP_PORT || '9333';
const HOME = os.homedir();
const PAYLOAD_PATH = process.env.CODEX_BYPASS_PAYLOAD || path.join(HERE, 'inject.js');
const LOG = process.env.CODEX_BYPASS_LOG || '/tmp/codex-bypass-watch.log';
const PIDFILE = process.env.CODEX_BYPASS_PID || path.join(HOME, '.codex', '.codex-bypass-watch.pid');

const PROBE = '!!window.__codexBypassInstalled';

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

try { fs.mkdirSync(path.dirname(PIDFILE), { recursive: true }); fs.writeFileSync(PIDFILE, String(process.pid)); } catch {}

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

async function installed(sessionId) {
  const r = await send('Runtime.evaluate', { expression: PROBE, returnByValue: true }, sessionId);
  return !!(r && r.result && r.result.result && r.result.result.value === true);
}

async function inject(sessionId, reason, attempt = 0) {
  const s = sessions.get(sessionId);
  if (!s) return;
  if (await installed(sessionId)) { s.state = 'installed'; return; }

  const r = await send('Runtime.evaluate', {
    expression: payload,
    returnByValue: true,
    awaitPromise: true,
    userGesture: true,
  }, sessionId);

  let out = null;
  try { out = r && r.result && r.result.result && JSON.parse(r.result.result.value); } catch {}

  if (out && out.ok) {
    s.state = 'installed';
    log('injected', sessionId, reason, JSON.stringify(out));
    return;
  }
  s.state = 'retrying';
  if (attempt < 40) {
    setTimeout(() => inject(sessionId, reason, attempt + 1), Math.min(400 + attempt * 300, 2500));
  } else {
    log('give-up', sessionId, reason, JSON.stringify(out));
  }
}

async function onAttached(sessionId, targetInfo) {
  const url = String((targetInfo && targetInfo.url) || '');
  if (!targetInfo || targetInfo.type !== 'page' || !url.startsWith('app://')) return;
  for (const s of sessions.values()) if (s.targetId === targetInfo.targetId) return;
  sessions.set(sessionId, { targetId: targetInfo.targetId, url, state: 'attached' });
  log('attached', sessionId, url);
  await send('Runtime.enable', {}, sessionId);
  await send('Page.enable', {}, sessionId);
  await send('Page.addScriptToEvaluateOnNewDocument', { source: payload }, sessionId);
  inject(sessionId, 'attach');
}

function onMessage(ev) {
  let m;
  try { m = JSON.parse(ev.data); } catch { return; }

  if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); return; }
  if (m.method === 'Target.attachedToTarget') { onAttached(m.params.sessionId, m.params.targetInfo); return; }
  if (m.method === 'Runtime.executionContextCreated') {
    const sid = m.sessionId;
    if (!sid || !sessions.has(sid)) return;
    const ctx = m.params && m.params.context;
    if (ctx && ctx.auxData && ctx.auxData.isDefault) inject(sid, 'context');
    return;
  }
  if (m.method === 'Page.loadEventFired') {
    const sid = m.sessionId;
    if (sid && sessions.has(sid)) inject(sid, 'load');
    return;
  }
  if (m.method === 'Target.targetDestroyed') {
    for (const [sid, s] of sessions) if (s.targetId === m.params.targetId) sessions.delete(sid);
  }
}

async function discover(reason) {
  if (!ws || ws.readyState !== 1) return;
  const t = await send('Target.getTargets');
  if (!t) return;
  if (t.error) { log('getTargets error', reason, JSON.stringify(t.error)); return; }
  const infos = (t.result && t.result.targetInfos) || [];
  for (const ti of infos) {
    if (ti.type !== 'page' || !String(ti.url || '').startsWith('app://')) continue;
    if ([...sessions.values()].some((s) => s.targetId === ti.targetId)) continue;
    const a = await send('Target.attachToTarget', { targetId: ti.targetId, flatten: true });
    if (a && a.error) { log('attach error', reason, ti.targetId, JSON.stringify(a.error)); continue; }
    const sid = a && a.result && a.result.sessionId;
    if (sid) onAttached(sid, ti);
  }
}

async function browserWs() {
  const res = await fetch(`http://127.0.0.1:${PORT}/json/version`);
  const j = await res.json();
  return j.webSocketDebuggerUrl;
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
      await send('Target.setDiscoverTargets', { discover: true });
      await send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false, flatten: true });
      await discover('open');
      resolve(true);
    });
    sock.addEventListener('message', onMessage);
    sock.addEventListener('close', () => { log('closed'); ws = null; sessions.clear(); resolve(false); });
    sock.addEventListener('error', () => {});
  });
}

setInterval(() => { discover('poll'); }, 2500);

setInterval(async () => {
  if (!ws || ws.readyState !== 1) return;
  for (const [sid, s] of sessions) {
    if (await installed(sid)) continue;
    s.state = 'sweep';
    inject(sid, 'sweep');
  }
}, 15000);

function cleanup() {
  try { if (fs.readFileSync(PIDFILE, 'utf8').trim() === String(process.pid)) fs.unlinkSync(PIDFILE); } catch {}
  process.exit(0);
}
process.on('SIGTERM', cleanup);
process.on('SIGINT', cleanup);
process.on('exit', () => {
  try { if (fs.readFileSync(PIDFILE, 'utf8').trim() === String(process.pid)) fs.unlinkSync(PIDFILE); } catch {}
});

(async () => {
  log('watcher start pid', process.pid, 'port', PORT);
  for (;;) {
    const ok = await connect();
    if (!ok) { await new Promise((r) => setTimeout(r, 2000)); continue; }
    await new Promise((resolve) => {
      const t = setInterval(() => {
        if (!ws || ws.readyState !== 1) { clearInterval(t); resolve(); }
      }, 1000);
    });
    await new Promise((r) => setTimeout(r, 1500));
  }
})();
