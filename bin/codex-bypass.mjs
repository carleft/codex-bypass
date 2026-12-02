#!/usr/bin/env node
// bootstrap — deliberately small and stable. Its only job:
//   1) make sure the runtime dir (~/.codex/codex-bypass) exists and is current
//   2) self-update the runtime from the latest GitHub release (or main branch)
//   3) exec the runtime CLI
//
// Because all real logic lives in the runtime, an npx-cached old bootstrap
// still runs the newest code. Updates download to a sibling temp dir, are
// validated, then swapped atomically; on any failure the previous runtime is
// restored. A lock file prevents two concurrent updates.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const REPO = process.env.CODEX_BYPASS_REPO || 'carleft/codex-bypass';
const HOME = os.homedir();
const RUNTIME = path.join(HOME, '.codex', 'codex-bypass');
const PIDFILE = path.join(HOME, '.codex', '.codex-bypass-watch.pid');
const UPDLOCK = path.join(HOME, '.codex', '.codex-bypass-update.lock');
const LOG = process.env.CODEX_BYPASS_LOG || '/tmp/codex-bypass-watch.log';
const UA = 'codex-bypass';
const NO_UPDATE = process.env.CODEX_BYPASS_NO_UPDATE === '1';

const REQUIRED = ['lib/cli.mjs', 'lib/watch.mjs', 'lib/inject.js'];

const argv = process.argv.slice(2);

function note(msg) {
  try { fs.appendFileSync(LOG, `${new Date().toISOString()} [bootstrap] ${msg}\n`); } catch {}
}

function readVersion(dir) {
  try { return JSON.parse(fs.readFileSync(path.join(dir, 'version.json'), 'utf8')).version || '0.0.0'; } catch { return '0.0.0'; }
}

function cmp(a, b) {
  const pa = String(a).split('.').map((n) => parseInt(n, 10) || 0);
  const pb = String(b).split('.').map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < 3; i++) {
    const d = (pa[i] || 0) - (pb[i] || 0);
    if (d) return d;
  }
  return 0;
}

function pidAlive(pid) {
  if (!pid) return false;
  try { process.kill(pid, 0); return true; } catch { return false; }
}

function acquireUpdateLock() {
  for (let i = 0; i < 2; i++) {
    try {
      const fd = fs.openSync(UPDLOCK, 'wx');
      fs.writeSync(fd, String(process.pid));
      fs.closeSync(fd);
      return true;
    } catch (e) {
      if (e.code !== 'EEXIST') { note(`update lock unavailable: ${e.message}`); return false; }
      let owner = 0;
      try { owner = parseInt(fs.readFileSync(UPDLOCK, 'utf8').trim(), 10) || 0; } catch {}
      if (owner && owner !== process.pid && pidAlive(owner)) {
        note(`update skipped: lock held by ${owner}`);
        return false;
      }
      try { fs.unlinkSync(UPDLOCK); } catch {}
    }
  }
  return false;
}

function releaseUpdateLock() {
  try {
    if (fs.readFileSync(UPDLOCK, 'utf8').trim() === String(process.pid)) fs.unlinkSync(UPDLOCK);
  } catch {}
}

async function getJson(url, ms) {
  const res = await fetch(url, {
    headers: { 'User-Agent': UA, Accept: 'application/vnd.github+json' },
    signal: AbortSignal.timeout(ms),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} ${url}`);
  return res.json();
}

// Compare the latest release and the manifest on main, take the higher one.
// releases/latest can lag behind after a push; the raw manifest covers the gap.
async function checkLatest() {
  const candidates = await Promise.allSettled([
    getJson(`https://api.github.com/repos/${REPO}/releases/latest`, 4000)
      .then((r) => (r && r.tag_name ? { tag: r.tag_name, version: String(r.tag_name).replace(/^v/, '') } : null)),
    getJson(`https://raw.githubusercontent.com/${REPO}/main/runtime-manifest.json`, 4000)
      .then((m) => (m && m.version ? { tag: 'main', version: String(m.version) } : null)),
  ]);
  const ok = [];
  for (const c of candidates) {
    if (c.status === 'fulfilled' && c.value) ok.push(c.value);
    else if (c.status === 'rejected') note(`version check failed: ${c.reason && c.reason.message}`);
  }
  if (!ok.length) return null;
  ok.sort((a, b) => cmp(b.version, a.version));
  return ok[0];
}

function killWatcherIfRunning() {
  let pid = 0;
  try { pid = parseInt(fs.readFileSync(PIDFILE, 'utf8').trim(), 10) || 0; } catch { return false; }
  if (!pidAlive(pid)) return false;
  try { process.kill(pid); } catch { return false; }
  for (let i = 0; i < 20 && pidAlive(pid); i++) spawnSync('sleep', ['0.1']);
  try { fs.unlinkSync(PIDFILE); } catch {}
  return true;
}

function validManifest(manifest) {
  const files = manifest && manifest.files;
  if (!Array.isArray(files) || !files.length) return null;
  for (const f of files) {
    if (typeof f !== 'string' || f.startsWith('/') || f.includes('..') || !/^[A-Za-z0-9._/-]+$/.test(f)) return null;
  }
  if (!REQUIRED.every((r) => files.includes(r))) return null;
  return files;
}

async function download(ref, files, dest) {
  fs.mkdirSync(dest, { recursive: true });
  for (const f of files) {
    const res = await fetch(`https://raw.githubusercontent.com/${REPO}/${ref}/${f}`, {
      headers: { 'User-Agent': UA },
      signal: AbortSignal.timeout(10000),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status} for ${f}`);
    const out = path.join(dest, f);
    fs.mkdirSync(path.dirname(out), { recursive: true });
    fs.writeFileSync(out, Buffer.from(await res.arrayBuffer()));
    if (/\.m?js$/.test(f)) {
      const chk = spawnSync(process.execPath, ['--check', out], { stdio: 'ignore' });
      if (chk.status !== 0) throw new Error(`syntax check failed: ${f}`);
    }
  }
}

function verifyRuntime(dir, expectedVersion) {
  const v = JSON.parse(fs.readFileSync(path.join(dir, 'version.json'), 'utf8'));
  if (!v || !v.version) throw new Error('missing version.json');
  if (cmp(v.version, expectedVersion) !== 0) throw new Error(`version mismatch ${v.version} != ${expectedVersion}`);
  for (const f of ['lib/cli.mjs', 'lib/watch.mjs']) {
    const chk = spawnSync(process.execPath, ['--check', path.join(dir, f)], { stdio: 'ignore' });
    if (chk.status !== 0) throw new Error(`syntax check failed after swap: ${f}`);
  }
}

async function update(latest) {
  const manifest = await getJson(`https://raw.githubusercontent.com/${REPO}/${latest.tag}/runtime-manifest.json`, 8000);
  const files = validManifest(manifest);
  if (!files) throw new Error('invalid runtime manifest');

  const tmp = `${RUNTIME}.tmp-${process.pid}`;
  const bak = `${RUNTIME}.bak-${process.pid}`;
  fs.rmSync(tmp, { recursive: true, force: true });
  try {
    await download(latest.tag, files, tmp);
    fs.writeFileSync(path.join(tmp, 'version.json'), JSON.stringify({
      version: latest.version,
      tag: latest.tag,
      updatedAt: new Date().toISOString(),
    }, null, 2));
    verifyRuntime(tmp, latest.version);

    const stopped = killWatcherIfRunning();
    fs.rmSync(bak, { recursive: true, force: true });
    if (fs.existsSync(RUNTIME)) fs.renameSync(RUNTIME, bak);
    try {
      fs.renameSync(tmp, RUNTIME);
      verifyRuntime(RUNTIME, latest.version);
    } catch (e) {
      fs.rmSync(RUNTIME, { recursive: true, force: true });
      if (fs.existsSync(bak)) fs.renameSync(bak, RUNTIME);
      throw new Error(`swap failed, rolled back: ${e.message}`);
    }
    fs.rmSync(bak, { recursive: true, force: true });
    return { version: latest.version, stopped };
  } catch (e) {
    fs.rmSync(tmp, { recursive: true, force: true });
    throw e;
  }
}

// Seed from the installed package so the first run is offline-safe and reports
// the package version instead of downloading the same files.
function seedFromPackage() {
  const pkgRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const srcLib = path.join(pkgRoot, 'lib');
  if (!fs.existsSync(path.join(srcLib, 'cli.mjs'))) return false;
  const dstLib = path.join(RUNTIME, 'lib');
  fs.mkdirSync(dstLib, { recursive: true });
  for (const f of ['cli.mjs', 'watch.mjs', 'inject.js']) {
    const src = path.join(srcLib, f);
    if (fs.existsSync(src)) fs.copyFileSync(src, path.join(dstLib, f));
  }
  let version = '';
  try { version = JSON.parse(fs.readFileSync(path.join(pkgRoot, 'runtime-manifest.json'), 'utf8')).version || ''; } catch {}
  if (!version) { try { version = JSON.parse(fs.readFileSync(path.join(pkgRoot, 'package.json'), 'utf8')).version || ''; } catch {} }
  if (!version) version = '0.0.0';
  fs.writeFileSync(path.join(RUNTIME, 'version.json'), JSON.stringify({
    version,
    tag: `v${version}`,
    updatedAt: new Date().toISOString(),
    source: 'package',
  }, null, 2));
  note(`seeded runtime from package ${version}`);
  return true;
}

fs.mkdirSync(RUNTIME, { recursive: true });
if (!fs.existsSync(path.join(RUNTIME, 'lib', 'cli.mjs'))) seedFromPackage();

if (!NO_UPDATE) {
  const current = readVersion(RUNTIME);
  const latest = await checkLatest();
  if (latest && cmp(latest.version, current) > 0) {
    if (!acquireUpdateLock()) {
      process.stderr.write('· 更新锁被占用或不可用，跳过本次更新\n');
    } else {
      try {
        const msg = current === '0.0.0'
          ? `· 首次运行，正在下载运行时 ${latest.version}…`
          : `· 发现新版本 ${latest.version}（当前 ${current}），正在更新…`;
        process.stderr.write(msg + '\n');
        const r = await update(latest);
        note(`updated ${current} -> ${r.version} (${latest.tag})`);
        process.stderr.write(`· 已更新到 ${r.version}\n`);
        if (r.stopped && !['stop', 'quit'].includes(argv[0] || 'start')) {
          spawnSync(process.execPath, [path.join(RUNTIME, 'lib', 'cli.mjs'), 'restart'], {
            stdio: 'ignore',
            env: { ...process.env, CODEX_BYPASS_HOME: RUNTIME },
          });
        }
      } catch (e) {
        note(`update failed: ${e.message}`);
        process.stderr.write(`· 更新失败，继续用 ${current}：${e.message}\n`);
      } finally {
        releaseUpdateLock();
      }
    }
  }
}

const cli = path.join(RUNTIME, 'lib', 'cli.mjs');
if (!fs.existsSync(cli)) {
  process.stderr.write('✗ 运行时缺失，请重新运行安装命令（npx）\n');
  process.exit(1);
}

const r = spawnSync(process.execPath, [cli, ...argv], {
  stdio: 'inherit',
  env: { ...process.env, CODEX_BYPASS_HOME: RUNTIME },
});
process.exit(r.status === null ? 1 : r.status);
