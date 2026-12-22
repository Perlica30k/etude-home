// この端末を自宅の同期サーバーにつなぐ。Tailscale 経由で開いたときだけ、サーバーが 1 回限りのトークンを返す。
// 設定 → アカウントと同期 の画面と同じ処理を、etude の内部 API で順に行う。
(function () {
  "use strict";
  var ja = /^ja/i.test(navigator.language || "");
  function notice(text, state) {
    var el = document.getElementById("home-signin");
    if (!text) { if (el) el.remove(); return; }
    if (!el) {
      el = document.createElement("div");
      el.id = "home-signin";
      el.setAttribute("role", "status");
      el.style.cssText = "position:fixed;left:50%;bottom:calc(env(safe-area-inset-bottom,0px) + 88px);transform:translateX(-50%);z-index:2147483647;" +
        "max-width:calc(100vw - 32px);box-sizing:border-box;padding:10px 18px;border-radius:12px;font:600 15px/1.4 system-ui,sans-serif;" +
        "background:#262626;color:#f5f5f5;box-shadow:0 4px 20px rgba(0,0,0,.35);pointer-events:none";
      document.body.appendChild(el);
    }
    el.dataset.state = state || "busy";
    el.textContent = text;
  }
  function core() {
    return new Promise(function (resolve, reject) {
      var t0 = Date.now();
      (function poll() {
        if (typeof window.__etudeTransport === "function") return resolve(window.__etudeTransport);
        if (Date.now() - t0 > 30000) return reject(new Error("etude did not start"));
        setTimeout(poll, 100);
      })();
    });
  }

  async function run() {
    var transport = await core();
    async function api(method, path, body) {
      var r = await transport(new URL(path, location.origin).href, {
        method: method,
        headers: body ? { "Content-Type": "application/json" } : undefined,
        body: body ? JSON.stringify(body) : undefined,
      });
      var text = await r.text();
      var data = text ? JSON.parse(text) : null;
      if (!r.ok) throw new Error((data && data.error && (data.error.message || data.error)) || "HTTP " + r.status);
      return data;
    }
    var st = await api("GET", "/api/sync/status");
    if (st.signedIn && st.unlocked) return;
    var res = await fetch("/v1/auth/access", { cache: "no-store" }).catch(function () { return null; });
    if (!res || !res.ok) return; // 圏外、または Tailscale 以外から開いた
    var access = await res.json();
    notice(ja ? "同期を設定しています…" : "Setting up sync…");
    if (st.kind !== "cloud") await api("POST", "/api/sync/setup", { server: location.origin });
    await api("POST", "/api/sync/signin", { email: access.email });
    st = await api("POST", "/api/sync/verify", { code: access.token });
    if (st.hasKeys && st.mode === "password") return notice(null); // 同期パスワードは設定画面で入力する
    var joined = st.hasKeys;
    await api("POST", "/api/sync/unlock", {});
    if (joined) await api("PATCH", "/api/settings", { onboarding: { done: true } }).catch(function () {});
    await api("POST", "/api/sync/now", {});
    notice(ja ? "同期できました" : "Synced", "ok");
    setTimeout(function () { if (joined) location.reload(); else notice(null); }, 1200);
  }
  run().catch(function (e) {
    notice((ja ? "同期を設定できませんでした: " : "Could not set up sync: ") + (e && e.message ? e.message : e), "error");
    setTimeout(function () { notice(null); }, 10000);
  });
})();
