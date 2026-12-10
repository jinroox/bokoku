# 亡国の人狼＋ GMアプリ 引き継ぎ書

人狼GMの進行支援アプリ。**このリポジトリ(jinroox/bokoku)の main が唯一の正本**です。
どちらの環境(Claude側/DeepSeek側)から作業しても、必ず下の「同期ルール」に従ってください。

## 1. 同期ルール(最重要)
1. **作業の最初に必ず最新を取得**: `git checkout main && git pull --rebase origin main`
2. 編集するのは**リポジトリ直下の `index.html` だけ**(アプリ本体は1ファイル完結)。
3. 作業が終わったら、この書類の「7. 作業ログ」に**1〜3行**追記して、一緒にコミット・プッシュする。
4. プッシュ前にもう一度 `git pull --rebase`(相手側が先に更新していたらその上に積む。相手の変更は消さない)。
5. **GitHubへのUPは、持ち主(無名)が「UP」と言ったときだけ**行う。例外は「プレイヤー向け公開画面・共有まわりの変更」(毎回UP)と、GitHubが無いと動かない音・サーバーの変更。
6. Claude側は確認用に claude.ai のアーティファクト(プレビュー)へも公開している。これは**正本ではなく表示確認用**。DeepSeek側は不要。アーティファクトとリポジトリの index.html は APPV(版番号)以外同一にしておく。

### UPの手順(コピーして使う)
```
V=$(date +%Y%m%d%H%M)
sed -i "s/const APPV=\"[0-9]*\"/const APPV=\"$V\"/" index.html
echo "{\"v\":\"$V\"}" > data/appv.json
git add index.html data/appv.json HANDOFF.md
git commit -m "変更内容の要約"
git pull --rebase origin main && git push origin main
```
- `APPV` と `data/appv.json` は必ず同じ値にする(プレイヤー端末が更新を検知する仕組み)。
- GitHub Pages: https://jinroox.github.io/bokoku/ に自動反映(数分)。
- `native/**` を変えると Android APK が自動ビルドされ、Releases の `apk` に最新が置かれる。
  DL先(固定): https://github.com/jinroox/bokoku/releases/download/apk/bokoku-gm.apk

## 2. 構成
| パス | 役割 |
|---|---|
| `index.html` | アプリ本体(約4MB・1ファイル完結。HTML/CSS/JS/役職データ) |
| `data/appv.json` | 版番号。更新検知用 |
| `img/` `snd/` | 画像・音声(公開サイトに配置) |
| `native/` | Capacitor 7 の Androidラッパー(アプリ名「亡国の人狼＋」、ID `mumei.bokoku`) |
| `relay/` | Cloudflare Worker(共有サーバー)。`deploy-relay.yml` で配備 |
| `.github/workflows/` | `build-android.yml`(APK→Releases)、`deploy-relay.yml` |
| ブランチ `offline` | 別アプリ「亡国の人狼 オフライン」用のオフラインサーバー版の保存(`native/HANDOFF-offline.md` 参照) |
| `docs/SPEC.md` | 持ち主がこれまでに出した仕様・方針の履歴(実装前に必ず参照) |

### index.html の主な部品
- `RL`: 役職定義の文字列。1行 `名前|グループ|行動種別|説明文`。`R[役職名].t` が説明文。
- `rgdTx(k)`: 表示用の説明文を組み立てる(●/○、勝利条件、ラス射ち等を付加)。`jdTxt`は判定記号。
- `S`: アプリ状態(`S.phase` = setup/pre/day/night、`S.tab`、`S.ptab`、`S.step` 等)。`PS()`はプレイヤー配列。
- `render()`: 全画面を再描画。操作は `data-act="…"` のボタンを `switch(case"…")` で処理。
- `html.zm`: 虫眼鏡の拡大モード(CSS zoom 1.5)。拡大時は木のボタンと紙の枠は固定し、中身だけ拡大。
- `navSync/popstate`: ブラウザ・スマホの「戻る」対応(進行中=事前行動/昼/夜は戻る無効)。
- 吹き出し: `.sbub`、役職説明の吹き出し `.rgd`、位置調整 `rgyDef()`、折返し制御 `dsiFit()`。
- `window._vw`: プレイヤー画面。`window._ttl`: タイトル画面。

### 編集の注意
- ファイルが巨大で1行が非常に長い。**貪欲な正規表現は固まる**ので、`str.find` + 前後を切り出し、`s.count(old)==1` を確認してから `replace` する(Pythonで一括置換)。
- 編集後は必ずブラウザ(Playwright等)で実際の表示を測って確認する。通常モードと拡大モード(`html.zm`)の両方。
- 変更は**同種の要素すべて**に適用する(1か所だけ直さない)。

## 3. 持ち主の方針(必ず守る)
- 返答は丁寧な敬語の日本語。意見・相談の段階(「どう？」等)では**作業に着手せず考えを返すだけ**。「進めて」で着手。
- 勝手な変更をしない(頼まれていないものは直さない)。主語を省かない。
- UIに追加する要素は、並ぶ既存要素とサイズ・デザインを揃える。
- 外部サービスの設定を案内するときは、画面へのリンクを貼る。
- 用語に「ミープル」を使わない。GM(神)キャラの案内文は敬語を避け常体。
- **秘密情報は会話に貼らない**。トークン類はGitHubのSecretsに直接登録。`relay/worker.js` 関連の鍵を他人に渡さない。

## 4. 用語
- 先モード=役職を起こして確認しながら事前処理も同時に行う方式。後モード=先に全員の役職を確認してから事前処理をまとめて行う方式。
- A紙=汎用の羊皮紙 / B紙=レギュの狭い紙 / C紙=定型レギュの紙 / 端切れ=設定画面の小さな紙片 / 文鎮=「登録者〇人▽」ボタンの画像。
- 旗=白通知などの旗アイコン / 魂=霊結果の白黒の魂 / レギュ画面=役職選択時の上部固定の要約画面。
- 通常GM=人間GMが読み上げる進行。アプリGM=アプリが進行(配役確認画面を使う)。表記統一は通常GMが先。

## 5. 未決・保留
- 脱獄囚の夜の潜伏処理(新仕様の説明文は反映済み、処理が未実装)。持ち主に確認が必要な点: 潜伏先が襲撃/護衛されたとき誰が死ぬか、「回避」の範囲(襲撃・護衛だけか、他の能力も含むか)。処刑時に騎士が1人もいないときは従来どおり「いなくなりました」と公報している(要確認)。
- オフライン版(別アプリ・appId `mumei.bokoku.offline`)への分離は未着手。QR設計(Wi-Fi QRを残すか)も未決。
- その他: 遺言のデフォルト選択、アプリGMでGM専用設定を隠す、狼少女の表記、ストア用アイコン、署名付きリリースAPK。

## 6. 動作確認の方法
- ローカル: `python3 -m http.server 8000` で `index.html` を配信し、Playwright(Chromium、幅390×高さ760)で画面を測る。
- 状態を直接作る例: ブラウザのコンソールで `S.sel={'人狼':1,'村人':2,'占師':1};render()`。
- 拡大確認: `document.documentElement.classList.add('zm')`。

## 7. 作業ログ(新しい順。毎回ここに足す)
- 2026-12-10 仕様履歴 docs/SPEC.md を追加、offline ブランチをGitHubに保存。
- 2026-12-10 引き継ぎ書を作成。直近の変更: 戻るボタン対応、トップにAPKリンク、拡大時の木のボタン/紙の固定、大司教の二択をGM吹き出しに表示、陣営表記を「人狼陣営/村人陣営」に。
