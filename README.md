# etude-home

暗記カードの学習ソフト [etude](https://github.com/Zibhelina/etude) を、画面も同期サーバーも自宅のサーバーで動かすための Docker イメージです。スマートフォンと PC のブラウザから使い、カードと学習の記録を端末の間で同期します。

開けるのは、自分の [Tailscale](https://tailscale.com/) に参加した端末だけです。ルーターのポート開放は使いません。

## 構成

| コンテナ | 役割 |
|---|---|
| `etude` | 画面のファイルを配信し、同期のデータを SQLite に保存する。ネットワークには接続しない |
| `tailscale` | 自分の端末からの HTTPS の接続を受け、`etude` に Unix ソケットで渡す |

- 開いた画面と学習のデータは端末にも保存されます。圏外でも学習でき、サーバーにつながったときに同期します。
- 端末は同期するデータを暗号化してから送ります。同期パスワードを設定しない場合は、復号に使う鍵も同じサーバーに保存されます。
- 利用統計とエラー情報の送信は、既定でオフにしています。

## TrueNAS SCALE への導入

TrueNAS SCALE 24.10 以降が対象です。Tailscale のアカウントを使います。

1. Tailscale の管理画面の「DNS」で、MagicDNS と「HTTPS Certificates」を有効にします。`etude.<tailnet 名>.ts.net` という名前が証明書の公開ログに載ります。
2. TrueNAS の「Apps」→「Discover Apps」→「⋮」→「Install via YAML」を開き、[compose.yaml](compose.yaml) の内容を貼り付けます。`/mnt/tank/apps/etude-home` は、自分のプールのパスに置き換えます。
3. `tailscale` コンテナのログに表示される `https://login.tailscale.com/a/…` を開き、ログインします。
4. Tailscale の管理画面の「Machines」で、`etude` の「Disable key expiry」を選びます。選ばない場合は、既定では 180 日ごとに手順 3 と同じログインが必要です。
5. スマートフォンと PC に Tailscale のアプリを入れ、同じアカウントでログインします。
6. 各端末のブラウザで `https://etude.<tailnet 名>.ts.net` を開きます。「同期できました」と表示されたら完了です。

iPhone では Safari の共有メニューからホーム画面に追加し、追加したアイコンから開きます。

## 更新とバックアップ

更新するときは、`compose.yaml` の `etude-home` のタグを新しいものに変えます。

データは `data` フォルダの SQLite のファイル（`sync.db` と `sync.db-wal`）にあります。ファイルをコピーするときは、先にアプリを停止します。

## etude からの変更

元の etude は v3.9.7（`6d06fb0`）です。ビルドのときに [app/prepare.mjs](app/prepare.mjs) が次の点を変更します。

- 同期、アカウント、Etude AI、利用統計の既定の接続先を、画面を配信しているサーバーにします。
- 利用統計とエラー情報の送信を、既定でオフにします。
- [app/signin.js](app/signin.js) を読み込み、Tailscale の利用者として同期に自動でサインインします。

同期の処理には [etude-cloudflare](https://github.com/23492/etude-cloudflare)（`b167a8c`）の `worker.js` を無変更で使います。Cloudflare Workers と D1 の代わりに、[server/server.mjs](server/server.mjs) が Node.js の標準機能だけで動かします。

## サーバーの設定

| 環境変数 | 既定値 | 内容 |
|---|---|---|
| `SOCKET` | なし | 待ち受ける Unix ソケットのパス。指定すると `HOST` と `PORT` は使わない |
| `HOST`、`PORT` | `127.0.0.1`、`8787` | `SOCKET` がないときに待ち受ける場所 |
| `TRUST_TAILSCALE` | なし | `1` のとき、`Tailscale-User-Login` ヘッダーの利用者として自動サインインを許可する |
| `PUID`、`PGID` | `568`、`568` | サーバーを動かすユーザー |

`Tailscale-User-Login` ヘッダーは偽装できます。`TRUST_TAILSCALE` は、`tailscaled` だけが接続できる構成で使ってください。

## テスト

GitHub Actions で、push のたびに次の項目を確認します。

- サーバーのテスト（[test/server.test.mjs](test/server.test.mjs)）では、配信、自動サインイン、2 台の間の同期、不正な要求の拒否、強制終了後の再起動を確認します。
- 画面のテスト（[test/e2e.mjs](test/e2e.mjs)）では、PC（Chromium）で登録したカードを iPhone 相当の画面（WebKit）で受け取り、圏外で解いた結果が PC に届くことを確認します。画面から外部への通信も記録します。
- Tailscale を通すテスト（[test/tailscale/run.sh](test/tailscale/run.sh)）では、管理サーバーを headscale に替えて HTTP で接続し、自動サインインと、片方のコンテナだけを再起動した後の接続を確認します。
- `compose.yaml` をそのまま起動し、実行時の権限、データの保存先、ログイン用の URL の表示を確認します。

TrueNAS と iPhone の実機、HTTPS の証明書の取得は自動テストに含まれません。

## ライセンス

AGPL-3.0 です。元の etude と etude-cloudflare も AGPL-3.0 です。
