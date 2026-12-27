/**
 * Accounts backend (server/account.mjs, served by functions/api/[route].js).
 *
 * Runs the real handlers against:
 *   - a D1 stand-in over node:sqlite, so every SQL statement actually executes;
 *   - ID tokens signed here with a throwaway RSA key, offered to the verifier
 *     as the "Google" key set. A token Google did not sign (wrong key), for
 *     another client, expired, or from another issuer must be refused.
 */
"use strict";

const path = require("path");
const { pathToFileURL } = require("url");

const ORIGIN = "https://atlas.example";
const CLIENT_ID = "test-client.apps.googleusercontent.com";

function d1(sqlite) {
  const db = new sqlite.DatabaseSync(":memory:");
  return {
    prepare(sql) {
      let args = [];
      const stmt = {
        bind(...a) { args = a; return stmt; },
        async first() { return db.prepare(sql).get(...args) || null; },
        async run() { db.prepare(sql).run(...args); return { success: true }; },
        async all() { return { results: db.prepare(sql).all(...args) }; }
      };
      return stmt;
    }
  };
}

const b64url = buf => Buffer.from(buf).toString("base64url");

async function signer() {
  const kp = await crypto.subtle.generateKey(
    { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
    true, ["sign", "verify"]);
  const jwk = { ...(await crypto.subtle.exportKey("jwk", kp.publicKey)), kid: "k1", alg: "RS256", use: "sig" };
  const sign = async (claims, { kid = "k1", key = kp.privateKey } = {}) => {
    const head = b64url(JSON.stringify({ alg: "RS256", kid, typ: "JWT" }));
    const body = b64url(JSON.stringify(claims));
    const sig = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, new TextEncoder().encode(head + "." + body));
    return `${head}.${body}.${b64url(sig)}`;
  };
  return { jwk, sign };
}

const claimsFor = (over = {}) => {
  const t = Math.floor(Date.now() / 1000);
  return { iss: "https://accounts.google.com", aud: CLIENT_ID, sub: "g-123", email: "a@example.com",
           name: "Ann", picture: "https://example.com/p.png", iat: t - 10, exp: t + 3600, ...over };
};

function req(method, route, { body, cookie, origin = ORIGIN, type = "application/json" } = {}) {
  const headers = {};
  if (body !== undefined) headers["Content-Type"] = type;
  if (cookie) headers.Cookie = cookie;
  if (origin) headers.Origin = origin;
  return new Request(`${ORIGIN}/api/${route}`, {
    method, headers, body: body === undefined ? undefined : (typeof body === "string" ? body : JSON.stringify(body))
  });
}

module.exports = {
  name: "accounts backend — Google sign-in, sessions, favourites",

  needs() {
    try { require("node:sqlite"); } catch { return "node:sqlite unavailable (needs Node 22.5+)"; }
    return null;
  },

  async run(t) {
    const sqlite = require("node:sqlite");
    const acc = await import(pathToFileURL(path.join(__dirname, "..", "..", "server", "account.mjs")).href);
    const { jwk, sign } = await signer();
    const other = await signer();                       // a key Google never published
    const env = { DB: d1(sqlite), GOOGLE_CLIENT_ID: CLIENT_ID };
    const opts = { getKeys: async () => [jwk] };
    const call = (route, r, e = env) => acc.handle(route, { request: r, env: e }, opts);
    const body = async r => r.json();

    // ── config / not configured ──
    let r = await call("config", req("GET", "config"), {});
    t.eq("config without bindings reports accounts off", await body(r), { googleClientId: null, accounts: false });
    r = await call("me", req("GET", "me"), {});
    t.eq("API answers 503 until DB + client ID are set", r.status, 503);
    r = await call("config", req("GET", "config"));
    t.eq("config exposes the public client ID", (await body(r)).googleClientId, CLIENT_ID);

    // ── token verification ──
    const reject = async (label, token) => {
      const res = await call("login", req("POST", "login", { body: { credential: token } }));
      t.eq(`login refuses ${label}`, res.status, 401);
    };
    await reject("a token signed by another key", await other.sign(claimsFor()));
    await reject("an unknown key id", await sign(claimsFor(), { kid: "nope" }));
    await reject("another app's token", await sign(claimsFor({ aud: "someone-else" })));
    await reject("an expired token", await sign(claimsFor({ exp: Math.floor(Date.now() / 1000) - 3600 })));
    await reject("a non-Google issuer", await sign(claimsFor({ iss: "https://evil.example" })));
    await reject("garbage", "not.a.jwt");
    const tampered = (await sign(claimsFor())).split(".");
    tampered[1] = b64url(JSON.stringify(claimsFor({ sub: "admin" })));
    await reject("a tampered payload", tampered.join("."));

    r = await call("login", req("POST", "login", { body: { credential: await sign(claimsFor()) }, origin: "https://evil.example" }));
    t.eq("login refuses a cross-site origin", r.status, 403);
    r = await call("login", req("POST", "login", { body: "credential=x", type: "application/x-www-form-urlencoded" }));
    t.eq("login refuses a form post", r.status, 403);

    // ── sign in ──
    r = await call("login", req("POST", "login", { body: { credential: await sign(claimsFor()) } }));
    t.eq("valid Google token signs in", r.status, 200);
    const setCookie = r.headers.get("Set-Cookie") || "";
    t.ok("session cookie is HttpOnly, Secure, SameSite=Lax",
      /HttpOnly/.test(setCookie) && /Secure/.test(setCookie) && /SameSite=Lax/.test(setCookie), setCookie.replace(/=[0-9a-f]{64}/, "=…"));
    const cookie = setCookie.split(";")[0];
    t.eq("login returns the profile and an empty default group", await body(r),
      { user: { email: "a@example.com", name: "Ann", picture: "https://example.com/p.png" },
        favourites: [], groups: [{ name: "預設", codes: [] }] });
    const stored = await env.DB.prepare("SELECT token_hash FROM sessions").first();
    t.ok("only a hash of the session token is stored", stored && !cookie.includes(stored.token_hash));

    r = await call("me", req("GET", "me", { cookie }));
    t.eq("me with the cookie", (await body(r)).user.email, "a@example.com");
    t.eq("me 200 sets Cache-Control: no-store", r.headers.get("Cache-Control"), "no-store");
    r = await call("me", req("GET", "me"));
    t.eq("me without a cookie is 401", r.status, 401);
    t.eq("me 401 sets Cache-Control: no-store", r.headers.get("Cache-Control"), "no-store");
    r = await call("me", req("GET", "me", { cookie: "atlas_session=" + "0".repeat(64) }));
    t.eq("me with a made-up token is 401", r.status, 401);

    // ── favourites (legacy flat codes + groups) ──
    r = await call("favourites", req("PUT", "favourites", { body: { codes: ["2330", "6488", "2330", " 0050 ", "00631L", "00937B", "2881A"] }, cookie }));
    t.eq("favourites saved, normalised, de-duplicated across stocks & ETFs", await body(r),
      { favourites: ["2330", "6488", "0050", "00631L", "00937B", "2881A"],
        groups: [{ name: "預設", codes: ["2330", "6488", "0050", "00631L", "00937B", "2881A"] }] });
    t.eq("cleanFavourites rejects null/non-primitive elements", (() => {
      try { acc.cleanFavourites([null]); return false; } catch { return true; }
    })(), true);
    r = await call("favourites", req("PUT", "favourites", { body: { codes: ["2330", "6488", "2330", " 0050 "] }, cookie }));
    t.eq("favourites reset for persistence check", (await body(r)).favourites, ["2330", "6488", "0050"]);
    r = await call("me", req("GET", "me", { cookie }));
    t.eq("favourites persist", (await body(r)).favourites, ["2330", "6488", "0050"]);

    r = await call("favourites", req("PUT", "favourites", {
      body: { groups: [{ name: " 核心 ", codes: ["2330", "2317", "2330"] }, { name: "半導體", codes: ["2330", " 6488 "] }] },
      cookie
    }));
    t.eq("groups saved, normalised, same code allowed across groups", await body(r), {
      favourites: ["2330", "2317", "6488"],
      groups: [{ name: "核心", codes: ["2330", "2317"] }, { name: "半導體", codes: ["2330", "6488"] }]
    });
    r = await call("me", req("GET", "me", { cookie }));
    t.eq("groups persist", (await body(r)).groups,
      [{ name: "核心", codes: ["2330", "2317"] }, { name: "半導體", codes: ["2330", "6488"] }]);

    r = await call("favourites", req("PUT", "favourites", {
      body: { groups: [{ name: "核心", codes: ["2330"], color: " BLUE " }, { name: "半導體", codes: ["6488"], color: "" }] },
      cookie
    }));
    t.eq("group colors saved and normalised; empty color omitted", (await body(r)).groups,
      [{ name: "核心", codes: ["2330"], color: "blue" }, { name: "半導體", codes: ["6488"] }]);
    r = await call("favourites", req("PUT", "favourites", {
      body: { groups: [{ name: "核心", codes: [], color: "neon" }] }, cookie
    }));
    t.eq("invalid group color rejected", r.status, 400);

    // Legacy flat array already in DB reads back as the default group
    await env.DB.prepare("UPDATE users SET favourites = ? WHERE id = ?").bind(JSON.stringify(["2330", "6488", "0050"]), "g-123").run();
    const legacy = await body(await call("me", req("GET", "me", { cookie })));
    t.eq("legacy flat DB row reads as default group", [legacy.favourites, legacy.groups],
      [["2330", "6488", "0050"], [{ name: "預設", codes: ["2330", "6488", "0050"] }]]);

    // Corrupt stored D1 rows filter out null / invalid entries via CODE_RE
    await env.DB.prepare("UPDATE users SET favourites = ? WHERE id = ?")
      .bind(JSON.stringify([{ name: "核心", codes: [null, " 2330 ", "bad!", 1234, "2330"] }]), "g-123").run();
    const corrupt = await body(await call("me", req("GET", "me", { cookie })));
    t.eq("corrupt stored D1 group codes filtered against CODE_RE",
      [corrupt.favourites, corrupt.groups],
      [["2330", "1234"], [{ name: "核心", codes: ["2330", "1234"] }]]);
    await env.DB.prepare("UPDATE users SET favourites = ? WHERE id = ?").bind(JSON.stringify(["2330", "6488", "0050"]), "g-123").run();

    r = await call("favourites", req("PUT", "favourites", { body: { groups: [{ name: "  ", codes: [] }] }, cookie }));
    t.eq("empty group name rejected", r.status, 400);
    r = await call("favourites", req("PUT", "favourites", { body: { groups: [{ name: "A", codes: [] }, { name: "A", codes: [] }] }, cookie }));
    t.eq("duplicate group name rejected", r.status, 400);
    r = await call("favourites", req("PUT", "favourites", { body: { groups: [{ name: "x".repeat(21), codes: [] }] }, cookie }));
    t.eq("overlong group name rejected", r.status, 400);
    r = await call("favourites", req("PUT", "favourites", { body: { groups: Array.from({ length: 21 }, (_, i) => ({ name: `G${i}`, codes: [] })) }, cookie }));
    t.eq("more than 20 groups rejected", r.status, 400);

    r = await call("favourites", req("PUT", "favourites", { body: { codes: ["2330; DROP TABLE users"] }, cookie }));
    t.eq("non-code rejected", r.status, 400);
    r = await call("favourites", req("PUT", "favourites", { body: { codes: Array.from({ length: 101 }, (_, i) => String(1000 + i)) }, cookie }));
    t.eq("more than 100 rejected", r.status, 400);
    r = await call("favourites", req("PUT", "favourites", { body: { codes: ["2317"] } }));
    t.eq("favourites need a session", r.status, 401);
    r = await call("favourites", req("PUT", "favourites", { body: { codes: ["2317"] }, cookie, origin: "https://evil.example" }));
    t.eq("favourites refuse a cross-site origin", r.status, 403);

    // ── a second user is separate; re-login keeps the list ──
    const c2 = (await call("login", req("POST", "login", { body: { credential: await sign(claimsFor({ sub: "g-456", email: "b@example.com" })) } })))
      .headers.get("Set-Cookie").split(";")[0];
    t.eq("another user starts empty", (await body(await call("me", req("GET", "me", { cookie: c2 })))).favourites, []);
    const c3 = (await call("login", req("POST", "login", { body: { credential: await sign(claimsFor({ name: "Ann B." })) } })))
      .headers.get("Set-Cookie").split(";")[0];
    const again = await body(await call("me", req("GET", "me", { cookie: c3 })));
    t.eq("signing in again keeps the list and updates the profile", [again.favourites, again.user.name],
      [["2330", "6488", "0050"], "Ann B."]);

    // ── logout / expiry ──
    r = await call("logout", req("POST", "logout", { body: {}, cookie }));
    t.ok("logout clears the cookie", /Max-Age=0/.test(r.headers.get("Set-Cookie") || ""));
    t.eq("the old session no longer works", (await call("me", req("GET", "me", { cookie }))).status, 401);
    t.eq("other sessions of the same user survive", (await call("me", req("GET", "me", { cookie: c3 }))).status, 200);
    await env.DB.prepare("UPDATE sessions SET expires_at = 0").run();
    t.eq("an expired session is refused", (await call("me", req("GET", "me", { cookie: c3 }))).status, 401);

    t.eq("unknown route is 404", (await call("nope", req("GET", "nope"))).status, 404);
    t.eq("unknown method is 405", (await call("me", req("DELETE", "me", { cookie: c2 }))).status, 405);

    // ── window.TWFWatchlist client tests ─────────────────────
    let jsdomMod;
    try { jsdomMod = require("jsdom"); } catch { jsdomMod = null; }
    if (!jsdomMod) {
      t.skip("TWFWatchlist DOM tests skipped", "jsdom not installed");
      return;
    }

    const fs = require("fs");
    const { JSDOM, VirtualConsole } = jsdomMod;
    const commonJs = fs.readFileSync(path.join(__dirname, "..", "..", "web", "js", "common.js"), "utf8");
    const watchlistJs = fs.readFileSync(path.join(__dirname, "..", "..", "web", "js", "watchlist.js"), "utf8");
    const sleep = ms => new Promise(res => setTimeout(res, ms));
    const pageHtml = () =>
      `<!DOCTYPE html><html><body><div id="wl" hidden></div>` +
      `<script>${commonJs}</script><script>${watchlistJs}</script></body></html>`;

    // 1) file:// guard: zero network requests, zero errors, bar stays hidden
    {
      const fetches = [];
      const errors = [];
      const vc = new VirtualConsole();
      vc.on("jsdomError", e => errors.push(e.message));
      const dom = new JSDOM(pageHtml(), {
        url: "file:///tmp/screener.html",
        runScripts: "dangerously",
        virtualConsole: vc,
        beforeParse(win) {
          win.fetch = (...args) => { fetches.push(args); return Promise.reject(new Error("no network")); };
        }
      });
      try {
        const wl = dom.window.TWFWatchlist;
        const el = dom.window.document.getElementById("wl");
        const changes = [];
        wl.mountFilterBar(el, { onChange: (codes, meta) => changes.push({ codes, meta }) });
        await wl.refresh();
        t.eq("TWFWatchlist file:// guard issues zero fetch requests", fetches.length, 0);
        t.eq("TWFWatchlist file:// guard has zero jsdom errors", errors, []);
        t.eq("TWFWatchlist file:// keeps container hidden", el.hidden, true);
        t.eq("TWFWatchlist file:// filter inactive", wl.getFilter(), { active: false, codes: null, groupName: null });
      } finally { dom.window.close(); }
    }

    // 2) accounts: false keeps bar hidden and skips /api/me
    {
      const urls = [];
      const dom = new JSDOM(pageHtml(), {
        url: "https://atlas.example/screener.html",
        runScripts: "dangerously",
        beforeParse(win) {
          win.fetch = async u => {
            urls.push(String(u));
            return { ok: true, status: 200, json: async () => ({ accounts: false, googleClientId: null }) };
          };
        }
      });
      try {
        const wl = dom.window.TWFWatchlist;
        const el = dom.window.document.getElementById("wl");
        wl.mountFilterBar(el);
        await sleep(30);
        t.eq("accounts:false fetches only api/config", urls, ["api/config"]);
        t.eq("accounts:false keeps container hidden", [el.hidden, el.innerHTML], [true, ""]);
      } finally { dom.window.close(); }
    }

    // 3) accounts: true signed-out prompt -> Google Sign-In trigger -> login
    {
      let signedIn = false;
      const gsiCalls = [];
      const dom = new JSDOM(pageHtml(), {
        url: "https://atlas.example/market.html",
        runScripts: "dangerously",
        beforeParse(win) {
          win.google = {
            accounts: {
              id: {
                initialize(cfg) { gsiCalls.push({ init: cfg }); },
                renderButton(el, opts) { gsiCalls.push({ el, opts }); el.innerHTML = '<button id="mock-gsi">G</button>'; },
                disableAutoSelect() {}
              }
            }
          };
          win.fetch = async (u, opts = {}) => {
            const url = String(u);
            if (url === "api/config") {
              return { ok: true, status: 200, json: async () => ({ accounts: true, googleClientId: CLIENT_ID }) };
            }
            if (url === "api/me") {
              if (!signedIn) return { ok: false, status: 401, json: async () => ({ error: "not signed in" }) };
              return {
                ok: true, status: 200,
                json: async () => ({
                  user: { name: "Ann", email: "a@example.com", picture: "https://example.com/p.png" },
                  favourites: ["2330"],
                  groups: [{ name: "預設", codes: ["2330"] }]
                })
              };
            }
            if (url === "api/login" && opts.method === "POST") {
              signedIn = true;
              return {
                ok: true, status: 200,
                json: async () => ({
                  user: { name: "Ann", email: "a@example.com", picture: "https://example.com/p.png" },
                  favourites: ["2330"],
                  groups: [{ name: "預設", codes: ["2330"] }]
                })
              };
            }
            return { ok: false, status: 404, json: async () => ({}) };
          };
        }
      });
      try {
        const wl = dom.window.TWFWatchlist;
        const doc = dom.window.document;
        const el = doc.getElementById("wl");
        const events = [];
        wl.mountFilterBar(el, { onChange: (codes, meta) => events.push({ codes: codes ? [...codes] : null, meta }) });
        await sleep(30);
        const signinBtn = el.querySelector(".wl-signin");
        t.ok("signed-out bar is visible with sign-in prompt", !el.hidden && signinBtn && signinBtn.textContent.includes("登入同步自選"));
        signinBtn.focus();
        signinBtn.click();
        const cancelBtn = el.querySelector('[data-wl-action="cancel-signin"]');
        t.ok("clicking sign-in prompt reveals GSI container, cancel button, and moves focus to cancel",
          !el.querySelector(".wl-gsi").hidden && gsiCalls.length === 2 && !!el.querySelector("#mock-gsi") &&
          cancelBtn && !cancelBtn.hidden && doc.activeElement === cancelBtn);
        cancelBtn.click();
        const signinBtn2 = el.querySelector(".wl-signin");
        t.ok("clicking cancel hides GSI container and restores focus to sign-in button",
          el.querySelector(".wl-gsi").hidden && !signinBtn2.hidden && doc.activeElement === signinBtn2);
        signinBtn2.click();
        await gsiCalls[gsiCalls.length - 2].init.callback({ credential: "fake-jwt" });
        t.eq("completing Google login updates state and renders 我的自選 chip",
          [wl.getState().user.name, el.querySelector('[data-wl-filter="__all__"]').textContent.trim().replace(/\s+/g, " ")],
          ["Ann", "我的自選 1"]);
      } finally { dom.window.close(); }
    }

    // 4) Signed-in all/group filtering, XSS escaping, storage sync, and toggleCode
    {
      let mePayload = {
        user: { name: '<b>"Ann"</b>', email: "a@example.com", picture: "javascript:alert(1)" },
        favourites: ["2330", "0050", "00631L"],
        groups: [
          { name: "核心", codes: ["2330", "0050"], color: "blue" },
          { name: '<img src=x onerror="window.__xss=1">', codes: ["00631L"], color: "green" },
          { name: "空群組", codes: [], color: "red" }
        ]
      };
      const fetchCalls = [];
      const dom = new JSDOM(pageHtml(), {
        url: "https://atlas.example/screener.html",
        runScripts: "dangerously",
        beforeParse(win) {
          win.fetch = async (u, opts = {}) => {
            fetchCalls.push({ url: String(u), opts });
            if (String(u) === "api/config") {
              return { ok: true, status: 200, json: async () => ({ accounts: true, googleClientId: CLIENT_ID }) };
            }
            if (String(u) === "api/me") {
              return { ok: true, status: 200, json: async () => mePayload };
            }
            if (String(u) === "api/favourites" && opts.method === "PUT") {
              const parsed = JSON.parse(opts.body);
              const favs = [];
              for (const g of parsed.groups) for (const c of g.codes) if (!favs.includes(c)) favs.push(c);
              mePayload = { ...mePayload, favourites: favs, groups: parsed.groups };
              return { ok: true, status: 200, json: async () => ({ favourites: favs, groups: parsed.groups }) };
            }
            return { ok: false, status: 404, json: async () => ({}) };
          };
        }
      });
      try {
        const win = dom.window;
        const doc = win.document;
        const wl = win.TWFWatchlist;
        const el = doc.getElementById("wl");
        const log = [];
        wl.mountFilterBar(el, {
          onChange: (codes, meta) => log.push({
            codes: codes ? [...codes] : null,
            active: meta.active,
            groupName: meta.groupName
          })
        });
        await sleep(30);

        const meCall = fetchCalls.find(c => c.url === "api/me");
        t.eq("api/me fetch uses credentials: same-origin and cache: no-store",
          [meCall.opts.credentials, meCall.opts.cache], ["same-origin", "no-store"]);

        const chips = [...el.querySelectorAll(".wl-chip")];
        t.eq("renders 我的自選 + 2 non-empty groups (skips empty group)", chips.length, 3);
        t.eq("XSS: zero injected img/script nodes and dangerous picture URL omitted",
          [el.querySelectorAll("img, script").length, win.__xss === undefined], [0, true]);
        t.eq("escaped group name preserves raw textContent",
          chips[2].querySelector(".wl-gname").textContent, '<img src=x onerror="window.__xss=1">');
        t.eq("colored group chip exposes data-color and .wl-dot",
          [chips[1].getAttribute("data-color"), !!chips[1].querySelector(".wl-dot")], ["blue", true]);

        // Click 我的自選
        chips[0].click();
        t.eq("clicking 我的自選 filters to all favourites",
          wl.getFilter().codes ? [...wl.getFilter().codes] : null, ["2330", "0050", "00631L"]);
        t.eq("我的自選 chip sets aria-pressed=true",
          el.querySelector('[data-wl-filter="__all__"]').getAttribute("aria-pressed"), "true");

        // Click specific group
        el.querySelector('[data-wl-filter="核心"]').click();
        t.eq("clicking 核心 filters to 核心 codes",
          [wl.getFilter().groupName, [...wl.getFilter().codes]], ["核心", ["2330", "0050"]]);

        // Click malicious-named group
        el.querySelectorAll(".wl-chip")[2].click();
        t.eq("clicking escaped group filters to its codes",
          [...wl.getFilter().codes], ["00631L"]);

        // Click active chip again to clear
        el.querySelectorAll(".wl-chip")[2].click();
        t.eq("clicking active chip again clears filter", wl.getFilter(), { active: false, codes: null, groupName: null });

        // Select 我的自選 then simulate storage sync from another tab
        wl.setFilter("__all__");
        mePayload = {
          ...mePayload,
          favourites: ["2330", "2454"],
          groups: [{ name: "核心", codes: ["2330", "2454"], color: "blue" }]
        };
        win.dispatchEvent(new win.StorageEvent("storage", { key: "atlas-watchlist-sync", newValue: String(Date.now()) }));
        await sleep(30);
        t.eq("storage event sync refreshes favourites and active filter",
          [wl.getState().favourites, [...wl.getFilter().codes]],
          [["2330", "2454"], ["2330", "2454"]]);

        // toggleCode updates favourites and sync timestamp
        const toggled = await wl.toggleCode("2317", "核心");
        t.eq("toggleCode adds 2317 to 核心", [toggled.added, toggled.favourites], [true, ["2330", "2454", "2317"]]);
        t.ok("toggleCode writes atlas-watchlist-sync to localStorage",
          !!win.localStorage.getItem("atlas-watchlist-sync"));
      } finally { dom.window.close(); }
    }

    // 5) Resilience & race guards: transient 500/network, failed logout, auth-vs-refresh race, emptied group, __all__ group
    {
      let meStatus = 200;
      let meThrows = false;
      let cfgStatus = 200;
      let logoutStatus = 500;
      let resolveSlowMe = null;
      let mePayload = {
        user: { name: "Ann", email: "a@example.com", picture: "" },
        favourites: ["2330", "2454"],
        groups: [
          { name: "核心", codes: ["2330"] },
          { name: "__all__", codes: ["2454"] }
        ]
      };
      const gsiCalls = [];
      const dom = new JSDOM(pageHtml(), {
        url: "https://atlas.example/screener.html",
        runScripts: "dangerously",
        beforeParse(win) {
          win.google = {
            accounts: {
              id: {
                initialize(cfg) { gsiCalls.push(cfg); },
                renderButton(el) { el.innerHTML = '<button id="mock-gsi">G</button>'; },
                disableAutoSelect() {}
              }
            }
          };
          win.fetch = async (u, opts = {}) => {
            const url = String(u);
            if (url === "api/config") {
              if (cfgStatus !== 200) return { ok: false, status: cfgStatus, json: async () => ({}) };
              return { ok: true, status: 200, json: async () => ({ accounts: true, googleClientId: CLIENT_ID }) };
            }
            if (url === "api/me") {
              if (resolveSlowMe === "arm") {
                return new Promise(res => { resolveSlowMe = res; });
              }
              if (meThrows) throw new Error("network down");
              if (meStatus !== 200) return { ok: false, status: meStatus, json: async () => ({}) };
              return { ok: true, status: 200, json: async () => mePayload };
            }
            if (url === "api/logout" && opts.method === "POST") {
              return { ok: logoutStatus === 200, status: logoutStatus, json: async () => ({ ok: logoutStatus === 200 }) };
            }
            if (url === "api/login" && opts.method === "POST") {
              return { ok: true, status: 200, json: async () => mePayload };
            }
            if (url === "api/favourites" && opts.method === "PUT") {
              const parsed = JSON.parse(opts.body);
              const favs = [];
              for (const g of parsed.groups) for (const c of g.codes) if (!favs.includes(c)) favs.push(c);
              mePayload = { ...mePayload, favourites: favs, groups: parsed.groups };
              return { ok: true, status: 200, json: async () => ({ favourites: favs, groups: parsed.groups }) };
            }
            return { ok: false, status: 404, json: async () => ({}) };
          };
        }
      });
      try {
        const doc = dom.window.document;
        const wl = dom.window.TWFWatchlist;
        const el = doc.getElementById("wl");
        wl.mountFilterBar(el);
        await sleep(30);

        // Non-colliding sentinel: user group literally named "__all__" vs 我的自選 (data-wl-all)
        el.querySelector('[data-wl-all="1"]').click();
        t.eq("我的自選 selects all favourites even when a group is named __all__",
          [...wl.getFilter().codes], ["2330", "2454"]);
        const grpAllBtn = [...el.querySelectorAll(".wl-chip")].find(b => !b.hasAttribute("data-wl-all") && b.getAttribute("data-wl-filter") === "__all__");
        grpAllBtn.click();
        t.eq("clicking group literally named __all__ filters only its own codes",
          [[...wl.getFilter().codes], el.querySelector('[data-wl-all="1"]').getAttribute("aria-pressed")],
          [["2454"], "false"]);

        // Select 核心 then trigger transient 500 on /api/me and network error on /api/config
        wl.setFilter("核心");
        meStatus = 500;
        await wl.refresh();
        t.eq("transient 500 on /api/me preserves user, bar visibility, and active filter",
          [!el.hidden, wl.getState().user.name, [...wl.getFilter().codes], el.querySelector(".wl-msg").textContent],
          [true, "Ann", ["2330"], "無法連線同步自選"]);

        meStatus = 200;
        cfgStatus = 502;
        await wl.refresh();
        t.eq("transient 502 on /api/config preserves user and active filter",
          [!el.hidden, wl.getState().user.name, [...wl.getFilter().codes]],
          [true, "Ann", ["2330"]]);

        cfgStatus = 200;
        meThrows = true;
        await wl.refresh();
        t.eq("transient network throw preserves user and active filter",
          [!el.hidden, wl.getState().user.name, [...wl.getFilter().codes]],
          [true, "Ann", ["2330"]]);
        meThrows = false;

        // Emptied group clears filter
        await wl.toggleCode("2330", "核心");
        t.eq("emptying active filtered group clears filter to null",
          wl.getFilter(), { active: false, codes: null, groupName: null });

        // Failed logout preserves signed-in state & shows error
        wl.setFilter("__all__");
        logoutStatus = 500;
        el.querySelector(".wl-signout").click();
        await sleep(30);
        t.eq("failed logout preserves signed-in user, filter, and shows error message",
          [wl.getState().user.name, [...wl.getFilter().codes], el.querySelector(".wl-msg").textContent],
          ["Ann", ["2454"], "登出失敗，請再試一次"]);

        // Auth-vs-refresh race: slow /api/me must not overwrite a newer logout
        logoutStatus = 200;
        resolveSlowMe = "arm";
        const slowRefresh = wl.refresh();
        await sleep(10); // wait until /api/me is in flight
        el.querySelector(".wl-signout").click();
        await sleep(20);
        t.eq("successful logout clears user state", wl.getState().user, null);
        // Now resolve the stale /api/me from before logout
        resolveSlowMe({ ok: true, status: 200, json: async () => mePayload });
        await slowRefresh;
        t.eq("stale /api/me resolving after logout does not resurrect signed-in state",
          wl.getState().user, null);
      } finally { dom.window.close(); }
    }

    // 6) visibilitychange mid-flight during login and logout must not discard mutation or stick loading=true
    {
      let signedIn = false;
      let resolveLogin = null;
      let resolveLogout = null;
      const gsiCalls = [];
      const meData = {
        user: { name: "Ann", email: "a@example.com", picture: "" },
        favourites: ["2330"],
        groups: [{ name: "預設", codes: ["2330"] }]
      };
      const dom = new JSDOM(pageHtml(), {
        url: "https://atlas.example/screener.html",
        runScripts: "dangerously",
        beforeParse(win) {
          win.google = {
            accounts: {
              id: {
                initialize(cfg) { gsiCalls.push(cfg); },
                renderButton(el) { el.innerHTML = '<button id="mock-gsi">G</button>'; },
                disableAutoSelect() {}
              }
            }
          };
          win.fetch = async (u, opts = {}) => {
            const url = String(u);
            if (url === "api/config") {
              return { ok: true, status: 200, json: async () => ({ accounts: true, googleClientId: CLIENT_ID }) };
            }
            if (url === "api/me") {
              if (!signedIn) return { ok: false, status: 401, json: async () => ({ error: "not signed in" }) };
              return { ok: true, status: 200, json: async () => meData };
            }
            if (url === "api/login" && opts.method === "POST") {
              return new Promise(res => { resolveLogin = res; });
            }
            if (url === "api/logout" && opts.method === "POST") {
              return new Promise(res => { resolveLogout = res; });
            }
            return { ok: false, status: 404, json: async () => ({}) };
          };
        }
      });
      try {
        const win = dom.window;
        const doc = win.document;
        const wl = win.TWFWatchlist;
        const el = doc.getElementById("wl");
        wl.mountFilterBar(el);
        await sleep(30);

        el.querySelector(".wl-signin").click();
        const loginPromise = gsiCalls[0].callback({ credential: "jwt-1" });
        // Fire visibilitychange while POST api/login is in flight
        Object.defineProperty(doc, "visibilityState", { configurable: true, value: "visible" });
        doc.dispatchEvent(new win.Event("visibilitychange"));
        await sleep(10);
        signedIn = true;
        resolveLogin({ ok: true, status: 200, json: async () => meData });
        await loginPromise;
        await sleep(30);
        t.eq("visibilitychange mid-flight during login does not discard sign-in and loading=false",
          [wl.getState().user && wl.getState().user.name, wl.getState().loading],
          ["Ann", false]);

        // Now trigger signOut and fire visibilitychange mid-flight
        el.querySelector(".wl-signout").click();
        await sleep(5);
        doc.dispatchEvent(new win.Event("visibilitychange"));
        await sleep(10);
        signedIn = false;
        resolveLogout({ ok: true, status: 200, json: async () => ({ ok: true }) });
        await sleep(30);
        t.eq("visibilitychange mid-flight during logout does not discard sign-out and loading=false",
          [wl.getState().user, wl.getState().loading],
          [null, false]);
      } finally { dom.window.close(); }
    }
  }
};
