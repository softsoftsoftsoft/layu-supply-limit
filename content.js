/* Layu 吃喝限制器 — 在页面主世界运行，猴子补丁 fetch。 */
(() => {
  "use strict";

  const VERSION = "1.2.0";
  const STORAGE_KEY = "layu-coffee-limit:v1";
  const DEFAULT_BANNED_DRINKS = ["/items/ultra_magic_coffee", "/items/swiftness_coffee"];
  const DEFAULT_BANNED_FOODS = [];
  const originalFetch = window.fetch.bind(window);

  const state = {
    enabled: true,
    bannedDrinks: new Set(DEFAULT_BANNED_DRINKS),
    bannedFoods: new Set(DEFAULT_BANNED_FOODS),
    allCoffees: [],
    allFoods: [],
    lastData: null,
    lastResultId: null,
    cache: new Map(),
    pendingKey: null,
    report: null,
    error: null,
    evalErrors: [],
    uiCheckScheduled: null,
    panelSheet: null,
    collapsed: false,
  };

  // ---------- settings ----------
  function loadSettings() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (!raw) return;
      const saved = JSON.parse(raw);
      if (typeof saved.enabled === "boolean") state.enabled = saved.enabled;
      const drinks = Array.isArray(saved.bannedDrinks) ? saved.bannedDrinks : saved.banned;
      if (Array.isArray(drinks)) {
        state.bannedDrinks = new Set(
          drinks.filter((h) => typeof h === "string" && h.startsWith("/items/")),
        );
      }
      if (Array.isArray(saved.bannedFoods)) {
        state.bannedFoods = new Set(
          saved.bannedFoods.filter((h) => typeof h === "string" && h.startsWith("/items/")),
        );
      }
      if (typeof saved.collapsed === "boolean") state.collapsed = saved.collapsed;
    } catch (_) {}
  }
  function saveSettings() {
    try {
      localStorage.setItem(
        STORAGE_KEY,
        JSON.stringify({
          enabled: state.enabled,
          bannedDrinks: [...state.bannedDrinks],
          bannedFoods: [...state.bannedFoods],
          collapsed: state.collapsed,
        }),
      );
    } catch (_) {}
  }

  // ---------- helpers ----------
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const isDrinkBanned = (hrid) => state.bannedDrinks.has(hrid);
  const isFoodBanned = (hrid) => state.bannedFoods.has(hrid);
  const candidateRestricted = (candidate) => {
    const drinks = candidate?.player?.drinks || candidate?.drinks || [];
    const food = candidate?.player?.food || candidate?.food || [];
    return drinks.some(isDrinkBanned) || food.some(isFoodBanned);
  };

  function fullFocusUrl(input, init) {
    try {
      const raw = typeof input === "string" ? input : input?.url || "";
      const method = String(init?.method || input?.method || "GET").toUpperCase();
      if (method !== "GET") return false;
      const u = new URL(raw, location.href);
      if (u.origin !== location.origin) return false;
      if (u.pathname !== "/api/focus") return false;
      if (u.searchParams.has("lite") || u.searchParams.has("compact")) return false;
      return true;
    } catch (_) {
      return false;
    }
  }

  function bootstrapFocusUrl(input, init) {
    try {
      const raw = typeof input === "string" ? input : input?.url || "";
      const method = String(init?.method || input?.method || "GET").toUpperCase();
      if (method !== "GET") return false;
      const u = new URL(raw, location.href);
      return u.origin === location.origin && u.pathname === "/api/bootstrap" && u.searchParams.get("view") === "focus";
    } catch (_) {
      return false;
    }
  }

  function jsonResponse(data, original) {
    const headers = new Headers(original.headers);
    for (const h of ["content-length", "content-encoding", "transfer-encoding"]) headers.delete(h);
    headers.set("content-type", "application/json; charset=utf-8");
    return new Response(JSON.stringify(data), {
      status: original.status,
      statusText: original.statusText,
      headers,
    });
  }

  // ---------- drinks ----------
  function drinkReplacementChain(hrid, skill) {
    const slug = String(hrid || "").split("/").pop().replace(/_coffee$/, "");
    const m = slug.match(/^(ultra|super)_(.+)$/);
    const base = m ? m[2] : slug;
    const out = [];
    if (slug.startsWith("ultra_")) out.push(`/items/super_${base}_coffee`, `/items/${base}_coffee`);
    else if (slug.startsWith("super_")) out.push(`/items/${base}_coffee`);
    if (base === "swiftness") {
      out.push(skill === "magic" ? "/items/channeling_coffee" : "/items/critical_coffee");
      out.push("/items/critical_coffee", "/items/channeling_coffee");
    }
    if (base === "wisdom") out.push("/items/lucky_coffee");
    out.push(
      "/items/critical_coffee",
      "/items/channeling_coffee",
      "/items/attack_coffee",
      "/items/ranged_coffee",
      "/items/magic_coffee",
      "/items/wisdom_coffee",
    );
    return [...new Set(out.filter((h) => h !== hrid))];
  }

  function replaceDrinks(drinks, skill) {
    const allowedList = state.allCoffees.filter((c) => !isDrinkBanned(c.hrid));
    const allowed = new Set(allowedList.map((c) => c.hrid));
    if (!allowed.size) return { drinks, replaced: [] };
    const used = new Set(drinks.filter((h) => !isDrinkBanned(h)));
    const replaced = [];
    const out = drinks.map((hrid) => {
      if (!hrid || !isDrinkBanned(hrid)) return hrid;
      let pick = drinkReplacementChain(hrid, skill).find((h) => allowed.has(h) && !used.has(h));
      if (!pick) pick = drinkReplacementChain(hrid, skill).find((h) => allowed.has(h));
      if (!pick) {
        const ranked = [...allowedList].sort((a, b) => (b.price || 0) - (a.price || 0));
        pick = ranked.find((c) => !used.has(c.hrid))?.hrid || ranked[0]?.hrid;
      }
      if (!pick) return hrid;
      used.add(pick);
      replaced.push({ from: hrid, to: pick });
      return pick;
    });
    return { drinks: out, replaced };
  }

  // ---------- food ----------
  function foodTriggerFor(item) {
    const condition = item?.kind === "hp" ? "missing_hp" : "missing_mp";
    return [
      {
        dependencyHrid: "/combat_trigger_dependencies/self",
        conditionHrid: `/combat_trigger_conditions/${condition}`,
        comparatorHrid: "/combat_trigger_comparators/greater_than_equal",
        value: Number(item?.defaultTrigger ?? item?.restore ?? 1),
      },
    ];
  }

  function replaceFoods(food, triggerMap) {
    const allowedList = state.allFoods.filter((f) => !isFoodBanned(f.hrid));
    const byHrid = new Map(state.allFoods.map((f) => [f.hrid, f]));
    if (!allowedList.length || !Array.isArray(food) || !food.length) {
      return { food, triggerMap, replaced: [] };
    }
    const used = new Set(food.filter((h) => !isFoodBanned(h)));
    const replaced = [];
    const nextTrigger = { ...(triggerMap || {}) };
    const out = food.map((hrid) => {
      if (!hrid || !isFoodBanned(hrid)) return hrid;
      const old = byHrid.get(hrid);
      let pool = allowedList.filter((f) => f.family === old?.family);
      if (!pool.length) pool = allowedList.filter((f) => f.kind === old?.kind);
      if (!pool.length) pool = [...allowedList];
      pool.sort(
        (a, b) =>
          Math.abs((a.restore || 0) - (old?.restore || 0)) - Math.abs((b.restore || 0) - (old?.restore || 0)) ||
          (a.restore || 0) - (b.restore || 0),
      );
      let pick = pool.find((f) => !used.has(f.hrid)) || pool[0];
      if (!pick) return hrid;
      used.add(pick.hrid);
      replaced.push({ from: hrid, to: pick.hrid });
      if (nextTrigger[hrid]) delete nextTrigger[hrid];
      nextTrigger[pick.hrid] = foodTriggerFor(pick);
      return pick.hrid;
    });
    return { food: out, triggerMap: nextTrigger, replaced };
  }

  // ---------- UI stale check ----------
  function pageShowsBannedSupply() {
    const bannedNames = [
      ...state.allCoffees.filter((c) => isDrinkBanned(c.hrid)).map((c) => String(c.name || "").trim()),
      ...state.allFoods.filter((f) => isFoodBanned(f.hrid)).map((f) => String(f.name || "").trim()),
    ].filter(Boolean);
    if (!bannedNames.length) return false;
    const root = document.getElementById("focus-insp-body") || document.getElementById("focus-results-body");
    if (!root) return false;
    let text = String(root.textContent || "");
    const otherNames = [...state.allCoffees, ...state.allFoods]
      .map((x) => String(x.name || "").trim())
      .filter((n) => n && !bannedNames.includes(n))
      .sort((a, b) => b.length - a.length);
    for (const n of otherNames) if (text.includes(n)) text = text.split(n).join("\u0000");
    return bannedNames.some((n) => text.includes(n));
  }

  function scheduleUiCheck(resultId) {
    if (!resultId || state.uiCheckScheduled === resultId) return;
    state.uiCheckScheduled = resultId;
    const check = () => {
      if (!state.enabled || !pageShowsBannedSupply()) return false;
      const key = "layu-coffee-limit:auto-reloaded";
      if (sessionStorage.getItem(key) === resultId) return true;
      sessionStorage.setItem(key, resultId);
      console.info("[Layu吃喝限制] 页面仍是旧结果，自动重载以应用替换方案");
      location.reload();
      return true;
    };
    setTimeout(check, 1500);
    setTimeout(check, 5000);
  }

  function scoreCandidates(candidates, cfg) {
    if (!candidates.length) return [];
    const xs = candidates.map((c) => Number(c.targetXpPerHour) || 0);
    const ps = candidates.map((c) => Number(c.netProfitPerHour) || 0);
    const es = candidates.map((c) => Number(c.encountersPerHour) || 0);
    const minP = Math.min(...ps);
    const maxP = Math.max(...ps);
    const maxX = Math.max(1, ...xs);
    const maxE = Math.max(1, ...es);
    const xw = Number(cfg?.xpWeight) || 0;
    const pw = Number(cfg?.profitWeight) || 0;
    const ew = Number(cfg?.ephWeight) || 0;
    const total = Math.max(1, xw + pw + ew);
    return candidates
      .map((c, i) => {
        const pn = maxP === minP ? 1 : (ps[i] - minP) / (maxP - minP);
        return { c, s: (xw * (xs[i] / maxX) + pw * pn + ew * (es[i] / maxE)) / total };
      })
      .sort((a, b) => b.s - a.s)
      .map((x) => x.c);
  }

  // ---------- server recalculation ----------
  async function evaluateReplacement(data, candidate) {
    const result = data.selectedResult;
    const cfg = result.config || {};
    const player = JSON.parse(JSON.stringify(candidate.player || {}));
    const drinkResult = replaceDrinks(player.drinks || [], cfg.targetSkill || candidate.targetSkill || "");
    const foodResult = replaceFoods(player.food || [], player.triggerMap || {});
    player.drinks = drinkResult.drinks;
    player.food = foodResult.food;
    player.triggerMap = foodResult.triggerMap;
    const body = {
      resultId: data.selectedId,
      buildId: candidate.id,
      topBuildId: result.best?.id || candidate.id,
      originZone: candidate.zone || "",
      originTier: Number(candidate.tier ?? 0),
      rankingWeights: {
        xpWeight: Number(cfg.xpWeight) || 0,
        profitWeight: Number(cfg.profitWeight) || 0,
        ephWeight: Number(cfg.ephWeight) || 0,
        deathPolicy: cfg.deathPolicy || "low",
        minProfitPerHour: cfg.minProfitPerHour ?? null,
      },
      zone: candidate.zone,
      tier: Number(candidate.tier ?? 0),
      targetSkill: candidate.targetSkill || cfg.targetSkill,
      player,
      hours: 24,
      preserveAbilityLevels: true,
      workers: 8,
    };
    let lastErr = null;
    for (let attempt = 0; attempt < 5; attempt++) {
      try {
        const res = await originalFetch("/api/focus/sandbox-eval", {
          method: "POST",
          credentials: "include",
          headers: { "Content-Type": "application/json", "X-Control-Token": data.token || "" },
          body: JSON.stringify(body),
        });
        if (!res.ok) {
          const text = await res.text().catch(() => "");
          throw new Error(`sandbox-eval ${res.status}: ${text.slice(0, 160)}`);
        }
        const json = await res.json();
        if (!json?.candidate) throw new Error("sandbox-eval 未返回 candidate");
        const adj = json.candidate;
        adj._supplyLimit = {
          replacedDrinks: drinkResult.replaced,
          replacedFoods: foodResult.replaced,
          originalId: candidate.id,
          evalId: json.evalId,
        };
        return adj;
      } catch (err) {
        lastErr = err;
        if (attempt < 4) await sleep(800 + attempt * 500);
      }
    }
    throw lastErr;
  }

  async function buildAdjustedMap(data) {
    const result = data.selectedResult;
    const cfg = result.config || {};
    const targets = scoreCandidates((result.candidates || []).filter(candidateRestricted), cfg);
    const map = new Map();
    let errors = 0;
    let skipped = 0;
    const queue = [...targets];
    const deadline = Date.now() + 19000;
    const worker = async () => {
      while (queue.length) {
        if (Date.now() > deadline) break;
        const c = queue.shift();
        try {
          map.set(c.id, await evaluateReplacement(data, c));
        } catch (err) {
          errors += 1;
          map.set(c.id, null);
          state.evalErrors.push(`${c.zoneLabel || c.zone}: ${err?.message || err}`);
          console.warn("[Layu吃喝限制] 复测失败", err);
        }
      }
    };
    // 服务端 sandbox-eval 同一时间只允许一个，并发会返回 400；串行复测。
    await Promise.all(Array.from({ length: Math.min(1, queue.length) }, worker));
    if (queue.length) {
      skipped = queue.length;
      errors += skipped;
      state.evalErrors.push(`${skipped} 个低排名方案超出 16 秒复测预算，已隐藏。`);
    }
    return { map, errors, skipped };
  }

  function filteredCoffees() {
    return (state.allCoffees.length ? state.allCoffees : []).filter((c) => !isDrinkBanned(c.hrid));
  }
  function filteredFoods() {
    return (state.allFoods.length ? state.allFoods : []).filter((f) => !isFoodBanned(f.hrid));
  }

  function applyMap(data, map, opts = {}) {
    const result = data.selectedResult;
    const originalTotal = (result.candidates || []).length;
    const next = [];
    let adjusted = 0;
    for (const c of result.candidates || []) {
      if (!candidateRestricted(c)) {
        next.push(c);
      } else {
        const adj = map.get(c.id);
        if (adj) {
          next.push(adj);
          adjusted += 1;
        }
      }
    }
    const cfg = result.config || {};
    const ranked = scoreCandidates(next, cfg);
    result.candidates = ranked;
    if (ranked.length) {
      const best = ranked[0];
      result.best = best;
      if (candidateRestricted(result.recommended)) result.recommended = best;
      for (const [key, metric] of [
        ["topXp", "targetXpPerHour"],
        ["topProfit", "netProfitPerHour"],
        ["topEph", "encountersPerHour"],
      ]) {
        if (candidateRestricted(result[key])) {
          result[key] = [...ranked].sort((a, b) => (Number(b[metric]) || 0) - (Number(a[metric]) || 0))[0] || best;
        }
      }
    }
    data.availableCoffees = state.allCoffees.length ? filteredCoffees() : data.availableCoffees || [];
    data.foodCatalog = state.allFoods.length ? filteredFoods() : data.foodCatalog || [];
    data.recommendedFoodHrids = (data.recommendedFoodHrids || []).filter((h) => !isFoodBanned(h));
    state.lastResultId = data.selectedId;
    state.report = {
      total: originalTotal,
      adjusted,
      dropped: Math.max(0, (map.size || 0) - adjusted),
      bannedDrinks: state.bannedDrinks.size,
      bannedFoods: state.bannedFoods.size,
    };
    state.error = null;
    renderPanel();
    if (adjusted > 0 && !opts.fromBootstrap) scheduleUiCheck(data.selectedId);
    return data;
  }

  function updateCatalog(data) {
    if (Array.isArray(data.availableCoffees) && data.availableCoffees.length) {
      const seen = new Set(state.allCoffees.map((c) => c.hrid));
      for (const c of data.availableCoffees) if (c?.hrid && !seen.has(c.hrid)) state.allCoffees.push(c);
      state.allCoffees.sort((a, b) => String(a.name || "").localeCompare(String(b.name || ""), "zh-CN"));
    }
    if (Array.isArray(data.foodCatalog) && data.foodCatalog.length) {
      const seen = new Set(state.allFoods.map((f) => f.hrid));
      for (const f of data.foodCatalog) if (f?.hrid && !seen.has(f.hrid)) state.allFoods.push(f);
      state.allFoods.sort((a, b) => String(a.name || "").localeCompare(String(b.name || ""), "zh-CN"));
    }
    renderLists();
  }

  async function restrictData(data, opts = {}) {
    if (!state.enabled) return data;
    if (!data?.selectedResult) return data;
    updateCatalog(data);
    const result = data.selectedResult;
    const hasRestricted = (result.candidates || []).some(candidateRestricted);
    if (!hasRestricted) {
      data.availableCoffees = state.allCoffees.length ? filteredCoffees() : data.availableCoffees || [];
      data.foodCatalog = state.allFoods.length ? filteredFoods() : data.foodCatalog || [];
      data.recommendedFoodHrids = (data.recommendedFoodHrids || []).filter((h) => !isFoodBanned(h));
      state.lastResultId = data.selectedId;
      state.report = {
        total: (result.candidates || []).length,
        adjusted: 0,
        dropped: 0,
        bannedDrinks: state.bannedDrinks.size,
        bannedFoods: state.bannedFoods.size,
      };
      state.error = null;
      renderPanel();
      return data;
    }

    const key = `${data.selectedId}|D:${[...state.bannedDrinks].sort().join(",")}|F:${[...state.bannedFoods]
      .sort()
      .join(",")}`;
    if (!state.cache.has(key)) state.evalErrors = [];
    let cached = state.cache.get(key);
    if (!cached) {
      state.pendingKey = key;
      setStatus("正在用允许的吃喝复测替换方案…");
      cached = buildAdjustedMap(data)
        .then((out) => ({ ...out, at: Date.now() }))
        .catch((err) => {
          console.warn("[Layu吃喝限制] 批量复测失败", err);
          return { map: new Map(), errors: 1, at: Date.now() };
        });
      state.cache.set(key, cached);
      if (state.cache.size > 8) {
        const first = state.cache.keys().next().value;
        if (first !== key) state.cache.delete(first);
      }
    }
    const out = await cached;
    if (!out.map) out.map = new Map();
    state.pendingKey = null;
    if (out.errors) state.error = `${out.errors} 个方案复测失败，已从结果中隐藏。`;
    return applyMap(data, out.map, opts);
  }

  // ---------- fetch hook ----------
  window.fetch = async function layuSupplyLimitFetch(input, init) {
    const res = await originalFetch(input, init);
    if (!state.enabled) return res;
    const isBootstrap = bootstrapFocusUrl(input, init);
    const isFocus = fullFocusUrl(input, init);
    if (!isBootstrap && !isFocus) return res;
    try {
      const json = await res.clone().json();
      if (isBootstrap) {
        if (json?.viewData?._compact && json.viewData?.selectedResult) {
          // 紧凑 bootstrap 不含每个候选的完整 player，替换吃喝前需要完整结果。
          try {
            const fullRes = await originalFetch("/api/focus", { credentials: "include" });
            if (fullRes.ok) {
              const full = await fullRes.json();
              if (full?.selectedResult) json.viewData = full;
            }
          } catch (err) {
            console.warn("[Layu吃喝限制] 获取完整结果失败，继续使用紧凑数据", err);
          }
        }
        if (json?.viewData?.selectedResult) {
          json.viewData = await restrictData(json.viewData, { fromBootstrap: true });
          if (!json.viewData.token && json.auth?.token) json.viewData.token = json.auth.token;
        }
      } else {
        state.lastData = json;
        return jsonResponse(await restrictData(json, { fromBootstrap: false }), res);
      }
      return jsonResponse(json, res);
    } catch (err) {
      console.warn("[Layu吃喝限制] 处理 API 响应失败，返回原始响应", err);
      state.error = `处理失败：${err?.message || err}`;
      renderPanel();
      return res;
    }
  };

  // ---------- UI ----------
  let panelEl = null;
  let statusEl = null;
  let coffeeListEl = null;
  let foodListEl = null;

  const PANEL_CSS = `
  #layu-coffee-limit{position:fixed;right:16px;bottom:16px;width:314px;max-height:76vh;z-index:2147483000;
    display:flex;flex-direction:column;border:1px solid #cfd2e4;border-radius:12px;background:#fff;color:#20212b;
    box-shadow:0 10px 34px rgba(20,22,40,.22);font:12px/1.45 system-ui,-apple-system,"Segoe UI",sans-serif;overflow:hidden}
  #layu-coffee-limit.lcl-dark{border-color:#3a3d55;background:#1b1d2a;color:#e7e8f2;box-shadow:0 10px 34px rgba(0,0,0,.5)}
  #layu-coffee-limit .lcl-head{display:flex;align-items:center;justify-content:space-between;gap:8px;
    padding:9px 11px;background:linear-gradient(135deg,#5a4b8f,#7b5fb0);color:#fff;font-weight:700}
  #layu-coffee-limit.lcl-dark .lcl-head{background:linear-gradient(135deg,#3b3261,#563f80)}
  #layu-coffee-limit .lcl-head small{font-weight:500;opacity:.8}
  #layu-coffee-limit .lcl-head button{border:0;background:rgba(255,255,255,.18);color:#fff;border-radius:6px;
    padding:2px 7px;cursor:pointer;font:inherit}
  #layu-coffee-limit .lcl-body{padding:10px 11px;overflow:auto}
  #layu-coffee-limit.lcl-collapsed .lcl-body{display:none}
  #layu-coffee-limit label.lcl-row{display:flex;align-items:center;gap:7px;margin:0 0 7px;cursor:pointer;font-weight:600}
  #layu-coffee-limit .lcl-hint{opacity:.72;margin:0 0 9px;font-size:11px}
  #layu-coffee-limit .lcl-group{border:1px solid rgba(120,125,160,.28);border-radius:9px;margin-bottom:8px;overflow:hidden}
  #layu-coffee-limit.lcl-dark .lcl-group{border-color:rgba(150,155,195,.28)}
  #layu-coffee-limit .lcl-group>summary{cursor:pointer;padding:6px 8px;font-weight:700;display:flex;justify-content:space-between;
    align-items:center;background:rgba(123,95,176,.08)}
  #layu-coffee-limit .lcl-group>summary::-webkit-details-marker{display:none}
  #layu-coffee-limit .lcl-group>summary::before{content:"▸";margin-right:5px;opacity:.7}
  #layu-coffee-limit .lcl-group[open]>summary::before{content:"▾"}
  #layu-coffee-limit .lcl-count{font-weight:500;opacity:.68;font-size:11px}
  #layu-coffee-limit .lcl-list{display:grid;grid-template-columns:1fr 1fr;gap:3px 6px;max-height:200px;overflow:auto;
    padding:7px;border:0;border-radius:0;margin:0}
  #layu-coffee-limit .lcl-item{display:flex;align-items:center;gap:5px;min-width:0;font-size:11px;cursor:pointer}
  #layu-coffee-limit .lcl-item span{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
  #layu-coffee-limit .lcl-actions{display:flex;gap:6px;margin-bottom:8px}
  #layu-coffee-limit .lcl-actions button{flex:1;border:1px solid #7b5fb0;border-radius:7px;background:#7b5fb0;color:#fff;
    padding:5px 7px;cursor:pointer;font:inherit;font-weight:600}
  #layu-coffee-limit .lcl-actions button.lcl-secondary{background:transparent;color:#7b5fb0}
  #layu-coffee-limit.lcl-dark .lcl-actions button.lcl-secondary{color:#c7b6ff;border-color:#8170b8}
  #layu-coffee-limit #lcl-status{font-size:11px;opacity:.8;min-height:15px;word-break:break-word}
  #layu-coffee-limit #lcl-status.lcl-error{color:#d04a5a;opacity:1}
  `;

  function injectStyle() {
    if (state.panelSheet) return;
    try {
      // layu.love 的 CSP 是 style-src 'self'，会拦截 <style>；构造样式表不受影响。
      const sheet = new CSSStyleSheet();
      sheet.replaceSync(PANEL_CSS);
      document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet];
      state.panelSheet = sheet;
      return;
    } catch (err) {
      console.warn("[Layu吃喝限制] 构造样式表失败，尝试 <style>", err);
    }
    if (document.getElementById("layu-coffee-limit-style")) return;
    const st = document.createElement("style");
    st.id = "layu-coffee-limit-style";
    st.textContent = PANEL_CSS;
    (document.head || document.documentElement).appendChild(st);
  }

  function isDark() {
    const t = document.documentElement.getAttribute("data-theme");
    return t === "dark" || (!t && matchMedia?.("(prefers-color-scheme: dark)")?.matches);
  }

  function injectPanel() {
    if (panelEl || !document.body) return;
    injectStyle();
    panelEl = document.createElement("div");
    panelEl.id = "layu-coffee-limit";
    if (state.collapsed) panelEl.classList.add("lcl-collapsed");
    if (isDark()) panelEl.classList.add("lcl-dark");
    panelEl.innerHTML = `
      <div class="lcl-head">
        <span>☕ 吃喝限制 <small>v${VERSION}</small></span>
        <button type="button" data-lcl-collapse title="收起/展开">${state.collapsed ? "展开" : "收起"}</button>
      </div>
      <div class="lcl-body">
        <label class="lcl-row"><input type="checkbox" data-lcl-enabled ${state.enabled ? "checked" : ""}> 启用（寻优结果禁用所选吃喝）</label>
        <p class="lcl-hint">勾选要禁用的咖啡/食物。结果里若出现，自动换成同系列低阶替代并用服务器复测；失败方案会被隐藏。</p>
        <details class="lcl-group" open>
          <summary>咖啡限制 <span class="lcl-count" data-lcl-coffee-count></span></summary>
          <div class="lcl-list" data-lcl-coffee-list><div class="lcl-hint">等待页面加载咖啡列表…</div></div>
        </details>
        <details class="lcl-group">
          <summary>食物限制 <span class="lcl-count" data-lcl-food-count></span></summary>
          <div class="lcl-list" data-lcl-food-list><div class="lcl-hint">等待页面加载食物列表…</div></div>
        </details>
        <div class="lcl-actions">
          <button type="button" data-lcl-save>保存并刷新</button>
          <button type="button" class="lcl-secondary" data-lcl-reset>恢复默认</button>
        </div>
        <div id="lcl-status"></div>
      </div>`;
    document.body.appendChild(panelEl);
    statusEl = panelEl.querySelector("#lcl-status");
    coffeeListEl = panelEl.querySelector("[data-lcl-coffee-list]");
    foodListEl = panelEl.querySelector("[data-lcl-food-list]");

    panelEl.querySelector("[data-lcl-collapse]").addEventListener("click", () => {
      state.collapsed = !state.collapsed;
      panelEl.classList.toggle("lcl-collapsed", state.collapsed);
      panelEl.querySelector("[data-lcl-collapse]").textContent = state.collapsed ? "展开" : "收起";
      saveSettings();
    });
    panelEl.querySelector("[data-lcl-enabled]").addEventListener("change", (e) => {
      state.enabled = Boolean(e.target.checked);
      saveSettings();
      location.reload();
    });
    panelEl.querySelector("[data-lcl-save]").addEventListener("click", () => {
      if (state.allCoffees.length && state.bannedDrinks.size >= state.allCoffees.length) {
        setStatus("至少要保留一种咖啡。", true);
        return;
      }
      if (state.allFoods.length && state.bannedFoods.size >= state.allFoods.length) {
        setStatus("至少要保留一种食物。", true);
        return;
      }
      saveSettings();
      location.reload();
    });
    panelEl.querySelector("[data-lcl-reset]").addEventListener("click", () => {
      state.bannedDrinks = new Set(DEFAULT_BANNED_DRINKS);
      state.bannedFoods = new Set(DEFAULT_BANNED_FOODS);
      state.enabled = true;
      saveSettings();
      location.reload();
    });
    panelEl.addEventListener("change", (e) => {
      const cb = e.target.closest("input[data-supply-kind]");
      if (!cb) return;
      const set = cb.dataset.supplyKind === "coffee" ? state.bannedDrinks : state.bannedFoods;
      if (cb.checked) set.add(cb.dataset.supplyHrid);
      else set.delete(cb.dataset.supplyHrid);
      saveSettings();
      renderListCounts();
      setStatus("已修改，点“保存并刷新”生效。");
    });

    const themeObserver = new MutationObserver(() => {
      panelEl?.classList.toggle("lcl-dark", isDark());
    });
    themeObserver.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });

    renderLists();
    renderPanel();
    updateVisibility();
  }

  function renderLists() {
    if (!coffeeListEl || !foodListEl) return;
    coffeeListEl.innerHTML = state.allCoffees.length
      ? state.allCoffees
          .map(
            (c) => `<label class="lcl-item" title="${c.hrid}">
              <input type="checkbox" data-supply-kind="coffee" data-supply-hrid="${c.hrid}" ${isDrinkBanned(c.hrid) ? "checked" : ""}>
              <span>${c.name || c.hrid}</span>
            </label>`,
          )
          .join("")
      : `<div class="lcl-hint">等待页面加载咖啡列表…</div>`;
    foodListEl.innerHTML = state.allFoods.length
      ? state.allFoods
          .map(
            (f) => `<label class="lcl-item" title="${f.hrid}">
              <input type="checkbox" data-supply-kind="food" data-supply-hrid="${f.hrid}" ${isFoodBanned(f.hrid) ? "checked" : ""}>
              <span>${f.name || f.hrid}</span>
            </label>`,
          )
          .join("")
      : `<div class="lcl-hint">等待页面加载食物列表…</div>`;
    renderListCounts();
  }

  function renderListCounts() {
    if (!panelEl) return;
    const coffeeCount = panelEl.querySelector("[data-lcl-coffee-count]");
    const foodCount = panelEl.querySelector("[data-lcl-food-count]");
    if (coffeeCount) coffeeCount.textContent = `${state.bannedDrinks.size}/${state.allCoffees.length}`;
    if (foodCount) foodCount.textContent = `${state.bannedFoods.size}/${state.allFoods.length}`;
  }

  function setStatus(text, isError = false) {
    if (!statusEl) return;
    statusEl.textContent = text || "";
    statusEl.classList.toggle("lcl-error", Boolean(isError));
  }

  function renderPanel() {
    if (!statusEl) return;
    if (state.error) {
      setStatus(state.error, true);
    } else if (state.report) {
      setStatus(
        `已处理 ${state.report.total} 个方案：替换 ${state.report.adjusted} 个，隐藏 ${state.report.dropped} 个；禁用 ${state.report.bannedDrinks} 种咖啡、${state.report.bannedFoods} 种食物。`,
      );
    } else {
      setStatus(state.enabled ? "等待寻优结果…" : "已关闭，不修改结果。");
    }
    renderListCounts();
  }

  function updateVisibility() {
    if (!panelEl) return;
    panelEl.style.display = location.hash.includes("focus") ? "flex" : "none";
  }

  window.__layuSupplyLimit = {
    version: VERSION,
    get state() {
      return {
        enabled: state.enabled,
        bannedDrinks: [...state.bannedDrinks],
        bannedFoods: [...state.bannedFoods],
        report: state.report,
        error: state.error,
        evalErrors: state.evalErrors,
        coffees: state.allCoffees,
        foods: state.allFoods,
      };
    },
    async reprocess() {
      state.cache.clear();
      state.report = null;
      state.error = null;
      location.reload();
    },
  };
  window.__layuCoffeeLimit = window.__layuSupplyLimit;

  loadSettings();
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", injectPanel, { once: true });
  } else {
    injectPanel();
  }
  window.addEventListener("hashchange", updateVisibility);
  setInterval(updateVisibility, 1500);
})();
