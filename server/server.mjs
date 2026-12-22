// etude の画面と同期サーバーを、Node と SQLite だけで配信する。
//
// 同期の処理は worker.js（23492/etude-cloudflare の b167a8c、AGPL-3.0、無変更）が行う。
// worker.js は Cloudflare Workers と D1 用なので、ここで HTTP サーバーと D1 互換の SQLite をつなぐ。
//
//   node server.mjs           サーバーを起動する
//   node server.mjs health    起動しているサーバーが応答するかを調べる（コンテナのヘルスチェック用）
//   node server.mjs new-code  Tailscale を使わずにつなぐためのサインインコードを作る（以前のコードは無効になる）
//
// 環境変数
//   SOCKET            待ち受ける Unix ソケットのパス。指定すると HOST と PORT は使わない
//   HOST, PORT        SOCKET が無いときに待ち受ける場所（既定 127.0.0.1:8787）
//   DATA_DIR          sync.db を置くフォルダ（既定 /data）
//   APP_DIR           画面のファイル（既定 /srv/app）
//   PUID, PGID        root で起動したときに切り替えるユーザー（既定 568:568、TrueNAS の apps）
//   TRUST_TAILSCALE   1 のとき、Tailscale Serve が付ける利用者名のヘッダーで自動サインインを許可する。
//                     ヘッダーは偽装できるので、tailscaled だけが接続できる構成（SOCKET など）でだけ使う
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, chownSync, createReadStream, existsSync, mkdirSync, readFileSync, renameSync, statSync } from "node:fs";
import { createServer, get } from "node:http";
import { dirname, extname, join, resolve, sep } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import worker from "./worker.js";

const MiB = 1024 * 1024;
const MAX_BODY = 100 * MiB;
const MAX_AUTH_BODY = 64 * 1024; // サインイン前に受け付ける量
const sha256 = (s) => createHash("sha256").update(s).digest("hex");

/** worker.js が使う範囲の D1 の API を node:sqlite で実装する。 */
export function openD1(path) {
  const db = new DatabaseSync(path);
  db.exec("PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA busy_timeout=5000;");
  db.exec(readFileSync(new URL("./schema.sql", import.meta.url), "utf8"));
  const prepare = (sql) => {
    const st = db.prepare(sql);
    let args = [];
    const exec = () => {
      if (st.columns().length) return { results: st.all(...args), meta: { changes: 0 } };
      return { results: [], meta: { changes: Number(st.run(...args).changes) } };
    };
    const api = {
      bind(...a) { args = a.map((v) => (v === undefined ? null : v)); return api; },
      async all() { return exec(); },
      async run() { return exec(); },
      async first() { return st.get(...args) ?? null; },
      exec,
    };
    return api;
  };
  return {
    sqlite: db,
    prepare,
    async batch(list) {
      db.exec("BEGIN IMMEDIATE");
      try {
        const out = list.map((s) => s.exec());
        db.exec("COMMIT");
        return out;
      } catch (e) {
        db.exec("ROLLBACK");
        throw e;
      }
    },
  };
}

/** 以前のコードを無効にして、新しいサインインコードを作る。データベースにはハッシュだけが残る。 */
export function newCode(db, email) {
  const code = "inv_" + randomBytes(32).toString("hex");
  db.sqlite.prepare("UPDATE invites SET revoked=1 WHERE email=?").run(email);
  db.sqlite.prepare("INSERT INTO invites (token_hash,email) VALUES (?,?)").run(sha256(code), email);
  return code;
}

/** Tailscale Serve が確認した利用者に、60 秒だけ使える 1 回限りのトークンを渡す。 */
function tailscaleToken(req, db) {
  const login = String(req.headers["tailscale-user-login"] ?? "").trim().toLowerCase();
  if (!/^[^@\s]+@[^@\s]+$/.test(login)) return null;
  if (!["same-origin", undefined].includes(req.headers["sec-fetch-site"])) return null;
  const token = "lnk_" + randomBytes(32).toString("hex");
  db.sqlite.prepare("DELETE FROM link_tokens WHERE used=1 OR expires_at < strftime('%s','now')").run();
  db.sqlite.prepare("INSERT INTO link_tokens (token_hash,email,expires_at) VALUES (?,?,strftime('%s','now')+60)").run(sha256(token), login);
  return { token, email: login };
}

const TYPES = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".mjs": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8",
  ".json": "application/json", ".webmanifest": "application/manifest+json", ".wasm": "application/wasm", ".svg": "image/svg+xml", ".png": "image/png",
  ".webp": "image/webp", ".jpg": "image/jpeg", ".gif": "image/gif", ".ico": "image/x-icon", ".woff2": "font/woff2", ".woff": "font/woff", ".ttf": "font/ttf",
  ".otf": "font/otf", ".mp3": "audio/mpeg", ".mp4": "video/mp4", ".txt": "text/plain; charset=utf-8", ".md": "text/plain; charset=utf-8",
};
/** /app/ の下のファイル。拡張子の無い経路は画面の URL なので index.html を返す。 */
function findFile(appDir, path) {
  let rel;
  try { rel = decodeURIComponent(path.slice("/app/".length)); } catch { return null; }
  if (rel.includes("\0")) return null;
  const root = resolve(appDir);
  const file = resolve(root, rel || "index.html");
  if (file !== root && !file.startsWith(root + sep)) return null;
  if (statSync(file, { throwIfNoEntry: false })?.isFile()) return file;
  return extname(rel) ? null : join(root, "index.html");
}
async function sendFile(req, res, appDir, path) {
  const file = findFile(appDir, path);
  if (!file || !existsSync(file)) { res.writeHead(404, { "cache-control": "no-store" }); res.end("not found"); return 404; }
  const accept = String(req.headers["accept-encoding"] ?? "");
  const enc = [["br", ".br"], ["gzip", ".gz"]].find(([name, ext]) => new RegExp(`\\b${name}\\b`).test(accept) && existsSync(file + ext));
  const send = enc ? file + enc[1] : file;
  const st = statSync(send);
  const etag = `"${st.size.toString(36)}-${Math.floor(st.mtimeMs).toString(36)}"`;
  const headers = {
    "content-type": TYPES[extname(file).toLowerCase()] ?? "application/octet-stream",
    "cache-control": path.startsWith("/app/assets/") ? "public, max-age=31536000, immutable" : "no-cache",
    etag, vary: "Accept-Encoding", "x-content-type-options": "nosniff", "x-frame-options": "SAMEORIGIN", "referrer-policy": "same-origin",
    ...(enc && { "content-encoding": enc[0] }),
  };
  if (req.headers["if-none-match"] === etag) { res.writeHead(304, headers); res.end(); return 304; }
  res.writeHead(200, { ...headers, "content-length": st.size });
  if (req.method === "HEAD") res.end();
  else await pipeline(createReadStream(send), res);
  return 200;
}

class TooLarge extends Error {}
function limited(req, max) {
  let n = 0;
  return Readable.toWeb(req).pipeThrough(new TransformStream({
    transform(chunk, ctl) {
      n += chunk.byteLength;
      if (n > max) throw new TooLarge();
      ctl.enqueue(chunk);
    },
  }));
}

/** @param {{env: object, appDir?: string, tailscale?: boolean, admin?: boolean}} o admin は試験用。通常は /admin/ を外に出さない */
export function createApp({ env, appDir = "/srv/app", tailscale = false, admin = false }) {
  return createServer(async (req, res) => {
    const started = Date.now();
    let path = "/";
    let status = 500;
    const reply = (code, body, headers = {}) => {
      status = code;
      res.writeHead(code, { "cache-control": "no-store", ...(body && { "content-type": "application/json" }), ...headers });
      res.end(body && JSON.stringify(body));
    };
    try {
      const url = new URL(req.url, "http://etude.local");
      path = url.pathname;
      const read = req.method === "GET" || req.method === "HEAD";
      if (path === "/" || path === "/app") return reply(302, null, { location: "/app/" });
      if (path.startsWith("/app/")) {
        if (!read) return reply(405, null);
        status = await sendFile(req, res, appDir, path);
        return;
      }
      if (path === "/v1/auth/access" && read) {
        const access = tailscale ? tailscaleToken(req, env.DB) : null;
        return access ? reply(200, access) : reply(401, { error: { code: "no_access", message: "Not signed in through Tailscale." } });
      }
      if (!path.startsWith("/v1/") && path !== "/health" && !(admin && path.startsWith("/admin/"))) return reply(404, null);

      const max = path.startsWith("/v1/auth/") ? MAX_AUTH_BODY : MAX_BODY;
      if (Number(req.headers["content-length"] || 0) > max) return reply(413, null, { connection: "close" });
      const headers = new Headers();
      for (let i = 0; i < req.rawHeaders.length; i += 2) headers.append(req.rawHeaders[i], req.rawHeaders[i + 1]);
      // 途中の圧縮で ETag が弱い形（W/"..."）に変わることがある。worker.js は完全一致で比べるので戻す
      const match = headers.get("if-match");
      if (match) headers.set("if-match", match.replace(/^W\//, ""));
      const body = read ? undefined : limited(req, max);
      const out = await worker.fetch(new Request(url, { method: req.method, headers, body, duplex: body && "half" }), env);
      status = out.status;
      const bytes = out.body ? Buffer.from(await out.arrayBuffer()) : null;
      res.writeHead(status, Object.fromEntries(out.headers));
      res.end(bytes);
    } catch (e) {
      status = e instanceof TooLarge ? 413 : 500;
      if (status === 500 && e?.code !== "ERR_STREAM_PREMATURE_CLOSE") console.error(e);
      if (!res.headersSent) res.writeHead(status, { connection: "close" });
      res.end();
    } finally {
      if (path !== "/health" && !path.startsWith("/app/")) console.log(`${new Date().toISOString()} ${req.method} ${path} ${status} ${Date.now() - started}ms`);
    }
  });
}

/** root で起動したら、書き込むフォルダの所有者を整えてから権限を落とす。 */
function prepareData(dir, socket) {
  mkdirSync(dir, { recursive: true });
  if (socket) mkdirSync(dirname(socket), { recursive: true });
  if (process.getuid?.() !== 0) return;
  const uid = Number(process.env.PUID || 568), gid = Number(process.env.PGID || 568);
  const paths = ["", "sync.db", "sync.db-wal", "sync.db-shm"].map((f) => join(dir, f));
  if (socket) paths.push(dirname(socket));
  for (const p of paths) {
    const st = statSync(p, { throwIfNoEntry: false });
    if (st && (st.uid !== uid || st.gid !== gid)) chownSync(p, uid, gid);
  }
  process.setgroups([gid]);
  process.setgid(gid);
  process.setuid(uid);
}

/**
 * Unix ソケットで待ち受ける。前回のソケットのファイルが残っていると同じパスでは待ち受けられないので、
 * 別名で待ち受けてから、目的のパスに置き換える。
 */
function listenSocket(server, socket, ready) {
  const temp = `${socket}.${randomBytes(4).toString("hex")}`;
  server.listen(temp, () => {
    chmodSync(temp, 0o600);
    renameSync(temp, socket);
    ready();
  });
}

function health(where) {
  const failed = (why) => { console.error(`応答がない: ${why}`); process.exit(1); };
  get({ ...where, path: "/health", timeout: 4000 }, (res) => (res.statusCode === 200 ? process.exit(0) : failed(res.statusCode)))
    .on("timeout", () => failed("時間切れ")).on("error", (e) => failed(e.message));
}

function main() {
  const socket = process.env.SOCKET, host = process.env.HOST || "127.0.0.1", port = Number(process.env.PORT || 8787);
  if (process.argv[2] === "health") return health(socket ? { socketPath: socket } : { host, port });
  const dir = process.env.DATA_DIR || "/data";
  prepareData(dir, socket);
  const db = openD1(join(dir, "sync.db"));
  if (process.argv[2] === "new-code") {
    const email = process.argv[3] || "me@example.com";
    console.log(`メールアドレス    ${email}\nサインインコード  ${newCode(db, email)}`);
    return;
  }
  const tailscale = process.env.TRUST_TAILSCALE === "1";
  const env = { DB: db, ALLOWED_ORIGINS: "", PLANNER: "off" };
  const server = createApp({ env, tailscale, appDir: process.env.APP_DIR || "/srv/app" });
  const ready = () => console.log(`etude-home: ${socket || `${host}:${port}`} で待ち受けています（Tailscale の自動サインイン: ${tailscale ? "有効" : "無効"}）`);
  if (socket) listenSocket(server, socket, ready);
  else server.listen(port, host, ready);
  for (const sig of ["SIGTERM", "SIGINT"]) process.on(sig, () => {
    server.close(() => { db.sqlite.close(); process.exit(0); });
    server.closeIdleConnections();
    setTimeout(() => process.exit(0), 5000).unref();
  });
}
if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) main();
