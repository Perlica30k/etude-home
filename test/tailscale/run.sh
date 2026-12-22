#!/usr/bin/env bash
# compose.yaml を、本物の Tailscale のコンテナとテスト用の管理サーバー（headscale）で動かす。リポジトリのフォルダで実行する。
set -euo pipefail
base=$(mktemp -d)
sed "s#/mnt/tank/apps#$base#" compose.yaml > "$base/compose.yaml"
dc() { docker compose -p etude-tailscale --project-directory . -f "$base/compose.yaml" -f test/tailscale/compose.yaml "$@"; }
trap 'code=$?; [ $code = 0 ] || dc logs --tail 60; dc down -v >/dev/null 2>&1; exit $code' EXIT

dc up -d --wait headscale
dc exec -T headscale headscale users create me --email me@example.com
TS_TEST_KEY=$(dc exec -T headscale headscale preauthkeys create --user 1 --reusable --expiration 1h | tail -n 1 | tr -d '\r')
export TS_TEST_KEY
dc up -d

page() { dc exec -T -e http_proxy=http://127.0.0.1:1055 client wget -T 10 -q -O - "$@"; }
until_ok() { for _ in $(seq 40); do page http://etude.tailnet.test/health >/dev/null 2>&1 && return 0; sleep 2; done; echo "Tailscale 経由で開けない: $1"; return 1; }

until_ok "最初の起動"
page http://etude.tailnet.test/app/ | grep -q signin.js
echo "ok  Tailscale 経由で画面を開ける"

# 利用者名は Tailscale が付ける。端末が付けた偽のヘッダーは無視される
page --header "Tailscale-User-Login: evil@example.com" http://etude.tailnet.test/v1/auth/access | sed -E 's/lnk_[0-9a-f]+/lnk_…/' | tee /dev/stderr | grep -q '"email":"me@example.com"'
echo "ok  Tailscale の利用者として自動サインインし、偽のヘッダーは効かない"

for service in tailscale etude; do
  dc restart "$service"
  until_ok "$service だけの再起動の後"
done
dc kill etude && dc up -d etude
until_ok "etude の強制終了の後"
echo "ok  片方だけの再起動と強制終了の後もつながる"
