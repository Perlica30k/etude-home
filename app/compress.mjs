// 配信するファイルを先に圧縮しておく。  node compress.mjs <フォルダ>
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { brotliCompressSync, constants, gzipSync } from "node:zlib";
let n = 0, before = 0, after = 0;
for (const e of readdirSync(process.argv[2], { recursive: true, withFileTypes: true })) {
  if (!e.isFile() || !/\.(html|js|mjs|css|json|svg|wasm|webmanifest|txt|ttf|otf)$/.test(e.name)) continue;
  const file = join(e.parentPath, e.name), data = readFileSync(file);
  if (data.length < 1024) continue;
  const br = brotliCompressSync(data, { params: { [constants.BROTLI_PARAM_QUALITY]: 9, [constants.BROTLI_PARAM_SIZE_HINT]: data.length } });
  writeFileSync(file + ".br", br);
  writeFileSync(file + ".gz", gzipSync(data, { level: 9 }));
  n++; before += data.length; after += br.length;
}
console.log(`${n} 個を圧縮: ${(before / 2 ** 20).toFixed(1)} MiB → ${(after / 2 ** 20).toFixed(1)} MiB`);
