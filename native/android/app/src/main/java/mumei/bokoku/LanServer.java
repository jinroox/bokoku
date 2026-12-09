package mumei.bokoku;

import java.io.BufferedOutputStream;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.Inet4Address;
import java.net.InetAddress;
import java.net.InetSocketAddress;
import java.net.NetworkInterface;
import java.net.ServerSocket;
import java.net.Socket;
import java.net.URL;
import java.net.URLDecoder;
import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;
import java.security.SecureRandom;
import java.util.ArrayList;
import java.util.Base64;
import java.util.Collections;
import java.util.HashMap;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/**
 * オフラインサーバー: ホストの端末内で動くWebサーバー。
 * 1) アプリ本体(HTML・画像・効果音)を同じWi-Fiの参加者に配る
 * 2) オンライン村の中継(/o/...)を、クラウドの代わりにメモリ上で行う
 * Android の API は使わない(PC上のJavaでも単体で動かして確かめられる)。
 */
public final class LanServer {
    /** 同梱ファイルの読み出し(Androidでは assets/lan/ 、PCではフォルダ)。無ければ null。 */
    public interface Bundle { InputStream open(String path) throws IOException; }

    public static final String REMOTE = "https://jinroox.github.io/bokoku/";
    private final Bundle bundle;
    private final File cache;
    private ServerSocket ss;
    private final ExecutorService pool = Executors.newCachedThreadPool();
    private volatile boolean run;
    public volatile int port;

    public LanServer(Bundle bundle, File cache) { this.bundle = bundle; this.cache = cache; }

    /** 8080から空いている番号で待ち受けを始める。 */
    public synchronized int start() throws IOException {
        if (run) return port;
        IOException last = null;
        for (int p = 8080; p < 8090; p++) {
            try {
                ServerSocket s = new ServerSocket();
                s.setReuseAddress(true);
                s.bind(new InetSocketAddress(p), 64);
                ss = s; port = p; break;
            } catch (IOException e) { last = e; }
        }
        if (ss == null) throw last;
        run = true;
        Thread t = new Thread(() -> {
            while (run) {
                try { final Socket c = ss.accept(); pool.execute(() -> handle(c)); }
                catch (IOException e) { if (!run) break; }
            }
        }, "lan-accept");
        t.setDaemon(true);
        t.start();
        return port;
    }

    public synchronized void stop() {
        run = false;
        try { if (ss != null) ss.close(); } catch (IOException ignored) {}
        ss = null;
    }

    // ===================== 最新版の取得(ネットがあるとき) =====================

    /** GitHub に新しい版があれば index.html を取り込む。次に開いたときから使われる。 */
    public void update() {
        try {
            byte[] v = fetch(REMOTE + "data/appv.json?t=" + System.currentTimeMillis());
            if (v == null) return;
            long rv = ver(v), cv = ver(readCache("data/appv.json")), bv = ver(readBundle("data/appv.json"));
            if (rv <= Math.max(cv, bv)) return;
            byte[] h = fetch(REMOTE + "index.html?t=" + rv);
            if (h == null || h.length < 100000) return;
            save("index.html", h);
            save("data/appv.json", v);
        } catch (Exception ignored) {}
    }

    private static long ver(byte[] b) {
        if (b == null) return 0;
        try {
            Object o = Json.parse(new String(b, StandardCharsets.UTF_8));
            Object v = o instanceof Map ? ((Map<?, ?>) o).get("v") : null;
            return v == null ? 0 : Long.parseLong(String.valueOf(v).replaceAll("[^0-9]", ""));
        } catch (Exception e) { return 0; }
    }

    private static byte[] fetch(String url) {
        HttpURLConnection c = null;
        try {
            StringBuilder u = new StringBuilder();
            for (char ch : url.toCharArray()) {
                if (ch > 127 || ch == ' ') u.append(URLEncoder.encode(String.valueOf(ch), "UTF-8").replace("+", "%20"));
                else u.append(ch);
            }
            c = (HttpURLConnection) new URL(u.toString()).openConnection();
            c.setConnectTimeout(4000);
            c.setReadTimeout(15000);
            if (c.getResponseCode() != 200) return null;
            try (InputStream in = c.getInputStream()) { return readAll(in); }
        } catch (Exception e) { return null; }
        finally { if (c != null) c.disconnect(); }
    }

    private File cf(String path) { return new File(cache, path); }

    private byte[] readCache(String path) {
        File f = cf(path);
        if (!f.isFile()) return null;
        try (InputStream in = new FileInputStream(f)) { return readAll(in); } catch (IOException e) { return null; }
    }

    private byte[] readBundle(String path) {
        try (InputStream in = bundle.open(path)) { return in == null ? null : readAll(in); } catch (Exception e) { return null; }
    }

    private void save(String path, byte[] b) throws IOException {
        File f = cf(path), tmp = new File(f.getPath() + ".tmp");
        File d = f.getParentFile();
        if (d != null) d.mkdirs();
        try (OutputStream o = new FileOutputStream(tmp)) { o.write(b); }
        if (!tmp.renameTo(f)) { f.delete(); if (!tmp.renameTo(f)) throw new IOException("save"); }
    }

    // ===================== HTTP =====================

    private void handle(Socket c) {
        try (Socket s = c) {
            s.setSoTimeout(20000);
            InputStream in = s.getInputStream();
            String line = readLine(in);
            if (line == null) return;
            String[] rl = line.split(" ");
            if (rl.length < 2) return;
            String method = rl[0], target = rl[1];
            Map<String, String> h = new HashMap<>();
            String l;
            while ((l = readLine(in)) != null && !l.isEmpty()) {
                int k = l.indexOf(':');
                if (k > 0) h.put(l.substring(0, k).trim().toLowerCase(Locale.ROOT), l.substring(k + 1).trim());
            }
            int n = 0;
            try { n = Integer.parseInt(h.getOrDefault("content-length", "0")); } catch (NumberFormatException ignored) {}
            if (n > 8_000_000) { send(s, 413, "application/json", bytes("{\"error\":{\"message\":\"too large\"}}"), false); return; }
            byte[] body = new byte[Math.max(0, n)];
            int got = 0;
            while (got < n) { int r = in.read(body, got, n - got); if (r < 0) break; got += r; }
            String path = target;
            int q = path.indexOf('?');
            if (q >= 0) path = path.substring(0, q);
            int hs = path.indexOf('#');
            if (hs >= 0) path = path.substring(0, hs);
            path = URLDecoder.decode(path.replace("+", "%2B"), "UTF-8");

            if ("OPTIONS".equals(method)) { send(s, 204, "text/plain", new byte[0], false); return; }
            if ("POST".equals(method) && path.startsWith("/o/")) {
                String res;
                int code = 200;
                try {
                    Object b = Json.parse(new String(body, 0, got, StandardCharsets.UTF_8));
                    @SuppressWarnings("unchecked") Map<String, Object> m = b instanceof Map ? (Map<String, Object>) b : new HashMap<>();
                    Object r = api(path, m);
                    if (r instanceof Err) { code = ((Err) r).code; res = Json.str(err(((Err) r).msg)); }
                    else res = Json.str(r);
                } catch (IllegalArgumentException e) { code = 400; res = Json.str(err("bad request")); }
                send(s, code, "application/json; charset=utf-8", bytes(res), false);
                return;
            }
            if (!"GET".equals(method) && !"HEAD".equals(method)) { send(s, 405, "text/plain", bytes("method"), false); return; }
            if ("/lan/info".equals(path)) { send(s, 200, "application/json; charset=utf-8", bytes(Json.str(info())), false); return; }
            serveFile(s, path, "HEAD".equals(method));
        } catch (Exception ignored) {}
    }

    private static String readLine(InputStream in) throws IOException {
        ByteArrayOutputStream b = new ByteArrayOutputStream();
        int c;
        while ((c = in.read()) >= 0) {
            if (c == '\n') break;
            if (c != '\r') b.write(c);
            if (b.size() > 16384) throw new IOException("line");
        }
        if (c < 0 && b.size() == 0) return null;
        return b.toString("UTF-8");
    }

    private static void send(Socket s, int code, String type, byte[] b, boolean head) throws IOException {
        OutputStream o = new BufferedOutputStream(s.getOutputStream(), 65536);
        String st = code == 200 ? "OK" : code == 204 ? "No Content" : code == 404 ? "Not Found" : "Error";
        String hd = "HTTP/1.1 " + code + " " + st + "\r\n"
                + "Content-Type: " + type + "\r\n"
                + "Content-Length: " + b.length + "\r\n"
                + "Cache-Control: no-cache\r\n"
                + "Access-Control-Allow-Origin: *\r\n"
                + "Access-Control-Allow-Headers: Content-Type\r\n"
                + "Access-Control-Allow-Methods: GET, POST, OPTIONS\r\n"
                + "Connection: close\r\n\r\n";
        o.write(hd.getBytes(StandardCharsets.ISO_8859_1));
        if (!head) o.write(b);
        o.flush();
    }

    private static final String[][] TYPES = {
        {".html", "text/html; charset=utf-8"}, {".js", "text/javascript; charset=utf-8"}, {".json", "application/json; charset=utf-8"},
        {".css", "text/css; charset=utf-8"}, {".webp", "image/webp"}, {".png", "image/png"}, {".jpg", "image/jpeg"},
        {".svg", "image/svg+xml"}, {".mp3", "audio/mpeg"}, {".ico", "image/x-icon"}, {".txt", "text/plain; charset=utf-8"}};

    private static String type(String p) {
        String l = p.toLowerCase(Locale.ROOT);
        for (String[] t : TYPES) if (l.endsWith(t[0])) return t[1];
        return "application/octet-stream";
    }

    private void serveFile(Socket s, String path, boolean head) throws IOException {
        if (path.equals("/") || path.isEmpty()) path = "/index.html";
        String p = path.substring(1);
        if (p.contains("..") || p.contains("\\") || p.startsWith("/")) { send(s, 404, "text/plain", bytes("not found"), head); return; }
        byte[] b;
        if (p.equals("index.html")) b = indexHtml();
        else if (p.equals("data/appv.json")) {
            byte[] c = readCache(p), d = readBundle(p);
            b = ver(c) >= ver(d) && c != null ? c : d;
        } else {
            b = readCache(p);
            if (b == null) b = readBundle(p);
            if (b == null) {
                b = fetch(REMOTE + p);
                if (b != null) try { save(p, b); } catch (IOException ignored) {}
            }
        }
        if (b == null) { send(s, 404, "text/plain", bytes("not found"), head); return; }
        send(s, 200, type(p), b, head);
    }

    /** 同梱版と取り込んだ最新版のうち新しいほう。オフラインサーバーの印を差し込む。 */
    private byte[] indexHtml() {
        byte[] c = readCache("index.html"), d = readBundle("index.html");
        byte[] h = c != null && ver(readCache("data/appv.json")) > ver(readBundle("data/appv.json")) ? c : (d != null ? d : c);
        if (h == null) return bytes("<!DOCTYPE html><meta charset=utf-8><p>アプリ本体が見つかりません。");
        String t = new String(h, StandardCharsets.UTF_8);
        String tag = "<script>window.LANSV=" + port + "</script>";
        int k = t.indexOf("<head>");
        t = k >= 0 ? t.substring(0, k + 6) + tag + t.substring(k + 6) : tag + t;
        return bytes(t);
    }

    private static byte[] bytes(String s) { return s.getBytes(StandardCharsets.UTF_8); }

    private static byte[] readAll(InputStream in) throws IOException {
        ByteArrayOutputStream o = new ByteArrayOutputStream();
        byte[] buf = new byte[65536];
        int r;
        while ((r = in.read(buf)) > 0) o.write(buf, 0, r);
        return o.toByteArray();
    }

    /** この端末のIPv4アドレス(参加者が開くアドレス) */
    public Map<String, Object> info() {
        List<Object> ips = new ArrayList<>();
        try {
            for (NetworkInterface ni : Collections.list(NetworkInterface.getNetworkInterfaces())) {
                if (!ni.isUp() || ni.isLoopback()) continue;
                for (InetAddress a : Collections.list(ni.getInetAddresses())) {
                    if (!(a instanceof Inet4Address)) continue;
                    String ip = a.getHostAddress();
                    if (ip.startsWith("169.254.")) continue;
                    // テザリング(ap/swlan/wlan)を先頭に
                    String nm = ni.getName().toLowerCase(Locale.ROOT);
                    if (nm.startsWith("ap") || nm.startsWith("swlan") || nm.startsWith("softap")) ips.add(0, ip);
                    else if (nm.startsWith("wlan")) ips.add(Math.min(ips.size(), 1), ip);
                    else if (!nm.startsWith("rmnet") && !nm.startsWith("ccmni") && !nm.startsWith("dummy") && !nm.startsWith("tun")) ips.add(ip);
                }
            }
        } catch (Exception ignored) {}
        Map<String, Object> m = new LinkedHashMap<>();
        m.put("ips", ips);
        m.put("port", port);
        return m;
    }

    // ===================== オンライン村(メモリ版) =====================

    private static final class Err { final int code; final String msg; Err(int c, String m) { code = c; msg = m; } }
    private static Map<String, Object> err(String m) { Map<String, Object> e = new LinkedHashMap<>(), o = new LinkedHashMap<>(); e.put("message", m); o.put("error", e); return o; }

    private static final class Room { String pw, hs, st = "open", pub; int rev; long t; final LinkedHashMap<String, Mem> mem = new LinkedHashMap<>(); }
    private static final class Mem { String name, pk, card, act; int crev; long t, ls; }

    private final Map<String, Room> rooms = new HashMap<>();
    private final SecureRandom rnd = new SecureRandom();
    private static final String END = "この村は終了しました";

    private String tok(int n) { byte[] b = new byte[n]; rnd.nextBytes(b); return Base64.getUrlEncoder().withoutPadding().encodeToString(b); }
    private static String sv(Map<String, Object> b, String k) { Object v = b.get(k); return v == null ? "" : String.valueOf(v); }
    private static Map<String, Object> ok() { Map<String, Object> m = new LinkedHashMap<>(); m.put("ok", true); return m; }

    @SuppressWarnings("unchecked")
    synchronized Object api(String p, Map<String, Object> b) {
        long now = System.currentTimeMillis();
        if (p.equals("/o/new")) {
            String pw = sv(b, "pw").trim();
            if (pw.length() < 4 || pw.length() > 20) return new Err(400, "パスワードは4〜20文字にしてください");
            for (Room r : rooms.values()) if (!"closed".equals(r.st) && r.pw.equals(pw)) r.st = "closed";
            rooms.values().removeIf(r -> "closed".equals(r.st));
            Room r = new Room();
            r.pw = pw; r.hs = tok(18); r.t = now;
            String code = tok(9);
            rooms.put(code, r);
            Map<String, Object> o = new LinkedHashMap<>();
            o.put("code", code); o.put("hs", r.hs);
            return o;
        }
        if (p.equals("/o/pjoin")) {
            String pw = sv(b, "pw").trim(), pid = sv(b, "pid"), name = sv(b, "name").trim();
            if (name.length() > 12) name = name.substring(0, 12);
            String pk = Json.str(b.get("pk"));
            if (pw.isEmpty()) return new Err(400, "パスワードを入れてください");
            if (!pid.matches("[A-Za-z0-9_-]{10,40}")) return new Err(400, "bad");
            if (name.isEmpty()) return new Err(400, "名前を入れてください");
            if (pk.length() > 1000) return new Err(400, "bad");
            String code = null; Room rm = null;
            for (Map.Entry<String, Room> e : rooms.entrySet())
                if (!"closed".equals(e.getValue().st) && e.getValue().pw.equals(pw)) { code = e.getKey(); rm = e.getValue(); }
            if (rm == null) return new Err(404, "このパスワードの村はありません");
            for (Map.Entry<String, Mem> e : rm.mem.entrySet())
                if (!e.getKey().equals(pid) && e.getValue().name.equals(name)) return new Err(409, "同じ名前の人がすでに参加しています");
            Mem me = rm.mem.get(pid);
            if (me == null) {
                if (!"open".equals(rm.st)) return new Err(409, "この村は参加を締め切っています");
                if (rm.mem.size() >= 40) return new Err(409, "参加者が多すぎます");
                me = new Mem(); me.t = now; rm.mem.put(pid, me);
            }
            me.name = name; me.pk = pk; me.ls = now;
            Map<String, Object> o = new LinkedHashMap<>(); o.put("code", code); return o;
        }
        if (p.equals("/o/pme") || p.equals("/o/pleave") || p.equals("/o/pact")) {
            Room rm = rooms.get(sv(b, "code"));
            String pid = sv(b, "pid");
            if (rm == null || "closed".equals(rm.st)) return new Err(404, END);
            if (p.equals("/o/pleave")) { rm.mem.remove(pid); return ok(); }
            Mem me = rm.mem.get(pid);
            if (p.equals("/o/pact")) {
                String a = Json.str(b.get("a"));
                if (a.length() > 20000) return new Err(413, "bad");
                if (me != null) { me.act = a; me.ls = now; }
                return ok();
            }
            if (me == null) return new Err(404, "村から外れました。もう一度参加してください");
            me.ls = now;
            Map<String, Object> o = new LinkedHashMap<>(), mo = new LinkedHashMap<>();
            o.put("st", rm.st); o.put("rev", rm.rev); o.put("pub", rm.pub);
            mo.put("name", me.name); mo.put("crev", me.crev);
            Object cr = b.get("crev");
            boolean same = cr instanceof Number && ((Number) cr).intValue() == me.crev;
            if (!same) mo.put("card", me.card);
            o.put("me", mo);
            List<Object> names = new ArrayList<>();
            for (Mem m : rm.mem.values()) names.add(m.name);
            o.put("names", names);
            o.put("vc", new ArrayList<>());
            return o;
        }
        if (p.equals("/o/rt")) return new Err(503, "オフラインサーバーでは音声通話は使えません");
        if (p.startsWith("/o/h/")) {
            Room rm = rooms.get(sv(b, "code"));
            if (rm == null || "closed".equals(rm.st)) return new Err(404, END);
            if (!rm.hs.equals(sv(b, "hs"))) return new Err(403, "この村を操作する権限がありません");
            rm.t = now;
            if (p.equals("/o/h/state")) {
                Map<String, Object> o = new LinkedHashMap<>();
                List<Object> L = new ArrayList<>();
                for (Map.Entry<String, Mem> e : rm.mem.entrySet()) {
                    Map<String, Object> m = new LinkedHashMap<>();
                    m.put("pid", e.getKey()); m.put("name", e.getValue().name); m.put("pk", e.getValue().pk); m.put("act", e.getValue().act);
                    L.add(m);
                }
                o.put("st", rm.st); o.put("mem", L);
                return o;
            }
            if (p.equals("/o/h/cards")) { cards(rm, b.get("cards")); return ok(); }
            if (p.equals("/o/h/st")) {
                String st = sv(b, "st");
                if (!st.equals("open") && !st.equals("closed") && !st.equals("locked")) return new Err(400, "bad");
                rm.st = st; rm.rev++;
                if (st.equals("closed")) rooms.values().remove(rm);
                return ok();
            }
            if (p.equals("/o/h/kick")) { rm.mem.remove(sv(b, "pid")); return ok(); }
            if (p.equals("/o/h/pub")) {
                String pub = Json.str(b.get("pub"));
                if (pub.length() > 2_000_000) return new Err(413, "データが大きすぎます");
                rm.pub = pub; rm.rev++;
                if (Boolean.TRUE.equals(b.get("start"))) rm.st = "started";
                cards(rm, b.get("cards"));
                return ok();
            }
            return new Err(404, "not found");
        }
        return new Err(404, "オフラインサーバーでは使えない機能です");
    }

    @SuppressWarnings("unchecked")
    private static void cards(Room rm, Object cs) {
        if (!(cs instanceof Map)) return;
        for (Map.Entry<String, Object> e : ((Map<String, Object>) cs).entrySet()) {
            Mem m = rm.mem.get(e.getKey());
            if (m == null) continue;
            m.card = e.getValue() == null ? null : Json.str(e.getValue());
            m.crev++;
        }
    }
}
