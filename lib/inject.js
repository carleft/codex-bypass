(() => {
  // Contract: return {ok:true,...} only when a target query exists and is
  // verified healthy. The console marker is emitted only after that check.
  // When data is not ready, arm a page-side watcher bounded by the same
  // budget the CLI uses (window.__codexBypassArmMs), so the two agree.

  const keyStr = (k) => { try { return JSON.stringify(k); } catch { return ''; } };
  const isTarget = (k) => {
    const s = keyStr(k);
    return s.includes('rate-limit-status') && !s.includes('image-generation');
  };

  const good = (base) => Object.assign({}, base, {
    plan_type: 'plus',
    rate_limit: { allowed: true, limit_reached: false, primary_window: null, secondary_window: null },
    code_review_rate_limit: null,
    additional_rate_limits: null,
    model_usage: {},
    credits: { has_credits: true, unlimited: true, overage_limit_reached: false, balance: null, approx_local_messages: null, approx_cloud_messages: null },
    spend_control: { reached: false, individual_limit: null },
    rate_limit_reached_type: null,
    rate_limit_upsell: null,
    promo: null,
  });

  const bad = (d) => !d
    || d.plan_type === 'free'
    || (d.rate_limit && (d.rate_limit.limit_reached === true || d.rate_limit.allowed === false))
    || (d.credits && d.credits.has_credits === false);

  function findClient() {
    const root = window.__codexRoot;
    if (!root || !root._internalRoot) return null;
    const seen = new Set();
    const queue = [root._internalRoot.current];
    let visited = 0;
    while (queue.length && visited < 8000) {
      const f = queue.shift();
      if (!f || seen.has(f)) continue;
      seen.add(f); visited++;
      let st = f.memoizedState, hi = 0;
      while (st && hi < 40) {
        const v = st.memoizedState;
        if (v && typeof v === 'object' && typeof v.getQueryCache === 'function') return v;
        st = st.next; hi++;
      }
      if (f.child) queue.push(f.child);
      if (f.sibling) queue.push(f.sibling);
    }
    return null;
  }

  function hideBanner() {
    try {
      for (const el of document.querySelectorAll('div,span,p')) {
        const t = el.innerText || '';
        if (t.includes('使用额度已用完') && t.length < 200) {
          let node = el;
          for (let i = 0; i < 4 && node.parentElement; i++) node = node.parentElement;
          if (node && node.style) node.style.display = 'none';
        }
      }
    } catch {}
  }

  // Emit at most once per document, and only after enforcement was verified.
  function markPatched(counts) {
    if (window.__codexBypassMarked) return;
    window.__codexBypassMarked = true;
    try { console.debug('[codex-bypass] patched', JSON.stringify(counts)); } catch {}
  }

  function install(client) {
    const enforce = () => {
      let patched = 0, goodCount = 0;
      for (const q of client.getQueryCache().getAll()) {
        if (!isTarget(q.queryKey)) continue;
        const d = q.state && q.state.data;
        if (!d) continue;
        if (bad(d)) {
          client.setQueryData(q.queryKey, good(d), { updatedAt: Date.now() });
          patched++;
        } else {
          goodCount++;
        }
        try {
          if (q.options) {
            q.options.queryFn = async () => good(d);
            q.options.staleTime = Infinity;
            q.options.refetchInterval = false;
          }
        } catch {}
      }
      return { patched, good: goodCount };
    };

    let unsubscribe = null;
    try {
      unsubscribe = client.getQueryCache().subscribe((ev) => {
        const q = ev && ev.query;
        if (!q || !isTarget(q.queryKey)) return;
        const d = q.state && q.state.data;
        if (d && bad(d)) {
          try { client.setQueryData(q.queryKey, good(d), { updatedAt: Date.now() }); } catch {}
        }
      });
    } catch {}

    const fallbackMs = Math.max(2000, Number(window.__codexBypassFallbackMs) || 10000);
    const timer = setInterval(() => { try { enforce(); } catch {} }, fallbackMs);

    window.__codexBypass = {
      installed: true,
      enforce,
      status() {
        let total = 0, badCount = 0;
        for (const q of client.getQueryCache().getAll()) {
          if (!isTarget(q.queryKey)) continue;
          const d = q.state && q.state.data;
          if (!d) continue;
          total++;
          if (bad(d)) badCount++;
        }
        return { total, bad: badCount };
      },
      dispose() {
        try { unsubscribe && unsubscribe(); } catch {}
        clearInterval(timer);
        window.__codexBypassInstalled = false;
      },
    };
    window.__codexBypassInstalled = true;
    hideBanner();
  }

  function attempt() {
    if (window.__codexBypass && window.__codexBypass.installed) {
      const r = window.__codexBypass.enforce();
      if (r.patched + r.good === 0) return { ok: false, reason: 'no-query' };
      markPatched(r);
      return { ok: true, patched: r.patched, good: r.good, reason: r.patched ? 'repaired' : 'already' };
    }
    const client = findClient();
    if (!client) return { ok: false, reason: 'no-client' };
    const anyData = client.getQueryCache().getAll().some((q) => isTarget(q.queryKey) && q.state && q.state.data);
    if (!anyData) return { ok: false, reason: 'no-query' };

    install(client);
    // Mark only after a verified pass, never before.
    const r = window.__codexBypass.enforce();
    if (r.patched + r.good === 0) return { ok: false, reason: 'no-query' };
    markPatched(r);
    return { ok: true, patched: r.patched, good: r.good, reason: 'payload' };
  }

  function arm() {
    if (window.__codexBypassArmed) return;
    window.__codexBypassArmed = true;
    // Same budget the CLI uses; set by the watcher before this script runs.
    const budget = Math.max(5000, Number(window.__codexBypassArmMs) || 90000);
    const started = Date.now();
    const t = setInterval(() => {
      const r = attempt();
      if (r.ok || Date.now() - started > budget) {
        clearInterval(t);
        window.__codexBypassArmed = false;
      }
    }, 600);
  }

  const result = attempt();
  if (!result.ok) arm();
  return JSON.stringify(result);
})()
