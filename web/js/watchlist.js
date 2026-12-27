/**
 * Shared watchlist client (window.TWFWatchlist) for cross-page filtering and
 * Google Sign-In + D1 watchlist sync (/api/config, /api/me, /api/login,
 * /api/logout, /api/favourites).
 *
 * Plain script, no module system: works alongside js/common.js and degrades
 * cleanly to a silent no-op over file:// or when accounts are not configured.
 */
(function () {
  "use strict";

  const DEFAULT_GROUP = "預設";
  const GROUP_COLORS = ["red", "amber", "green", "teal", "blue", "purple", "pink"];
  const MAX_GROUPS = 20;
  const MAX_GROUP_NAME = 20;
  const CODE_RE = /^[0-9A-Z]{4,6}$/;
  const SYNC_KEY = "atlas-watchlist-sync";
  const GRP_KEY = "atlas-fav-group";
  const GSI_SRC = "https://accounts.google.com/gsi/client";
  const ALL_FILTER = Symbol("all");

  const ESC = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
  const esc = v => {
    if (window.TWF && typeof window.TWF.esc === "function") return window.TWF.esc(v);
    return v === null || v === undefined ? "" : String(v).replace(/[&<>"']/g, c => ESC[c]);
  };
  const safePicUrl = u => (typeof u === "string" && /^https?:\/\//i.test(u)) ? u : "";

  const isOffline = () =>
    (typeof location !== "undefined" && location.protocol === "file:") ||
    typeof fetch !== "function";

  const state = {
    accounts: false,
    clientId: null,
    user: null,
    favourites: [],
    groups: [],
    loading: false
  };

  let initialized = false;
  let filterState = null; // null | ALL_FILTER | { groupName: string }
  let activeReqId = 0;
  let inFlightRefresh = null;
  let pendingMutations = 0;
  let deferredRefresh = false;
  let gsiState = "idle"; // "idle" | "loading" | "ready" | "error"
  const mounts = [];
  const subscribers = new Set();

  function cloneGroups(groups) {
    return groups.map(g => {
      const out = { name: g.name, codes: g.codes.slice() };
      if (g.color) out.color = g.color;
      return out;
    });
  }

  function snapshot() {
    return {
      accounts: state.accounts,
      clientId: state.clientId,
      user: state.user ? { ...state.user } : null,
      favourites: state.favourites.slice(),
      groups: cloneGroups(state.groups),
      loading: state.loading
    };
  }

  function normalizeGroups(data) {
    if (data && Array.isArray(data.groups) && data.groups.length) {
      return data.groups.map(g => {
        const name = String(g && g.name != null ? g.name : DEFAULT_GROUP).trim() || DEFAULT_GROUP;
        const codes = Array.isArray(g && g.codes)
          ? g.codes.map(c => String(c).trim().toUpperCase()).filter(c => CODE_RE.test(c))
          : [];
        const out = { name, codes };
        const color = g && g.color ? String(g.color).trim().toLowerCase() : "";
        if (GROUP_COLORS.includes(color)) out.color = color;
        return out;
      });
    }
    if (data && Array.isArray(data.favourites)) {
      const codes = data.favourites
        .map(c => String(c).trim().toUpperCase())
        .filter(c => CODE_RE.test(c));
      return [{ name: DEFAULT_GROUP, codes }];
    }
    return [];
  }

  function flattenGroups(groups) {
    const seen = new Set();
    const out = [];
    for (const g of groups) {
      for (const c of g.codes || []) {
        if (!seen.has(c)) {
          seen.add(c);
          out.push(c);
        }
      }
    }
    return out;
  }

  function stateSignature() {
    const fg = filterState === ALL_FILTER
      ? ["all"]
      : (filterState ? ["grp", filterState.groupName] : null);
    return JSON.stringify({
      a: state.accounts,
      u: state.user ? state.user.email || state.user.name || "" : null,
      f: state.favourites,
      g: state.groups,
      fg
    });
  }

  function reconcileFilter() {
    if (!state.user) {
      filterState = null;
      return;
    }
    if (filterState === ALL_FILTER || filterState === null) return;
    const grp = state.groups.find(g => g.name === filterState.groupName);
    if (!grp || !grp.codes || grp.codes.length === 0) {
      filterState = null;
    }
  }

  function getFilter() {
    reconcileFilter();
    if (!state.user || !filterState) {
      return { active: false, codes: null, groupName: null };
    }
    if (filterState === ALL_FILTER) {
      return { active: true, codes: new Set(state.favourites), groupName: "__all__" };
    }
    const grp = state.groups.find(g => g.name === filterState.groupName);
    if (!grp || !grp.codes || grp.codes.length === 0) {
      return { active: false, codes: null, groupName: null };
    }
    return { active: true, codes: new Set(grp.codes), groupName: grp.name };
  }

  function buildMeta(filter) {
    return {
      active: filter.active,
      groupName: filter.groupName,
      codes: filter.codes,
      user: state.user ? { ...state.user } : null,
      accounts: state.accounts
    };
  }

  function notifyCallbacks() {
    const filter = getFilter();
    const meta = buildMeta(filter);
    for (const m of mounts) {
      if (typeof m.onChange === "function") {
        try { m.onChange(filter.codes, meta); } catch { /* ignore listener errors */ }
      }
    }
    for (const fn of subscribers) {
      try { fn(filter.codes, meta); } catch { /* ignore listener errors */ }
    }
  }

  function setMountMsg(m) {
    if (!m || !m.el) return;
    const msgEl = m.el.querySelector(".wl-msg");
    if (msgEl) {
      msgEl.textContent = m.error || "";
      msgEl.hidden = !m.error;
    } else {
      renderMount(m);
    }
  }

  function renderGoogleButton(gsiEl, mount) {
    if (!gsiEl || !state.clientId) return;
    if (window.google && window.google.accounts && window.google.accounts.id) {
      window.google.accounts.id.initialize({
        client_id: state.clientId,
        callback: onGoogleCredential
      });
      gsiEl.innerHTML = "";
      window.google.accounts.id.renderButton(gsiEl, {
        theme: document.documentElement.dataset.theme === "light" ? "outline" : "filled_black",
        size: "medium",
        text: "signin_with",
        shape: "pill",
        locale: "zh-TW"
      });
      return;
    }
    if (gsiState === "error") {
      mount.error = "無法載入 Google 登入";
      setMountMsg(mount);
      return;
    }
    if (gsiState === "loading") return;
    gsiState = "loading";
    const s = document.createElement("script");
    s.src = GSI_SRC;
    s.async = true;
    s.onload = () => {
      gsiState = (window.google && window.google.accounts && window.google.accounts.id) ? "ready" : "error";
      for (const m of mounts) {
        if (m.signinOpen && !state.user) {
          const el = m.el.querySelector(".wl-gsi");
          if (gsiState === "ready" && el) renderGoogleButton(el, m);
          else {
            m.error = "無法載入 Google 登入";
            setMountMsg(m);
          }
        }
      }
    };
    s.onerror = () => {
      gsiState = "error";
      for (const m of mounts) {
        if (m.signinOpen && !state.user) {
          m.error = "無法載入 Google 登入";
          setMountMsg(m);
        }
      }
    };
    document.head.appendChild(s);
  }

  function renderMount(m) {
    const el = m.el;
    if (!el) return;
    if (isOffline() || !state.accounts) {
      el.hidden = true;
      el.innerHTML = "";
      return;
    }

    // Remember focused button inside this bar so toggling filters preserves focus.
    const activeEl = document.activeElement;
    let focusSelector = null;
    if (activeEl && el.contains(activeEl)) {
      if (activeEl.hasAttribute("data-wl-all")) {
        focusSelector = { attr: "data-wl-all", val: "1" };
      } else {
        const fVal = activeEl.getAttribute("data-wl-filter");
        const aVal = activeEl.getAttribute("data-wl-action");
        if (fVal !== null) focusSelector = { attr: "data-wl-filter", val: fVal, nonAll: true };
        else if (aVal !== null) focusSelector = { attr: "data-wl-action", val: aVal };
      }
    }

    el.hidden = false;

    if (!state.user) {
      el.innerHTML =
        `<div class="wl-bar wl-signed-out">` +
          `<button type="button" class="btn btn-sm wl-signin" data-wl-action="signin"${m.signinOpen ? " hidden" : ""}>☆ 登入同步自選</button>` +
          `<div class="wl-gsi"${m.signinOpen ? "" : " hidden"}></div>` +
          `<button type="button" class="btn btn-xs wl-cancel" data-wl-action="cancel-signin" aria-label="取消登入"${m.signinOpen ? "" : " hidden"}>取消</button>` +
          `<span class="wl-msg" role="status" aria-live="polite"${m.error ? "" : " hidden"}>${esc(m.error || "")}</span>` +
        `</div>`;
      if (m.signinOpen) {
        renderGoogleButton(el.querySelector(".wl-gsi"), m);
      }
      if (focusSelector) {
        for (const btn of el.querySelectorAll(`[${focusSelector.attr}]`)) {
          if (btn.getAttribute(focusSelector.attr) === focusSelector.val && !btn.hidden) {
            if (typeof btn.focus === "function") btn.focus();
            break;
          }
        }
      }
      return;
    }

    reconcileFilter();
    const isAll = filterState === ALL_FILTER;
    const activeGroupName = (filterState && filterState !== ALL_FILTER) ? filterState.groupName : null;
    const nonEmpty = state.groups.filter(g => g.codes && g.codes.length > 0);
    const chipsHtml = [
      `<button type="button" class="wl-chip" data-wl-filter="__all__" data-wl-all="1" aria-pressed="${isAll ? "true" : "false"}">` +
        `我的自選 <span class="wl-cnt num">${state.favourites.length}</span>` +
      `</button>`,
      ...nonEmpty.map(g => {
        const colAttr = g.color ? ` data-color="${esc(g.color)}"` : "";
        const dot = g.color ? `<span class="wl-dot" aria-hidden="true"></span>` : "";
        return (
          `<button type="button" class="wl-chip" data-wl-filter="${esc(g.name)}"${colAttr} aria-pressed="${activeGroupName === g.name ? "true" : "false"}">` +
            `${dot}<span class="wl-gname">${esc(g.name)}</span> <span class="wl-cnt num">${g.codes.length}</span>` +
          `</button>`
        );
      })
    ].join("");

    const pic = safePicUrl(state.user.picture);
    const uname = state.user.name || state.user.email || "";
    const userHtml =
      `<span class="wl-user">` +
        (pic ? `<img class="wl-avatar" src="${esc(pic)}" alt="" referrerpolicy="no-referrer">` : "") +
        `<span class="wl-uname">${esc(uname)}</span>` +
        `<a class="wl-manage" href="stock.html">管理自選</a>` +
        `<button type="button" class="btn btn-xs wl-signout" data-wl-action="signout">登出</button>` +
      `</span>` +
      `<span class="wl-msg" role="status" aria-live="polite"${m.error ? "" : " hidden"}>${esc(m.error || "")}</span>`;

    el.innerHTML = `<div class="wl-bar" role="group" aria-label="自選股篩選">${chipsHtml}${userHtml}</div>`;

    if (focusSelector) {
      for (const btn of el.querySelectorAll(`[${focusSelector.attr}]`)) {
        if (focusSelector.nonAll && btn.hasAttribute("data-wl-all")) continue;
        if (btn.getAttribute(focusSelector.attr) === focusSelector.val) {
          if (typeof btn.focus === "function") btn.focus();
          break;
        }
      }
    }
  }

  function renderAllMounts() {
    for (const m of mounts) renderMount(m);
  }

  function applyUserPayload(data) {
    if (data && data.user) {
      state.user = {
        email: data.user.email || null,
        name: data.user.name || null,
        picture: data.user.picture || null
      };
      state.groups = normalizeGroups(data);
      state.favourites = Array.isArray(data.favourites)
        ? data.favourites.map(c => String(c).trim().toUpperCase()).filter(c => CODE_RE.test(c))
        : flattenGroups(state.groups);
      for (const m of mounts) {
        m.signinOpen = false;
        m.error = "";
      }
    } else {
      state.user = null;
      state.groups = [];
      state.favourites = [];
      filterState = null;
      for (const m of mounts) {
        m.error = "";
      }
    }
    reconcileFilter();
  }

  async function apiFetch(path, opts = {}) {
    return fetch("api/" + path, {
      credentials: "same-origin",
      cache: "no-store",
      ...opts,
      headers: {
        "Content-Type": "application/json",
        ...(opts.headers || {})
      }
    });
  }

  function finishMutation(ok) {
    pendingMutations = Math.max(0, pendingMutations - 1);
    if (pendingMutations === 0) {
      state.loading = false;
      if (deferredRefresh) {
        deferredRefresh = false;
        if (ok) refresh({ force: true });
      }
    }
  }

  async function onGoogleCredential(resp) {
    if (isOffline()) return;
    const reqId = ++activeReqId;
    inFlightRefresh = null;
    pendingMutations++;
    let ok = false;
    try {
      const r = await apiFetch("login", {
        method: "POST",
        body: JSON.stringify({ credential: resp && resp.credential })
      });
      if (reqId !== activeReqId) return;
      if (!r.ok) throw new Error("login failed");
      const data = await r.json();
      if (reqId !== activeReqId) return;
      ok = true;
      const focusedMounts = mounts.filter(m => m.el && m.el.contains(document.activeElement));
      applyUserPayload(data);
      writeSyncTimestamp();
      renderAllMounts();
      for (const m of focusedMounts) {
        const firstChip = m.el.querySelector('[data-wl-all="1"]');
        if (firstChip && typeof firstChip.focus === "function") firstChip.focus();
      }
      notifyCallbacks();
    } catch {
      if (reqId !== activeReqId) return;
      for (const m of mounts) {
        m.error = "登入失敗，請再試一次";
        setMountMsg(m);
      }
    } finally {
      finishMutation(ok);
    }
  }

  async function signOut() {
    if (isOffline()) return false;
    const reqId = ++activeReqId;
    inFlightRefresh = null;
    pendingMutations++;
    let ok = false;
    const focusedMounts = mounts.filter(m => m.el && m.el.contains(document.activeElement));
    try {
      const r = await apiFetch("logout", { method: "POST", body: "{}" });
      if (reqId !== activeReqId) return false;
      if (!r.ok) throw new Error("logout failed");
      ok = true;
      if (window.google && window.google.accounts && window.google.accounts.id &&
          typeof window.google.accounts.id.disableAutoSelect === "function") {
        try { window.google.accounts.id.disableAutoSelect(); } catch { /* ignore */ }
      }
      applyUserPayload(null);
      writeSyncTimestamp();
      renderAllMounts();
      for (const m of focusedMounts) {
        const signinBtn = m.el.querySelector('[data-wl-action="signin"]');
        if (signinBtn && !signinBtn.hidden && typeof signinBtn.focus === "function") signinBtn.focus();
      }
      notifyCallbacks();
      return true;
    } catch {
      if (reqId !== activeReqId) return false;
      for (const m of mounts) {
        m.error = "登出失敗，請再試一次";
        setMountMsg(m);
      }
      return false;
    } finally {
      finishMutation(ok);
    }
  }

  function writeSyncTimestamp() {
    try {
      localStorage.setItem(SYNC_KEY, String(Date.now()));
    } catch { /* storage may be unavailable */ }
  }

  async function runRefresh(reqId) {
    const prevSig = stateSignature();
    state.loading = true;
    try {
      const cfgRes = await apiFetch("config");
      if (reqId !== activeReqId) return snapshot();
      if (!cfgRes.ok) throw new Error("config transient failure");
      const cfg = await cfgRes.json();
      if (reqId !== activeReqId) return snapshot();

      if (!cfg || !cfg.accounts || !cfg.googleClientId) {
        state.accounts = false;
        state.clientId = null;
        applyUserPayload(null);
      } else {
        state.accounts = true;
        state.clientId = cfg.googleClientId;
        const meRes = await apiFetch("me");
        if (reqId !== activeReqId) return snapshot();
        if (meRes.ok) {
          const meData = await meRes.json();
          if (reqId !== activeReqId) return snapshot();
          applyUserPayload(meData);
        } else if (meRes.status === 401 || meRes.status === 403) {
          applyUserPayload(null);
        } else {
          throw new Error("me transient failure");
        }
      }
    } catch {
      if (reqId !== activeReqId) return snapshot();
      // Preserve existing user/groups/filter on transient network or 5xx errors.
      for (const m of mounts) m.error = "無法連線同步自選";
    } finally {
      if (reqId === activeReqId) {
        state.loading = false;
        initialized = true;
      }
    }

    if (reqId === activeReqId) {
      renderAllMounts();
      if (stateSignature() !== prevSig) {
        notifyCallbacks();
      }
    }
    return snapshot();
  }

  function refresh(opts = {}) {
    if (isOffline()) {
      state.accounts = false;
      state.clientId = null;
      state.loading = false;
      applyUserPayload(null);
      initialized = true;
      renderAllMounts();
      return Promise.resolve(snapshot());
    }
    if (pendingMutations > 0) {
      deferredRefresh = true;
      return inFlightRefresh || Promise.resolve(snapshot());
    }
    if (inFlightRefresh && !opts.force) {
      return inFlightRefresh;
    }
    const reqId = ++activeReqId;
    const p = runRefresh(reqId).finally(() => {
      if (inFlightRefresh === p) inFlightRefresh = null;
    });
    inFlightRefresh = p;
    return p;
  }

  function applyFilterState(nextState) {
    filterState = nextState;
    reconcileFilter();
    renderAllMounts();
    notifyCallbacks();
    return getFilter();
  }

  function setFilterGroup(groupName) {
    if (!state.user || groupName === null || groupName === undefined || groupName === "") {
      return applyFilterState(null);
    }
    const target = String(groupName);
    const grp = state.groups.find(g => g.name === target && g.codes && g.codes.length > 0);
    return applyFilterState(grp ? { groupName: grp.name } : null);
  }

  function setFilter(groupNameOrAll) {
    if (!state.user || groupNameOrAll === null || groupNameOrAll === undefined ||
        groupNameOrAll === "" || groupNameOrAll === false) {
      return applyFilterState(null);
    }
    if (groupNameOrAll === "__all__") {
      return applyFilterState(ALL_FILTER);
    }
    return setFilterGroup(groupNameOrAll);
  }

  function handleContainerClick(ev) {
    const target = ev.target;
    if (!target || !target.closest) return;

    const filterBtn = target.closest("[data-wl-filter]");
    if (filterBtn && ev.currentTarget.contains(filterBtn)) {
      if (filterBtn.hasAttribute("data-wl-all")) {
        applyFilterState(filterState === ALL_FILTER ? null : ALL_FILTER);
      } else {
        const val = filterBtn.getAttribute("data-wl-filter");
        const isSame = filterState && filterState !== ALL_FILTER && filterState.groupName === val;
        setFilterGroup(isSame ? null : val);
      }
      return;
    }

    const actionBtn = target.closest("[data-wl-action]");
    if (actionBtn && ev.currentTarget.contains(actionBtn)) {
      const action = actionBtn.getAttribute("data-wl-action");
      const mount = mounts.find(m => m.el === ev.currentTarget);
      if (action === "signin" && mount) {
        if (gsiState === "error") gsiState = "idle";
        mount.signinOpen = true;
        mount.error = "";
        renderMount(mount);
        const cancelBtn = mount.el.querySelector('[data-wl-action="cancel-signin"]');
        if (cancelBtn && !cancelBtn.hidden && typeof cancelBtn.focus === "function") {
          cancelBtn.focus();
        }
      } else if (action === "cancel-signin" && mount) {
        mount.signinOpen = false;
        mount.error = "";
        renderMount(mount);
        const signinBtn = mount.el.querySelector('[data-wl-action="signin"]');
        if (signinBtn && !signinBtn.hidden && typeof signinBtn.focus === "function") {
          signinBtn.focus();
        }
      } else if (action === "signout") {
        signOut();
      }
    }
  }

  function mountFilterBar(containerEl, opts = {}) {
    if (!containerEl) {
      return {
        unmount() {},
        refresh: () => refresh({ force: true }),
        getFilter
      };
    }

    let mount = mounts.find(m => m.el === containerEl);
    if (mount) {
      mount.onChange = typeof opts.onChange === "function" ? opts.onChange : mount.onChange;
    } else {
      mount = {
        el: containerEl,
        onChange: typeof opts.onChange === "function" ? opts.onChange : null,
        signinOpen: false,
        error: "",
        onClick: handleContainerClick
      };
      containerEl.addEventListener("click", mount.onClick);
      mounts.push(mount);
    }

    renderMount(mount);
    if (!initialized && !isOffline()) {
      refresh();
    }

    return {
      unmount() {
        const idx = mounts.indexOf(mount);
        if (idx >= 0) mounts.splice(idx, 1);
        containerEl.removeEventListener("click", mount.onClick);
      },
      refresh: () => refresh({ force: true }),
      getFilter
    };
  }

  async function toggleCode(code, groupName) {
    if (isOffline() || !state.user) return null;
    const norm = String(code || "").trim().toUpperCase();
    if (!CODE_RE.test(norm)) return null;

    let groups = cloneGroups(state.groups);
    if (!groups.length) groups = [{ name: DEFAULT_GROUP, codes: [] }];

    let targetIdx = -1;
    if (groupName) {
      const want = String(groupName).trim();
      targetIdx = groups.findIndex(g => g.name === want);
      if (targetIdx < 0 && want && want.length <= MAX_GROUP_NAME && groups.length < MAX_GROUPS) {
        groups.push({ name: want, codes: [] });
        targetIdx = groups.length - 1;
      }
    } else {
      let saved = null;
      try { saved = localStorage.getItem(GRP_KEY); } catch { /* ignore */ }
      if (saved) targetIdx = groups.findIndex(g => g.name === saved);
    }
    if (targetIdx < 0) targetIdx = 0;

    const grp = groups[targetIdx];
    const exists = grp.codes.includes(norm);
    grp.codes = exists ? grp.codes.filter(c => c !== norm) : [...grp.codes, norm];

    const reqId = ++activeReqId;
    inFlightRefresh = null;
    pendingMutations++;
    let ok = false;
    try {
      const r = await apiFetch("favourites", {
        method: "PUT",
        body: JSON.stringify({ groups })
      });
      if (reqId !== activeReqId) return null;
      if (!r.ok) return null;
      const data = await r.json();
      if (reqId !== activeReqId) return null;
      ok = true;
      state.groups = normalizeGroups(data);
      state.favourites = Array.isArray(data.favourites)
        ? data.favourites.map(c => String(c).trim().toUpperCase()).filter(c => CODE_RE.test(c))
        : flattenGroups(state.groups);
      for (const m of mounts) m.error = "";
      reconcileFilter();
      writeSyncTimestamp();
      renderAllMounts();
      notifyCallbacks();
      return {
        added: !exists,
        favourites: state.favourites.slice(),
        groups: cloneGroups(state.groups)
      };
    } catch {
      return null;
    } finally {
      finishMutation(ok);
    }
  }

  function notifyUpdated(opts = {}) {
    writeSyncTimestamp();
    if (opts && opts.skipFetch) {
      renderAllMounts();
      notifyCallbacks();
      return Promise.resolve(snapshot());
    }
    return refresh({ force: true });
  }

  function subscribe(fn) {
    if (typeof fn !== "function") return () => {};
    subscribers.add(fn);
    return () => subscribers.delete(fn);
  }

  if (typeof window !== "undefined") {
    window.addEventListener("pageshow", ev => {
      if (ev && ev.persisted && !isOffline()) refresh({ force: true });
    });
    window.addEventListener("storage", ev => {
      if (ev && ev.key === SYNC_KEY && !isOffline()) refresh({ force: true });
    });
  }
  if (typeof document !== "undefined") {
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "visible" && initialized && !isOffline()) {
        refresh({ force: true });
      }
    });
  }

  window.TWFWatchlist = {
    refresh: () => refresh({ force: true }),
    getState: snapshot,
    getFilter,
    setFilter,
    mountFilterBar,
    toggleCode,
    notifyUpdated,
    subscribe
  };
})();
