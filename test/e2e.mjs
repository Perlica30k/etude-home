// 画面を含めたテスト。PC（Chromium）と iPhone 相当（WebKit）の 2 台が、Tailscale 経由で開いたときと同じヘッダーでつなぐ。
//   PLAYWRIGHT_FROM=<playwright を入れたフォルダ> SOCKET=<サーバーのソケット> node test/e2e.mjs
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync } from "node:fs";
import http from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const { chromium, webkit, devices } = createRequire(resolve(process.env.PLAYWRIGHT_FROM ?? ".", "package.json"))("playwright");
const socketPath = process.env.SOCKET;
assert.ok(socketPath, "SOCKET を指定する");
const shots = process.env.SHOTS ?? "shots";
mkdirSync(shots, { recursive: true });
const dir = mkdtempSync(join(tmpdir(), "etude-e2e-"));
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

/** Tailscale Serve の代わり。Host を localhost にし、利用者名のヘッダーを付けて、ソケットに転送する。 */
function serve(port) {
  const s = http.createServer((req, res) => {
    const headers = { ...req.headers, host: "localhost", "tailscale-user-login": "me@example.com" };
    const out = http.request({ socketPath, path: req.url, method: req.method, headers }, (r) => {
      res.writeHead(r.statusCode, r.headers);
      r.pipe(res);
    });
    out.on("error", () => res.destroy());
    req.pipe(out);
  });
  return new Promise((r) => s.listen(port, "127.0.0.1", () => r({
    close: () => new Promise((done) => { s.close(done); s.closeAllConnections(); }),
  })));
}

/** ブラウザから外部への通信をすべて受けて、宛先を記録して断る。 */
const outside = new Set();
const sink = http.createServer((req, res) => { outside.add(new URL(req.url).host); res.writeHead(502); res.end(); });
sink.on("connect", (req, sock) => { outside.add(req.url); sock.on("error", () => {}); sock.end("HTTP/1.1 502 Bad Gateway\r\n\r\n"); });
await new Promise((r) => sink.listen(9100, "127.0.0.1", r));

async function until(what, check, ms = 60_000) {
  const end = Date.now() + ms;
  let last;
  while (Date.now() < end) {
    try { if ((last = await check())) return last; } catch (e) { last = e; }
    await wait(300);
  }
  throw new Error(`時間内に成り立たない: ${what}（${last instanceof Error ? last.message : JSON.stringify(last)}）`);
}

/** etude の内部 API。画面と同じ経路で呼ぶ。 */
const api = (d, method, path, body) => d.page.evaluate(async ([method, path, body]) => {
  const r = await window.__etudeCore.fetch(path, {
    method,
    headers: body ? { "Content-Type": "application/json" } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await r.text();
  if (!r.ok) throw new Error(`${method} ${path}: ${r.status} ${text}`);
  return text ? JSON.parse(text) : null;
}, [method, path, body]);
const status = (d) => api(d, "GET", "/api/sync/status");
const synced = (d) => until(`${d.name} の同期`, async () => {
  const s = await status(d);
  return s.signedIn && s.unlocked && s.lastSync && !s.busy && !s.error && s;
});
/** 裏表のカードの学習の状態。state は 0 が未学習、2 が復習。 */
const card = async (d) => {
  const { state, due } = (await api(d, "GET", "/api/items/card-basic")).cards[0];
  return { state, due };
};

const errors = [];
async function device(engine, name, port, options) {
  const net = await serve(port);
  const context = await engine.launchPersistentContext(join(dir, name), {
    ...options, locale: "ja-JP", reducedMotion: "reduce", proxy: { server: "http://127.0.0.1:9100", bypass: "127.0.0.1" },
  });
  const page = context.pages()[0] ?? await context.newPage();
  page.setDefaultTimeout(30_000);
  page.on("pageerror", (e) => errors.push(`${name}: ${e.message}`));
  return { name, page, context, net, origin: `http://127.0.0.1:${port}`, shot: (n) => page.screenshot({ path: join(shots, `${n}.png`) }) };
}
const DECK = "英単語";
const study = (d) => d.page.goto(`${d.origin}/app/study?deck=${encodeURIComponent(DECK)}`);
const reveal = (d) => d.page.getByRole("button", { name: "答えを表示" }).first();
const inCard = (d, text) => d.page.frameLocator("iframe:visible").first().getByText(text).first();

const all = [];
try {
  // 1. PC で開くだけで同期が始まる
  const pc = await device(chromium, "pc", 9001, { viewport: { width: 1440, height: 900 } });
  all.push(pc);
  await pc.page.goto(pc.origin + "/");
  assert.ok(new URL(pc.page.url()).pathname.startsWith("/app/"));
  const first = await synced(pc);
  assert.equal(first.server, pc.origin);
  assert.equal(first.email, "me@example.com");
  await pc.shot("1-pc-start");
  const { privacy } = await api(pc, "GET", "/api/settings");
  assert.equal(privacy.usageStats, false);
  assert.equal(privacy.errorReports, false);
  console.log("ok  PC: 開くだけで同期が始まる。利用統計とエラー情報の送信はオフ");

  // 2. カードを登録する
  const items = [
    { id: "card-basic", type: "basic", fields: { front: "commute", back: "通勤・通学する" } },
    {
      id: "card-mcq", type: "mcq",
      fields: {
        prompt: "「電車が遅れている」に当たる英文はどれですか。",
        options: [
          { text: "The train is delayed.", correct: true, why: "delayed は「遅れている」" },
          { text: "The train is departed." },
          { text: "The train is crowded." },
        ],
      },
    },
  ];
  for (const i of items) await api(pc, "POST", "/api/items", { ...i, deck: DECK, createOnly: true });
  await api(pc, "POST", "/api/sync/now", {});
  await study(pc);
  await reveal(pc).waitFor();
  await inCard(pc, "commute").waitFor();
  await pc.shot("2-pc-study");
  console.log("ok  PC: 裏表と選択式のカードを登録して、学習画面に表示");

  // 3. iPhone 相当の端末で開くだけで、PC のカードが届く
  const { defaultBrowserType, ...iphone } = devices["iPhone 15"];
  const phone = await device(webkit, "phone", 9002, iphone);
  all.push(phone);
  await phone.page.goto(phone.origin + "/");
  await until("PC のカードの受信", async () => (await api(phone, "GET", "/api/items/card-mcq")).id === "card-mcq");
  await synced(phone);
  await wait(3000); // 2 台目は、同期の完了から 1.2 秒後に画面を読み込み直す
  await phone.shot("3-phone-start");
  console.log("ok  iPhone 相当: 開くだけで PC のカードが届く");

  // 4. サーバーに届かない状態で、画面を開いて解く
  await phone.page.reload();
  await phone.page.waitForFunction(() => navigator.serviceWorker?.controller?.state === "activated", null, { timeout: 60_000 });
  await phone.net.close();
  await assert.rejects(fetch(phone.origin + "/health"));
  await study(phone);
  await reveal(phone).waitFor();
  await phone.shot("4-phone-offline-question");
  await reveal(phone).tap();
  await inCard(phone, "通勤・通学する").waitFor();
  await wait(1000);
  // 答えの文字が、カードの枠の中に全部表示されている
  assert.ok(await phone.page.frameLocator("iframe:visible").first().locator("html").evaluate((h) => h.scrollHeight <= h.clientHeight + 1), "答えが切れている");
  await phone.shot("5-phone-offline-answer");
  await phone.page.getByRole("button", { name: /簡単/ }).first().tap();
  const answered = await until("圏外での評価の保存", async () => { const c = await card(phone); return c.state !== 0 && c; });
  assert.equal(answered.state, 2);
  assert.ok(Date.parse(answered.due) > Date.now() + 5 * 86_400_000, "「簡単」なので 5 日より先に出題する");
  assert.equal((await card(pc)).state, 0, "この時点では PC に届いていない");
  console.log("ok  iPhone 相当: 圏外で開いて解ける", JSON.stringify(answered));

  // 5. 通信が戻ると、解いた結果が PC に届く
  phone.net = await serve(9002);
  await until("解いた結果の送信", async () => { await api(phone, "POST", "/api/sync/now", {}); return !(await status(phone)).error; });
  await until("PC での受信", async () => { await api(pc, "POST", "/api/sync/now", {}); return (await card(pc)).state !== 0; });
  assert.deepEqual(await card(pc), answered);
  await pc.page.goto(pc.origin + "/app/stats");
  await wait(3000);
  await pc.shot("6-pc-stats");
  console.log("ok  PC: 圏外で解いた結果が届く");

  // 6. 外部への通信
  await wait(5000);
  console.log("外部への通信:", [...outside].join(", ") || "なし");
  assert.deepEqual([...outside].filter((h) => /etude\.study/.test(h)), []);
  assert.deepEqual(errors, []);
  console.log("ok  etude の公式サーバーへの通信なし、画面のエラーなし");
} catch (e) {
  for (const d of all) await d.shot("error-" + d.name).catch(() => {});
  console.log("外部への通信:", [...outside].join(", ") || "なし");
  console.log("画面のエラー:", errors.join("\n") || "なし");
  console.error(e);
  process.exitCode = 1;
} finally {
  for (const d of all) await d.context.close().catch(() => {});
}
process.exit();
