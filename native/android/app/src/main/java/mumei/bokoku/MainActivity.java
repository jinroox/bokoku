package mumei.bokoku;

import android.content.res.AssetManager;
import android.os.Bundle;
import android.view.WindowManager;

import com.getcapacitor.BridgeActivity;

import java.io.File;
import java.io.IOException;
import java.io.InputStream;

/**
 * アプリ本体は端末内のオフラインサーバー(LanServer)から読み込む。
 * 同じサーバーが、同じWi-Fiの参加者にもアプリを配り、村の中継をする。
 * ネットにつながっていれば、GitHub の最新版を取り込み、次に開いたときから使う。
 */
public class MainActivity extends BridgeActivity {
    private static LanServer server;

    @Override
    public void onCreate(Bundle savedInstanceState) {
        int port = 8080;
        try {
            if (server == null) {
                final AssetManager am = getAssets();
                server = new LanServer(path -> {
                    try { return am.open("lan/" + path); } catch (IOException e) { return null; }
                }, new File(getFilesDir(), "lan"));
            }
            port = server.start();
            new Thread(server::update, "lan-update").start();
        } catch (IOException ignored) {}
        super.onCreate(savedInstanceState);
        getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
        if (port != 8080 && getBridge() != null) getBridge().getWebView().loadUrl("http://127.0.0.1:" + port + "/");
    }
}
