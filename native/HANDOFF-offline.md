# オフライン版(1台をサーバーにする版)引き継ぎメモ

- 概要: Android 1台がアプリ内サーバー(LanServer.java)になり、参加者は同じWi-FiでQRからアプリを開く。役職確認+夜の行動・投票。音声なし。
- 状態: PC上で動作確認済み(Javaテストサーバー+playwright)。実機・CIビルドは未確認。
- 主なファイル: native/android/app/src/main/java/mumei/bokoku/{LanServer,Json,MainActivity}.java, native/lan-bundle.sh, native/lan-snd.txt, native/capacitor.config.json(server.url=127.0.0.1:8080), index.html(LAN/LANSV/LANH/lanQrHtml)
- 同梱音源: lan-snd.txt(効果音3+勝敗3、約2.9MB)
- 別アプリ化の予定: アプリ名「亡国の人狼 オフライン」、appId mumei.bokoku.offline
- 未決: QRを1つにまとめる件(data:text/htmlはスマホで開けない見込み)、Wi-Fiパスワードなし運用時のQR①(WIFI:T:nopass)
- このブランチ(offline)はローカルのみ。GitHubには未UP。
