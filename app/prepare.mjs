// etude のソースを、自宅のサーバーだけで使う画面に変える。ビルドの前に 1 回実行する。
//   node prepare.mjs <etude のフォルダ>
// 置き換える文字列が見つからないときは失敗させる（etude の更新で変更が抜け落ちるのを防ぐ）。
import { copyFileSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const root = process.argv[2];
const OFFICIAL = '"https://sync.etude.study"';
const OWN = '(globalThis.location?.origin ?? "http://localhost")';

function edit(file, pairs) {
  const path = join(root, file);
  let text = readFileSync(path, "utf8");
  for (const [from, to, count = 1] of pairs) {
    const found = text.split(from).length - 1;
    if (found !== count) throw new Error(`${file}: ${JSON.stringify(from)} が ${found} 箇所（想定は ${count} 箇所）`);
    text = text.replaceAll(from, to);
  }
  writeFileSync(path, text);
  console.log(`変更 ${file}`);
}

// 同期・アカウント・Etude AI・利用統計の既定の接続先を、この画面を配信しているサーバーにする
edit("src/core/account.ts", [[`DEFAULT_CLOUD = ${OFFICIAL}`, `DEFAULT_CLOUD: string = ${OWN}`]]);
edit("src/core/ai.ts", [[`DEFAULT_ETUDE_AI_SERVER = ${OFFICIAL}`, `DEFAULT_ETUDE_AI_SERVER: string = ${OWN}`]]);
edit("src/core/telemetry.ts", [[`TELEMETRY_SERVER = ${OFFICIAL}`, `TELEMETRY_SERVER: string = ${OWN}`]]);
edit("web/src/components/sync/flow.ts", [[`DEFAULT_SERVER = ${OFFICIAL}`, "DEFAULT_SERVER: string = location.origin"]]);
edit("web/src/components/settings-account.tsx", [
  [`placeholder=${OFFICIAL}`, "placeholder={location.origin}"],
  [`st.server !== ${OFFICIAL}`, "st.server !== location.origin"],
]);
// 利用統計とエラー情報の送信を、既定でオフにする
edit("src/core/privacy.ts", [["errorReports: true, usageStats: true", "errorReports: false, usageStats: false"]]);
// 同期への自動サインイン
edit("src/browser/index.html", [[
  '<script type="module" src="./app-main.ts"></script>',
  '<script type="module" src="./app-main.ts"></script>\n    <script src="%BASE_URL%signin.js" defer></script>',
]]);
copyFileSync(new URL("./signin.js", import.meta.url), join(root, "web/public/signin.js"));
