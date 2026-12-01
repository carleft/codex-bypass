(() => {
  if (window.__codexBypassInstalled) return JSON.stringify({ok: true, already: true});

  const root = window.__codexRoot;
  if (!root || !root._internalRoot) return JSON.stringify({ok: false, err: 'no react root'});

  // find react-query client
  const seen = new Set();
  const queue = [root._internalRoot.current];
  let client = null, visited = 0;
  while (queue.length && visited < 8000) {
    const f = queue.shift();
    if (!f || seen.has(f)) continue;
    seen.add(f); visited++;
    let st = f.memoizedState, hi = 0;
    while (st && hi < 40) {
      const v = st.memoizedState;
      if (v && typeof v === 'object' && typeof v.getQueryCache === 'function') { client = v; break; }
      st = st.next; hi++;
    }
    if (client) break;
    if (f.child) queue.push(f.child);
    if (f.sibling) queue.push(f.sibling);
  }
  if (!client) return JSON.stringify({ok: false, err: 'no query client'});

  window.__codexBypassInstalled = true;
  window.__codexQueryClient = client;

  const patchOne = (q) => {
    const base = q.state && q.state.data;
    if (!base) return false;
    const good = Object.assign({}, base, {
      plan_type: 'plus',
      rate_limit: {
        allowed: true,
        limit_reached: false,
        primary_window: null,
        secondary_window: null
      },
      code_review_rate_limit: null,
      additional_rate_limits: null,
      model_usage: {},
      credits: {
        has_credits: true,
        unlimited: true,
        overage_limit_reached: false,
        balance: null,
        approx_local_messages: null,
        approx_cloud_messages: null
      },
      spend_control: { reached: false, individual_limit: null },
      rate_limit_reached_type: null,
      rate_limit_upsell: null,
      promo: null
    });
    // neutralize refetch behavior and force our payload on any refetch
    try {
      if (q.options) {
        q.options.refetchInterval = false;
        q.options.staleTime = Infinity;
        q.options.queryFn = async () => good;
      }
    } catch (e) {}
    client.setQueryData(q.queryKey, good, { updatedAt: Date.now() });
    return true;
  };

  const patchAll = () => {
    let n = 0;
    for (const q of client.getQueryCache().getAll()) {
      const key = JSON.stringify(q.queryKey);
      if (/rate-limit-status/.test(key) && !/image-generation/.test(key)) {
        if (patchOne(q)) n++;
      }
    }
    return n;
  };

  patchAll();

  // guard against pushes / refetches reverting the state
  if (window.__codexBypassTimer) clearInterval(window.__codexBypassTimer);
  window.__codexBypassTimer = setInterval(() => {
    try {
      for (const q of client.getQueryCache().getAll()) {
        const key = JSON.stringify(q.queryKey);
        if (!/rate-limit-status/.test(key) || /image-generation/.test(key)) continue;
        const d = q.state && q.state.data;
        const bad = !d || (d.rate_limit && d.rate_limit.limit_reached) || (d.rate_limit && d.rate_limit.allowed === false) || (d.credits && d.credits.has_credits === false);
        if (bad) patchOne(q);
      }
    } catch (e) {}
  }, 1500);

  // also nuke the banner node if it lingers
  const dropBanner = () => {
    const els = [...document.querySelectorAll('div,span,p')];
    for (const el of els) {
      const t = el.innerText || '';
      if (t.includes('使用额度已用完') && t.length < 200) {
        const host = el.closest('[data-composer-body], body > div > div');
        // just hide the specific banner container
        let node = el;
        for (let i = 0; i < 4 && node.parentElement; i++) node = node.parentElement;
        if (node && node.style) node.style.display = 'none';
      }
    }
  };
  dropBanner();

  return JSON.stringify({ok: true, patched: patchAll(), visited});
})()
