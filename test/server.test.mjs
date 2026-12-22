// サーバーだけのテスト。外部への通信はしない。  node test/server.test.mjs
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { brotliCompressSync } from "node:zlib";
import { createApp, openD1 } from "../server/server.mjs";
import { CloudTransport } from "./etude/core/sync/transport.ts";

const run = promisify(execFile);
const here = (p) => new URL(p, import.meta.url).pathname;
const dir = mkdtempSync(join(tmpdir(), "etude-home-"));
const appDir = join(dir, "app");
mkdirSync(join(appDir, "assets"), { recursive: true });
writeFileSync(join(appDir, "index.html"), "<!doctype html>INDEX");
writeFileSync(join(appDir, "assets/main-abc.js"), "console.log(1)//" + "x".repeat(2000));
writeFileSync(join(appDir, "assets/main-abc.js.br"), brotliCompressSync(readFileSync(join(appDir, "assets/main-abc.js"))));
writeFileSync(join(dir, "secret.txt"), "SECRET");

// 1. 互換サーバー付属のテスト（管理用の経路を開けて実行する）
{
  const db = openD1(join(dir, "smoke.db"));
  const app = createApp({ env: { DB: db, ALLOWED_ORIGINS: "", ADMIN_TOKEN: "local-admin", PLANNER: "off" }, admin: true, appDir });
  await new Promise((r) => app.listen(0, "127.0.0.1", r));
  const log = console.log; console.log = () => {};
  const { stdout } = await run(process.execPath, [here("./upstream-smoke.mjs"), `http://127.0.0.1:${app.address().port}`]);
  console.log = log;
  assert.match(stdout, /all checks passed/); assert.match(stdout, /shapes ok/);
  app.close(); app.closeAllConnections(); db.sqlite.close();
  console.log("ok  互換サーバー付属のテスト");
}

const PORT = 18787, S = `http://127.0.0.1:${PORT}`;
const base = { ...process.env, DATA_DIR: join(dir, "data"), APP_DIR: appDir, PORT: String(PORT) };
async function start(extra = {}) {
  const p = spawn(process.execPath, [here("../server/server.mjs")], { env: { ...base, ...extra } });
  let log = ""; p.stdout.on("data", (d) => (log += d)); p.stderr.on("data", (d) => (log += d));
  let up = false;
  for (let i = 0; i < 50 && !up; i++) { up = await fetch(S + "/health").then((r) => r.ok, () => false); if (!up) await new Promise((r) => setTimeout(r, 100)); }
  assert.ok(up, log);
  return { p, log: () => log, stop: () => new Promise((r) => { p.once("exit", r); p.kill("SIGTERM"); }) };
}
/** 経路を正規化せずに送る。 */
const raw = (path, headers = {}) => new Promise((ok, ng) => request({ host: "127.0.0.1", port: PORT, path, headers }, (r) => {
  const parts = []; r.on("data", (d) => parts.push(d)); r.on("end", () => ok({ status: r.statusCode, headers: r.headers, text: Buffer.concat(parts).toString() }));
}).on("error", ng).end());
const ME = { "tailscale-user-login": "Me@Example.com" };
const access = (headers = ME) => fetch(S + "/v1/auth/access", { headers });

// 2. 画面の配信
let srv = await start({ TRUST_TAILSCALE: "1" });
{
  const root = await raw("/"); assert.equal(root.status, 302); assert.equal(root.headers.location, "/app/");
  for (const p of ["/app/", "/app/study?deck=a", "/app/types/basic"]) { const r = await raw(p); assert.equal(r.status, 200); assert.match(r.text, /INDEX/); assert.equal(r.headers["cache-control"], "no-cache"); }
  assert.equal((await raw("/app/assets/none.js")).status, 404);
  const js = await fetch(S + "/app/assets/main-abc.js", { headers: { "accept-encoding": "br" } });
  assert.equal(js.headers.get("content-encoding"), "br"); assert.match(await js.text(), /^console\.log\(1\)/); assert.match(js.headers.get("cache-control"), /immutable/);
  assert.equal((await fetch(S + "/app/assets/main-abc.js", { headers: { "if-none-match": js.headers.get("etag"), "accept-encoding": "br" } })).status, 304);
  for (const p of ["/app/../secret.txt", "/app/%2e%2e/secret.txt", "/app/..%2fsecret.txt", "/app/%2e%2e%2fsecret.txt", "//secret.txt", "/app//etc/passwd", "/app/%00", "/app/%zz"]) {
    const r = await raw(p); assert.ok(!/SECRET|root:/.test(r.text) && r.status !== 500, `${p} → ${r.status}`);
  }
  console.log("ok  画面の配信、フォルダの外のファイルの拒否");
}

// 3. 自動サインイン
{
  assert.equal((await access({})).status, 401);
  assert.equal((await access({ ...ME, "sec-fetch-site": "cross-site" })).status, 401);
  assert.equal((await access({ "tailscale-user-login": "tagged-devices" })).status, 401);
  const r = await access({ ...ME, origin: "https://evil.example" });
  assert.equal(r.headers.get("access-control-allow-origin"), null);
  const { token, email } = await (await access()).json();
  assert.equal(email, "me@example.com");
  const verify = () => fetch(S + "/v1/auth/email/verify", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ token }) });
  assert.equal((await verify()).status, 200);
  assert.equal((await verify()).status, 401, "トークンは 1 回だけ使える");
  for (const p of ["/admin/invites", "//admin/stats", "/admin", "/etc/passwd"]) assert.equal((await raw(p, { authorization: "Bearer undefined" })).status, 404);
  console.log("ok  自動サインイン、管理用の経路の遮断");
}

// 4. etude 本体の通信コードで 2 台の端末をつなぐ
const signin = async (headers = ME) => new CloudTransport(S, (await new CloudTransport(S, "").json("/v1/auth/email/verify", { token: (await (await access(headers)).json()).token })).token);
const pc = await signin(), phone = await signin(), other = await signin({ "tailscale-user-login": "other@github" });
const vk = new Uint8Array(randomBytes(32)), blob = new Uint8Array(randomBytes(5 * 1024 * 1024 + 7));
const name = createHash("sha256").update(blob).digest("hex");
{
  assert.equal(await pc.keepsKeys(), true);
  assert.equal(await pc.keys(), null);
  await pc.putServerKey(vk);
  assert.deepEqual(await phone.serverKey(), vk);
  const ev = (who, n) => Array.from({ length: n }, (_, i) => ({ id: `${who}:${i}`, ciphertext: randomBytes(300).toString("base64") }));
  const a = ev("pc", 1500), b = ev("phone", 700);
  await Promise.all([pc.push(a.slice(0, 1000)), phone.push(b)]); await pc.push(a.slice(1000)); await pc.push(a.slice(0, 10));
  const pullAll = async (t) => { const got = new Map(); let c = "0", more = true; while (more) { const r = await t.pull(c); for (const e of r.events) { assert.ok(!got.has(e.id)); got.set(e.id, e.ciphertext); } c = r.cursor; more = r.more; } return got; };
  const want = new Map([...a, ...b].map((e) => [e.id, e.ciphertext]));
  for (const t of [pc, phone]) { const got = await pullAll(t); assert.equal(got.size, want.size); for (const [k, v] of want) assert.equal(got.get(k), v); }
  await pc.putBlob(name, blob);
  assert.deepEqual(await phone.getBlob(name), blob);
  const etag = await pc.putSnapshot({ id: "s1", seq: 100, parts: [name] });
  assert.equal((await phone.snapshot()).etag, etag);
  await phone.putSnapshot({ id: "s2", seq: 200, parts: [name] }, "W/" + etag);
  await assert.rejects(pc.putSnapshot({ id: "s3", seq: 300, parts: [name] }, etag), (e) => e.status === 412);
  // 別の利用者には見えない
  assert.equal((await pullAll(other)).size, 0); assert.equal(await other.keys(), null);
  await assert.rejects(other.getBlob(name), (e) => e.status === 404);
  console.log("ok  2 台の間の同期、別の利用者との分離");
}

// 5. 不正な要求
assert.equal((await fetch(S + "/v1/sync/events?after=0", { headers: ME })).status, 401);
assert.equal((await fetch(S + "/v1/auth/email/verify", { method: "POST", body: "x".repeat(70_000) })).status, 413);
{
  const body = new ReadableStream({ start(c) { for (let i = 0; i < 20; i++) c.enqueue(new Uint8Array(8192)); c.close(); } });
  const r = await fetch(S + "/v1/auth/email/verify", { method: "POST", body, duplex: "half" }).catch(() => null);
  assert.ok(!r || r.status >= 400);
}
assert.equal((await fetch(S + "/health")).status, 200);
console.log("ok  未サインインと大きすぎる要求の拒否");

// 6. 再起動と、Tailscale を使わない設定
assert.ok(!/etd_|lnk_|inv_|Bearer/.test(srv.log()), "ログにトークンを出さない");
await srv.stop();
srv = await start();
assert.equal((await access()).status, 401, "既定では Tailscale のヘッダーを信用しない");
assert.deepEqual(await phone.serverKey(), vk);
const { stdout } = await run(process.execPath, [here("../server/server.mjs"), "new-code", "me@example.com"], { env: base });
const code = /inv_[0-9a-f]{64}/.exec(stdout)[0];
const third = await new CloudTransport(S, "").json("/v1/auth/email/verify", { token: code });
assert.deepEqual(await new CloudTransport(S, third.token).getBlob(name), blob);
console.log("ok  再起動後の継続、サインインコード");
const rss = Number(/VmRSS:\s+(\d+)/.exec(readFileSync(`/proc/${srv.p.pid}/status`, "utf8"))[1]) / 1024;
await srv.stop();

// 7. Unix ソケット。強制終了でファイルが残っても、次の起動で同じパスから応答する
{
  // ソケットのパスは 107 文字までなので、相対パスで指定する
  const socket = join(dir, "run", "etude.sock"), env = { ...base, SOCKET: "run/etude.sock", DATA_DIR: join(dir, "data2") };
  const healthy = () => run(process.execPath, [here("../server/server.mjs"), "health"], { env, cwd: dir }).then(() => true, () => false);
  for (const signal of ["SIGKILL", "SIGKILL", "SIGTERM"]) {
    assert.equal(await healthy(), false);
    const p = spawn(process.execPath, [here("../server/server.mjs")], { env, cwd: dir, stdio: "ignore" });
    let up = false;
    for (let i = 0; i < 50 && !up; i++) up = await healthy();
    assert.ok(up);
    assert.equal(statSync(socket).mode & 0o777, 0o600);
    assert.deepEqual(readdirSync(join(dir, "run")), ["etude.sock"]);
    await new Promise((r) => { p.once("exit", r); p.kill(signal); });
    assert.ok(existsSync(socket));
  }
  console.log("ok  Unix ソケットでの待ち受けと、強制終了後の再起動");
}
console.log(`メモリ ${rss.toFixed(0)} MB\nすべて成功 (Node ${process.version})`);
