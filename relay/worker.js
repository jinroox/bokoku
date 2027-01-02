// 新亡国の人狼 AI質問の中継サーバー（Cloudflare Workers）
// GMのGeminiキーを暗号化した「合鍵」に変えて共有データに入れ、参加者の質問をGMのキーでGeminiに送る。
// キーそのものはこのサーバーの外に出ない。秘密の鍵(SECRET)と管理者(ADMIN_ID/ADMIN_KEY)はCloudflareの変数(シークレット)に置く。
let SECRET = "", ADMIN_ID = "", ADMIN_KEY = "";
const OK_ORIGIN = /^(https:\/\/[a-z0-9-]+\.github\.io|https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?)$/i;
const G = "https://generativelanguage.googleapis.com/v1beta/";

const b64u = a => btoa(String.fromCharCode(...new Uint8Array(a))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const ub64 = s => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/")), c => c.charCodeAt(0));
let _k;
const aes = () => _k || (_k = crypto.subtle.importKey("raw", ub64(SECRET), "AES-GCM", false, ["encrypt", "decrypt"]));
async function seal(key) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, await aes(), new TextEncoder().encode(key));
  return b64u(iv) + "." + b64u(ct);
}
async function unseal(t) {
  try {
    const [a, b] = String(t || "").split(".");
    const pt = await crypto.subtle.decrypt({ name: "AES-GCM", iv: ub64(a) }, await aes(), ub64(b));
    return new TextDecoder().decode(pt);
  } catch (e) { return ""; }
}
// ===== 村ごとの合鍵 =====
// 公開データに入る鍵の形:
//  "v2." + 暗号化{k:鍵, c:村の番号, x:期限(ms)}  … 村に結び付く。AIを使うとき村の状態（進行中か・終わっていないか・期限）を確かめる
//  "u." + 暗号化した鍵                           … GMが登録した直後の形。村に結び付いていない。公開のときに v2 へ直す。AIには使えない
//  形なし（前の形）の暗号化した鍵                … 村に結び付いていない。LEGACY_UNTIL まで受け付け、それ以降は使えない
const V2 = "v2.", NEWT = "u.", AI_DAYS = 30;
const LEGACY_UNTIL = Date.UTC(2027, 0, 8); // 2027-01-08 0時(UTC)＝日本時間9時
async function openAi(t) {
  t = String(t || "");
  if (t.startsWith(V2)) { try { const o = JSON.parse(await unseal(t.slice(V2.length))); return o && o.k && o.c ? { k: o.k, c: String(o.c), x: +o.x || 0, v2: true } : null; } catch (e) { return null; } }
  if (t.startsWith(NEWT)) { const k = await unseal(t.slice(NEWT.length)); return k ? { k, u: true } : null; }
  const k = await unseal(t); return k ? { k, legacy: true } : null;
}
// 公開のとき、鍵を「その村の番号」に結び付け直す
// 前の形・登録直後の形は、LEGACY_UNTIL の後は「その村が今持っている鍵と同じ」ときだけ結び付け直す（別の村へ持ち込ませない）
async function bindAi(t, code, prevT) {
  const o = await openAi(t);
  if (!o) return "";
  if (o.legacy && Date.now() >= LEGACY_UNTIL) {
    const pv = await openAi(prevT);
    if (!(pv && pv.k === o.k && (pv.legacy || (pv.v2 && pv.c === code)))) return "";
  }
  if (o.v2 && o.c !== code) return "";
  return V2 + await seal(JSON.stringify({ k: o.k, c: code, x: Date.now() + AI_DAYS * 864e5 }));
}
// AIに使ってよいか: 結び付いた村が進行中（閉じていない・終わっていない・30分以上つながりが途切れていない）で、期限内
async function aiOk(o, env) {
  if (o.legacy) return Date.now() < LEGACY_UNTIL;
  if (!o.v2 || !(o.x > Date.now())) return false;
  if (o.c.startsWith("s:")) { // 共有の村（ID＋パスワード）: 終わりの印が無く、共有が残っていれば使える
    const KV = env && (env.SHARE || env.KV); if (!KV) return false;
    const sid = o.c.slice(2);
    if (await KV.get("aiend:" + sid)) return false;
    return !!(await KV.get("o:" + sid));
  }
  const db = await DB(env);
  const rm = await db.prepare("SELECT st,t,pub FROM orooms WHERE code=?").bind(o.c).first();
  if (!rm || rm.st === "closed" || !(rm.t > Date.now() - 30 * 60e3)) return false;
  try { const pb = JSON.parse(rm.pub || "null"); if (pb && pb.e) return false; } catch (e) { }
  return true;
}


// ===== GMアカウントとオンライン村(D1) =====
let _hk, _dbOk;
const hk = () => _hk || (_hk = crypto.subtle.importKey("raw", ub64(SECRET), { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]));
const sign = async m => b64u(await crypto.subtle.sign("HMAC", await hk(), new TextEncoder().encode(m)));
const sha2 = async m => b64u(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(m)));
async function mkTok(id, adm) { const exp = Date.now() + 1000 * 60 * 60 * 24 * 30, p = id + "." + (adm ? 1 : 0) + "." + exp; return p + "." + await sign(p); }
async function chkTok(t) { const a = String(t || "").split("."); if (a.length !== 4) return null; const p = a.slice(0, 3).join("."); if (await sign(p) !== a[3] || +a[2] < Date.now()) return null; return { id: a[0], adm: a[1] === "1" }; }
// ===== 使用量の数え方(中継が自分で数える。Cloudflareの無料枠を超える前に止めるため) =====
// 1日の無料枠(公式ページ 2026-12-25 確認): リクエスト10万・D1読み取り500万行・D1書き込み10万行(UTC0時にリセット)
const LIM = { req: 100000, rr: 5000000, rw: 100000 };
const STOP_NEW = 0.7, STOP_ALL = 0.92; // 割合: 70%で新しい村・参加を止める / 92%で進行中以外を止める
let _pend = { req: 0, rr: 0, rw: 0 }, _known = null, _knownDay = "", _lastFlush = 0;
const dayUTC = () => new Date().toISOString().slice(0, 10);
const nextResetISO = () => { const d = new Date(); return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1)).toISOString(); };
// D1 の読み書きを数える薄い包み(呼び出しの書き方は変えない)
function mDB(raw) {
  const wrap = s => ({
    _s: s,
    bind: (...a) => wrap(s.bind(...a)),
    first: async () => { const r = await s.all(); _pend.rr += (r.meta && r.meta.rows_read) || 0; return (r.results || [])[0] || null; },
    all: async () => { const r = await s.all(); _pend.rr += (r.meta && r.meta.rows_read) || 0; return r; },
    run: async () => { const r = await s.run(); _pend.rr += (r.meta && r.meta.rows_read) || 0; _pend.rw += (r.meta && (r.meta.rows_written || r.meta.changes)) || 0; return r; },
  });
  return {
    prepare: sql => wrap(raw.prepare(sql)),
    batch: async arr => { const out = await raw.batch(arr.map(x => x._s || x)); for (const r of out) { _pend.rr += (r.meta && r.meta.rows_read) || 0; _pend.rw += (r.meta && (r.meta.rows_written || r.meta.changes)) || 0; } return out; },
  };
}
// 数えた分を1分に1回だけ D1 へ書く(書き込みを増やさないため)
async function flushUse(raw, force) {
  const now = Date.now(), day = dayUTC();
  // 入れ替わりで失う分を小さくするため、100件か、読み取り5万行か、書き込み5千行で早めに書く
  if (!force && now - _lastFlush < 60000 && _pend.req < 100 && _pend.rr < 50000 && _pend.rw < 5000) return;
  if (!_pend.req && !_pend.rr && !_pend.rw) { _lastFlush = now; return; }
  const q = _pend; _pend = { req: 0, rr: 0, rw: 0 }; _lastFlush = now;
  try {
    const out = await raw.batch([
      raw.prepare("INSERT INTO usage(day,req,rr,rw) VALUES(?,?,?,?) ON CONFLICT(day) DO UPDATE SET req=req+excluded.req, rr=rr+excluded.rr, rw=rw+excluded.rw").bind(day, q.req, q.rr, q.rw),
      raw.prepare("SELECT req,rr,rw FROM usage WHERE day=?").bind(day)]);
    _known = (out[1].results || [])[0] || { req: 0, rr: 0, rw: 0 }; _knownDay = day;
  } catch (e) { _pend = { req: _pend.req + q.req, rr: _pend.rr + q.rr, rw: _pend.rw + q.rw }; }
}
// 0=通常 / 1=新しい村・参加を止める / 2=進行中以外を止める
function stageNow() {
  const k = _knownDay === dayUTC() && _known ? _known : { req: 0, rr: 0, rw: 0 };
  const r = Math.max((k.req + _pend.req) / LIM.req, (k.rr + _pend.rr) / LIM.rr, (k.rw + _pend.rw) / LIM.rw);
  return r >= STOP_ALL ? 2 : r >= STOP_NEW ? 1 : 0;
}
// 通話(Cloudflare Realtime の SFU)の送信量の見積もり。送信は Cloudflare から出た分だけ課金(1,000GB/月まで無料・超過は$0.05/GB)。
// 1人の送信(48kbps・1時間)は、受け取る相手1人あたり 21.6MB。新しい通話の開始のとき、1時間分を多めに見積もって月の合計に足す。
const CALL_MB_PER_OTHER_HOUR = 21.6, CALL_CAP_MB = 800000; // 800GB で新しい通話を止める(1,000GBの手前、TURNや見積もりのずれの分を残す)
// 請求の区切りは毎月7日(契約画面の更新日 2027-01-07 から)。UTC7日0時＝日本時間7日9時。
const callCycleStart = (d = new Date()) => { const y = d.getUTCFullYear(), m = d.getUTCMonth(); return new Date(Date.UTC(y, d.getUTCDate() >= 7 ? m : m - 1, 7)).toISOString().slice(0, 10); };
const callNextReset = (d = new Date()) => { const y = d.getUTCFullYear(), m = d.getUTCMonth(); return new Date(Date.UTC(y, d.getUTCDate() >= 7 ? m + 1 : m, 7)).toISOString(); };
// 通話の送信量を、人数と分から足す(村の人数-1 人ぶん・分単位)
async function chargeCall(db, code, minutes) {
  const c = await db.prepare("SELECT COUNT(*) AS n FROM mem WHERE code=?").bind(code).first();
  const others = Math.max(1, Math.min(40, (c ? c.n : 2)) - 1), mb = others * CALL_MB_PER_OTHER_HOUR * minutes / 60;
  await db.prepare("INSERT INTO calluse(ym,mb) VALUES(?,?) ON CONFLICT(ym) DO UPDATE SET mb=mb+excluded.mb").bind(callCycleStart(), mb).run();
  return mb;
}
const ONL_MAX = 13; // オンライン人狼の上限(ホスト含む)
const GM_MAX = 40; // GMのいる村（各自で登録・事前登録）の上限。オンラインだけ13人
const STOP1 = ["/o/new", "/o/pjoin", "/o/login", "/o/list", "/o/view", "/seal"];
const KEEP2 = /^\/o\/(pme|pact|pimg|pleave|h\/|rt$|room\/)/;
const STOP_MSG = ["", "無料枠の上限に近いため、いまは新しい村を建てたり、村に入ったりできません。進行中の村はそのまま続けられます。日本時間9時に再開します。", "無料枠の上限に近いため、いまは中継を止めています。日本時間9時に再開します。"];

async function DB(env) {
  if (!env || !env.DB) throw new Error("データベース(D1)が未設定です");
  if (!_dbOk) {
    await env.DB.batch([
      env.DB.prepare("CREATE TABLE IF NOT EXISTS gms(id TEXT PRIMARY KEY, ph TEXT, t INTEGER)"),
      env.DB.prepare("CREATE TABLE IF NOT EXISTS rooms(code TEXT PRIMARY KEY, gm TEXT, st TEXT, pub TEXT, rev INTEGER, t INTEGER)"),
      env.DB.prepare("CREATE TABLE IF NOT EXISTS mem(code TEXT, pid TEXT, name TEXT, pk TEXT, card TEXT, t INTEGER, PRIMARY KEY(code,pid))"),
      env.DB.prepare("CREATE TABLE IF NOT EXISTS fails(id TEXT PRIMARY KEY, n INTEGER, t INTEGER)"),
      env.DB.prepare("CREATE TABLE IF NOT EXISTS orooms(code TEXT PRIMARY KEY, pwh TEXT, hsh TEXT, st TEXT, pub TEXT, rev INTEGER, t INTEGER)"),
      env.DB.prepare("CREATE TABLE IF NOT EXISTS kv(k TEXT PRIMARY KEY, v TEXT)"),
      env.DB.prepare("CREATE TABLE IF NOT EXISTS usage(day TEXT PRIMARY KEY, req INTEGER, rr INTEGER, rw INTEGER)"),
      env.DB.prepare("CREATE TABLE IF NOT EXISTS calluse(ym TEXT PRIMARY KEY, mb REAL)")]);
    try { await env.DB.prepare("ALTER TABLE mem ADD COLUMN rs TEXT").run(); } catch (e) {}
    try { await env.DB.prepare("ALTER TABLE mem ADD COLUMN mu INTEGER").run(); } catch (e) {}
    try { await env.DB.prepare("ALTER TABLE mem ADD COLUMN ls INTEGER").run(); } catch (e) {}
    try { await env.DB.prepare("ALTER TABLE mem ADD COLUMN act TEXT").run(); } catch (e) {}
    try { await env.DB.prepare("ALTER TABLE mem ADD COLUMN crev INTEGER").run(); } catch (e) {}
    try { await env.DB.prepare("ALTER TABLE mem ADD COLUMN grp INTEGER").run(); } catch (e) {}
    try { await env.DB.prepare("ALTER TABLE mem ADD COLUMN img TEXT").run(); } catch (e) {}
    try { await env.DB.prepare("ALTER TABLE orooms ADD COLUMN nm TEXT").run(); } catch (e) {}
    try { await env.DB.prepare("ALTER TABLE orooms ADD COLUMN kd TEXT").run(); } catch (e) {}
    try { await env.DB.prepare("ALTER TABLE orooms ADD COLUMN lk INTEGER").run(); } catch (e) {}
    try { await env.DB.prepare("ALTER TABLE orooms ADD COLUMN cap INTEGER").run(); } catch (e) {}
    try { await env.DB.prepare("ALTER TABLE orooms ADD COLUMN rn TEXT").run(); } catch (e) {}
    try { await env.DB.prepare("ALTER TABLE orooms ADD COLUMN sel TEXT").run(); } catch (e) {}
    _dbOk = 1;
  }
  return mDB(env.DB);
}
async function online(p, b, env, J) {
  const db = await DB(env);
  if (p === "/o/login") {
    const id = String(b.id || "").trim().toLowerCase(), pw = String(b.pw || ""), now = Date.now();
    if (!id) return J({ error: { message: "IDを入れてください" } }, 400);
    const f = await db.prepare("SELECT n,t FROM fails WHERE id=?").bind(id).first();
    if (f && f.n >= 5 && now - f.t < 15 * 60000) return J({ error: { message: "ログインの失敗が続いたため、15分間ログインできません" } }, 429);
    let ok = false, adm = false;
    if (ADMIN_ID && id === ADMIN_ID) { ok = !!ADMIN_KEY && pw === ADMIN_KEY; adm = true; }
    else { const r = await db.prepare("SELECT ph FROM gms WHERE id=?").bind(id).first(); ok = !!r && r.ph === await sha2("gm:" + id + ":" + pw); }
    if (!ok) {
      const n = f && now - f.t < 15 * 60000 ? f.n + 1 : 1;
      await db.prepare("INSERT INTO fails(id,n,t) VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET n=excluded.n, t=excluded.t").bind(id, n, now).run();
      return J({ error: { message: "IDかパスワードが違います" } }, 403);
    }
    if (f) await db.prepare("DELETE FROM fails WHERE id=?").bind(id).run();
    return J({ tok: await mkTok(id, adm), id, adm });
  }
  // ---- オンライン村(パスワード方式・ログイン不要) ----
  const NOW = Date.now(), HB_OFF = 2 * 60e3, OLD = NOW - 30 * 60e3, END = "この村は終了しました（ホストが閉じたか、30分間つながっていませんでした）";
  if (p === "/o/cfg") { const r = await db.prepare("SELECT v FROM kv WHERE k='gmreq'").first(); return J({ gmreq: r && r.v === "1" ? 1 : 0 }); }
  // 公式の定型レギュ（管理者が上書き保存したもの。誰でも読める）
  if (p === "/o/presets") { const r = await db.prepare("SELECT v FROM kv WHERE k='offpresets'").first(); let L = []; try { L = r ? JSON.parse(r.v) : []; } catch (e) {} return J({ list: Array.isArray(L) ? L : [] }); }
  if (p === "/o/new") {
    { const r = await db.prepare("SELECT v FROM kv WHERE k='gmreq'").first(); if (r && r.v === "1" && !(await chkTok(b.tok))) return J({ error: { message: "管理者画面からGM登録が必要です。" } }, 403); }
    const pw = String(b.pw || "").trim();
    if (pw.length < 4 || pw.length > 60) return J({ error: { message: "パスワードは4〜20文字にしてください" } }, 400);
    // 決着した村は7日間残す（閉じた後・自動終了後に読めるように）。それ以外は30分で消す
    await db.prepare("DELETE FROM mem WHERE code IN (SELECT code FROM orooms WHERE t<? AND NOT (pub LIKE '%\"e\":%' AND t>?))").bind(OLD, NOW - 7 * 24 * 3600e3).run();
    await db.prepare("DELETE FROM orooms WHERE t<? AND NOT (pub LIKE '%\"e\":%' AND t>?)").bind(OLD, NOW - 7 * 24 * 3600e3).run();
    const pwh = await sha2("room:" + pw);
    if (await db.prepare("SELECT code FROM orooms WHERE pwh=? AND st<>'closed' AND t>?").bind(pwh, OLD).first()) return J({ error: { message: "このパスワードは他の村で使われています。別のパスワードにしてください" } }, 409);
    const code = b64u(crypto.getRandomValues(new Uint8Array(9))), hs = b64u(crypto.getRandomValues(new Uint8Array(18)));
    const nm = String(b.nm || "").trim().slice(0, 12) || null, kd = ["v", "s", "o"].includes(b.kd) ? b.kd : "o", lk = b.lk ? 1 : 0;
    if (nm && await db.prepare("SELECT code FROM orooms WHERE nm=? AND st<>'closed' AND t>?").bind(nm, OLD).first()) return J({ error: { message: "この名前は他の村で使われています。別の名前にしてください" } }, 409);
    // dr=1(オンライン人狼): 非公開で建てる。レギュを決めて公開(/o/h/reg の open)するまで一覧に出ず、合言葉でも入れない
    const dr = !!b.dr && kd === "o";
    await db.prepare("INSERT INTO orooms(code,pwh,hsh,st,pub,rev,t,nm,kd,lk) VALUES(?,?,?,?,NULL,0,?,?,?,?)").bind(code, pwh, await sha2("host:" + hs), dr ? "draft" : "open", Date.now(), nm, kd, lk).run();
    return J({ code, hs });
  }
  if (p === "/o/list") {
    const r = await db.prepare("SELECT o.nm AS nm, o.st AS st, COALESCE(o.kd,'o') AS kd, (o.pub IS NOT NULL) AS pb, COALESCE(o.lk,0) AS lk, o.cap AS cap, o.rn AS rn, o.sel AS sel, COUNT(m.pid) AS n FROM orooms o LEFT JOIN mem m ON m.code=o.code WHERE (o.st='open' OR o.pub IS NOT NULL) AND o.st<>'closed' AND o.nm IS NOT NULL AND o.t>? AND (COALESCE(o.kd,'o')='v' OR o.t>?) GROUP BY o.code ORDER BY o.t DESC LIMIT 50").bind(OLD, NOW - HB_OFF).all();
    return J({ items: (r.results || []).map(x => ({ nm: x.nm, n: x.n, st: x.st, kd: x.kd, pb: x.pb ? 1 : 0, lk: x.lk ? 1 : 0, cap: x.cap || null, rn: x.rn || null, sel: (() => { try { return x.sel ? JSON.parse(x.sel) : null; } catch (e) { return null; } })() })) });
  }
  // 見るだけ(名前不要): ホスト名の村で公開中のレギュ・ログを返す
  if (p === "/o/view") {
    const pw = String(b.pw || "").trim();
    if (!pw) return J({ error: { message: "bad" } }, 400);
    const rm = await db.prepare("SELECT st,pub,rev,nm FROM orooms WHERE pwh=? AND st<>'closed' AND t>?").bind(await sha2("room:" + pw), OLD).first();
    if (!rm) return J({ error: { message: "その村は見つかりませんでした（終了したか、30分間つながっていません）" } }, 404);
    return J({ st: rm.st, rev: rm.rev, nm: rm.nm, pub: rm.pub });
  }
  // 閉じた後の受け取り: 閉じた村に入っていた人(pid)だけ、閉じてから24時間以内・決着済みの村のデータを1回読める
  if (p === "/o/closed") {
    // 決着した村だけ、閉じた後（または30分つながらず自動で終わった後）7日間、読める。決着せずに閉じた村は読めない
    // 読めるのは、村に入っていた人(pid)と、村のパスワードを知っている人(見るだけ)。一覧には出さない
    const code = String(b.code || ""), pid = String(b.pid || ""), pw = String(b.pw || "").trim();
    const LIM = NOW - 7 * 24 * 3600e3;
    let rm = null;
    if (pw) {
      if (pw.length < 4 || pw.length > 60) return J({ error: { message: "bad" } }, 400);
      rm = await db.prepare("SELECT pub FROM orooms WHERE pwh=? AND (st='closed' OR t<?) AND t>? AND pub LIKE '%\"e\":%' ORDER BY t DESC LIMIT 1").bind(await sha2("room:" + pw), OLD, LIM).first();
    } else {
      if (!/^[A-Za-z0-9_-]{6,40}$/.test(code) || !/^[A-Za-z0-9_-]{10,40}$/.test(pid)) return J({ error: { message: "bad" } }, 400);
      rm = await db.prepare("SELECT o.pub AS pub FROM orooms o JOIN mem m ON m.code=o.code WHERE o.code=? AND m.pid=? AND (o.st='closed' OR o.t<?) AND o.t>? AND o.pub LIKE '%\"e\":%'").bind(code, pid, OLD, LIM).first();
    }
    let d = null; try { d = rm && rm.pub ? JSON.parse(rm.pub) : null; } catch (e) { d = null; }
    if (!d || !d.e) return J({ error: { message: END } }, 404);
    return J({ pub: JSON.stringify(d) });
  }
  if (p === "/o/pjoin") {
    const pw = String(b.pw || "").trim(), pid = String(b.pid || ""), name = String(b.name || "").trim().slice(0, 12), pk = JSON.stringify(b.pk || null);
    if (!pw) return J({ error: { message: "パスワードを入れてください" } }, 400);
    if (!/^[A-Za-z0-9_-]{10,40}$/.test(pid)) return J({ error: { message: "bad" } }, 400);
    if (!name) return J({ error: { message: "名前を入れてください" } }, 400);
    if (pk.length > 1000) return J({ error: { message: "bad" } }, 400);
    const rm = await db.prepare("SELECT code,st,kd,t,cap,hsh FROM orooms WHERE pwh=? AND st<>'closed' AND t>?").bind(await sha2("room:" + pw), OLD).first();
    if (!rm) return J({ error: { message: "このパスワードの村はありません" } }, 404);
    // 非公開(draft)の村は、ホスト本人(建てた時の hs)だけ入れる
    const hostOk = !!b.hs && rm.hsh === await sha2("host:" + String(b.hs));
    if (rm.st === "draft" && !hostOk && !(await db.prepare("SELECT pid FROM mem WHERE code=? AND pid=?").bind(rm.code, pid).first())) return J({ error: { message: "この村はまだ公開されていません。ホストがレギュを決めて公開すると入れます" } }, 409);
    const code = rm.code;
    if (await db.prepare("SELECT pid FROM mem WHERE code=? AND name=? AND pid<>?").bind(code, name, pid).first()) return J({ error: { message: "同じ名前の人がすでに参加しています" } }, 409);
    const me = await db.prepare("SELECT pid FROM mem WHERE code=? AND pid=?").bind(code, pid).first();
    if (!me) {
      if ((rm.kd || "o") !== "v" && rm.t < NOW - HB_OFF) return J({ error: { message: "この村は今、ホストとつながっていません。ホストが戻ると参加できます" } }, 409);
      if (rm.st !== "open" && !(rm.st === "draft" && hostOk)) return J({ error: { message: "この村は参加を締め切っています" } }, 409);
      // 人数の上限(13人・ホスト含む)。数えると入れるを1文で行い、同時に入っても超えないようにする
      const limOf = rm.cap || ((rm.kd || "o") === "o" ? ONL_MAX : GM_MAX); // 募集人数があればそれ。無ければオンラインは13人、GMのいる村は40人
      const ins = await db.prepare("INSERT INTO mem(code,pid,name,pk,card,t,ls) SELECT ?,?,?,?,NULL,?,? WHERE (SELECT COUNT(*) FROM mem WHERE code=?) < ? AND NOT EXISTS (SELECT 1 FROM mem WHERE code=? AND pid=?)").bind(code, pid, name, pk, NOW, NOW, code, limOf, code, pid).run();
      if (!ins.meta || !ins.meta.changes) {
        if (!(await db.prepare("SELECT pid FROM mem WHERE code=? AND pid=?").bind(code, pid).first())) return J({ error: { message: "満員です（募集は" + limOf + "人までです）" } }, 409);
      }
      return J({ code });
    }
    await db.prepare("INSERT INTO mem(code,pid,name,pk,card,t,ls) VALUES(?,?,?,?,NULL,?,?) ON CONFLICT(code,pid) DO UPDATE SET name=excluded.name, pk=excluded.pk, ls=excluded.ls").bind(code, pid, name, pk, NOW, NOW).run();
    return J({ code });
  }
  // 自分の画像(任意・小さなJPEG)。参加者の画面でミープルの代わりに出す。村が閉じると一緒に消える
  if (p === "/o/pimg") {
    const code = String(b.code || ""), pid = String(b.pid || ""), img = b.img ? String(b.img) : null;
    // 持ち主が用意した画像の番号(k:xxx)か、小さな正方形のJPEG
    if (img && !/^k:[a-z0-9]{1,12}$/.test(img) && (img.length > 12000 || !/^data:image\/jpeg;base64,[A-Za-z0-9+\/=]+$/.test(img))) return J({ error: { message: "画像は小さな正方形のJPEGにしてください" } }, 413);
    if (!/^[A-Za-z0-9_-]{6,40}$/.test(code) || !/^[A-Za-z0-9_-]{10,40}$/.test(pid)) return J({ error: { message: "bad" } }, 400);
    const rm = await db.prepare("SELECT st,t FROM orooms WHERE code=?").bind(code).first();
    if (!rm || rm.st === "closed" || rm.t < OLD) return J({ error: { message: END } }, 404);
    await db.prepare("UPDATE mem SET img=? WHERE code=? AND pid=?").bind(img, code, pid).run();
    return J({ ok: true });
  }
  if (p === "/o/pme" || p === "/o/pleave" || p === "/o/pact") {
    const code = String(b.code || ""), pid = String(b.pid || "");
    const rm = await db.prepare("SELECT st,pub,rev,t,COALESCE(kd,'o') AS kd,cap,rn FROM orooms WHERE code=?").bind(code).first();
    if (!rm || rm.st === "closed" || rm.t < OLD) return J({ error: { message: END } }, 404);
    if (p === "/o/pleave") { await db.prepare("DELETE FROM mem WHERE code=? AND pid=?").bind(code, pid).run(); return J({ ok: true }); }
    if (p === "/o/pact") { const a = JSON.stringify(b.a || null); if (a.length > 20000) return J({ error: { message: "bad" } }, 413); await db.prepare("UPDATE mem SET act=?, ls=? WHERE code=? AND pid=?").bind(a, NOW, code, pid).run(); return J({ ok: true }); }
    const me = await db.prepare("SELECT name,card,COALESCE(crev,0) AS crev,COALESCE(ls,t) AS ls FROM mem WHERE code=? AND pid=?").bind(code, pid).first();
    if (!me) return J({ error: { message: "30分間つながっていなかったため、村から外れました" } }, 404);
    if (me.ls < NOW - 60e3) await db.prepare("UPDATE mem SET ls=? WHERE code=? AND pid=?").bind(NOW, code, pid).run();
    const ms = await db.prepare("SELECT name,rs,mu,grp,img FROM mem WHERE code=? ORDER BY t").bind(code).all();
    const L = ms.results || [];
    return J({ now: Date.now(), st: rm.st, rev: rm.rev, pub: rm.pub, kd: rm.kd, cap: rm.cap || null, rn: rm.rn || null, me: me ? { name: me.name, crev: me.crev, card: +b.crev === me.crev ? undefined : me.card } : null, names: L.map(x => x.name), ims: L.filter(x => x.img).map(x => ({ n: x.name, i: x.img })), vc: L.filter(x => x.rs).map(x => ({ n: x.name, s: x.rs, m: x.mu ? 1 : 0, g: x.grp || 0 })) });
  }
  // ---- 音声通話(Cloudflare Realtime)の取り次ぎ ----
  if (p === "/o/rt") {
    if (!env.RT_APP || !env.RT_KEY) return J({ error: { message: "通話の設定(RT_APP / RT_KEY)がまだです" } }, 503);
    const code = String(b.code || ""), pid = String(b.pid || ""), op = String(b.op || "");
    const rm = await db.prepare("SELECT st,t FROM orooms WHERE code=?").bind(code).first();
    if (!rm || rm.st === "closed" || rm.t < OLD) return J({ error: { message: END } }, 404);
    const me = await db.prepare("SELECT rs,grp FROM mem WHERE code=? AND pid=?").bind(code, pid).first();
    if (!me) return J({ error: { message: "この村に参加していません" } }, 403);
    if (op === "grp") { const g = [1, 2, 3].includes(+b.g) ? +b.g : 0; await db.prepare("UPDATE mem SET grp=? WHERE code=? AND pid=?").bind(g, code, pid).run(); return J({ ok: true }); }
    if (op === "mute") { await db.prepare("UPDATE mem SET mu=? WHERE code=? AND pid=?").bind(b.m ? 1 : 0, code, pid).run(); return J({ ok: true }); }
    const RT = "https://rtc.live.cloudflare.com/v1/apps/" + env.RT_APP + "/sessions/", H = { Authorization: "Bearer " + env.RT_KEY, "Content-Type": "application/json" };
    if (op === "beat") {
      // 通話が続いている間、5分ごとに送られる。見積もりを足すだけ(止めない)
      const sid = String(b.sid || "");
      if (!sid || sid !== me.rs) return J({ error: { message: "通話の接続が切れました" } }, 409);
      await chargeCall(db, code, 5);
      return J({ ok: true });
    }
    if (op === "new") {
      // 月の見積もりが上限に近ければ、新しい通話だけ断る(村・進行・既存の通話は続く)
      const cu = await db.prepare("SELECT mb FROM calluse WHERE ym=?").bind(callCycleStart()).first();
      if ((cu ? cu.mb : 0) >= CALL_CAP_MB) return J({ error: { message: "今月の通話の上限に近いため、いまは新しい通話を始められません。村のゲームはそのまま続けられます。毎月7日（日本時間9時）に再開します。" } }, 503);
      await chargeCall(db, code, 5); // 最初の5分。続きは beat で足す
      const r = await fetch(RT + "new", { method: "POST", headers: H }), j = await r.json();
      if (!j.sessionId) return J({ error: { message: "通話を始められませんでした" } }, 502);
      await db.prepare("UPDATE mem SET rs=?, mu=0 WHERE code=? AND pid=?").bind(j.sessionId, code, pid).run();
      return J({ sid: j.sessionId });
    }
    const sid = String(b.sid || "");
    if (!sid || sid !== me.rs) return J({ error: { message: "通話の接続が切れました" } }, 409);
    // 声のグループ: 0=生きている人 1=死亡(議論も聞く) 2=死亡(議論は聞かない) 3=霊界で話せない(戻る可能性のある役の村)
    const vok = (a, b) => (a === 3 || b === 3) ? false : a === 0 ? b === 0 : (b !== 0 || a === 1);
    if (op === "tracks" && b.body && Array.isArray(b.body.tracks)) {
      for (const t of b.body.tracks) { if (!t || t.location !== "remote") continue;
        const tg = await db.prepare("SELECT grp FROM mem WHERE code=? AND rs=?").bind(code, String(t.sessionId || "")).first();
        if (!tg || !vok(me.grp || 0, tg.grp || 0)) return J({ error: { message: "この人の声は聞けません" } }, 403);
      }
    }
    const body = JSON.stringify(b.body || {});
    if (body.length > 60000) return J({ error: { message: "bad" } }, 413);
    const path = op === "tracks" ? ["tracks/new", "POST"] : op === "reneg" ? ["renegotiate", "PUT"] : op === "close" ? ["tracks/close", "PUT"] : null;
    if (!path) return J({ error: { message: "bad" } }, 400);
    const r = await fetch(RT + sid + "/" + path[0], { method: path[1], headers: H, body });
    return J(await r.json(), r.ok ? 200 : 502);
  }
  if (p.startsWith("/o/h/")) {
    const code = String(b.code || ""), rm = await db.prepare("SELECT hsh,st,t FROM orooms WHERE code=?").bind(code).first();
    if (!rm || rm.st === "closed" || rm.t < OLD) return J({ error: { message: END } }, 404);
    if (rm.hsh !== await sha2("host:" + String(b.hs || ""))) return J({ error: { message: "この村を操作する権限がありません" } }, 403);
    const touch = db.prepare("UPDATE orooms SET t=? WHERE code=? AND t<?").bind(NOW, code, NOW - 60e3);
    if (p === "/o/h/state") { await touch.run(); await db.prepare("DELETE FROM mem WHERE code=? AND COALESCE(ls,t)<?").bind(code, OLD).run(); const ms = await db.prepare("SELECT pid,name,pk,act,img FROM mem WHERE code=? ORDER BY t").bind(code).all(); const MS = ms.results || []; return J({ st: rm.st, mem: MS.map(x => ({ pid: x.pid, name: x.name, pk: x.pk, act: x.act })), ims: MS.filter(x => x.img).map(x => ({ n: x.name, i: x.img })) }); }
    if (p === "/o/h/cards") { const st = []; for (const [pid, c] of Object.entries(b.cards || {})) { const v = c ? JSON.stringify(c) : null; if (v && v.length > 900000) continue; st.push(db.prepare("UPDATE mem SET card=?, crev=COALESCE(crev,0)+1 WHERE code=? AND pid=?").bind(v, code, pid)); } if (st.length) await db.batch(st); await touch.run(); return J({ ok: true }); }
    if (p === "/o/h/st") { const st = String(b.st || ""); if (!["open", "closed", "locked"].includes(st)) return J({ error: { message: "bad" } }, 400); await db.prepare("UPDATE orooms SET st=?, rev=rev+1, t=? WHERE code=?").bind(st, Date.now(), code).run(); return J({ ok: true }); }
    if (p === "/o/h/reg") {
      // 募集人数とレギュ名を決める。open=1 で非公開(draft)から公開する。人数は今の参加者以上・13人まで
      const cap = Math.floor(+b.cap || 0), rn = String(b.rn || "").trim().slice(0, 20) || null;
      if (cap < 3 || cap > ONL_MAX) return J({ error: { message: "募集人数は3〜" + ONL_MAX + "人にしてください" } }, 400);
      if (rm.st !== "open" && rm.st !== "draft") return J({ error: { message: "いまは人数を変えられません" } }, 409);
      const n = await db.prepare("SELECT COUNT(*) AS n FROM mem WHERE code=?").bind(code).first();
      if (n.n > cap) return J({ error: { message: "今の参加者（" + n.n + "人）より少ない人数にはできません" } }, 409);
      // sel: 役職の数(入る前に見せる構成)。小さな数だけ受け取る
      const selObj = {}; for (const [k, v] of Object.entries(b.sel || {})) { const n = Math.floor(+v || 0); if (n > 0 && n <= 13 && String(k).length <= 12) selObj[String(k).slice(0, 12)] = n; }
      const selS = Object.keys(selObj).length && JSON.stringify(selObj).length <= 600 ? JSON.stringify(selObj) : null;
      await db.prepare("UPDATE orooms SET cap=?, rn=?, sel=?, rev=rev+1, t=?, st=CASE WHEN ? AND st='draft' THEN 'open' ELSE st END WHERE code=?").bind(cap, rn, selS, Date.now(), b.open ? 1 : 0, code).run();
      return J({ ok: true });
    }
    if (p === "/o/h/kick") { await db.prepare("DELETE FROM mem WHERE code=? AND pid=?").bind(code, String(b.pid || "")).run(); return J({ ok: true }); }
    if (p === "/o/h/pub") {
      if (b.pub && typeof b.pub === "object" && typeof b.pub.ai === "string") {
        const prev = await db.prepare("SELECT pub FROM orooms WHERE code=?").bind(code).first();
        let prevAi = ""; try { prevAi = (JSON.parse((prev && prev.pub) || "null") || {}).ai || ""; } catch (e) { }
        b.pub.ai = await bindAi(b.pub.ai, code, prevAi); if (!b.pub.ai) delete b.pub.ai;
      }
      const pub = JSON.stringify(b.pub || null); if (pub.length > 200000) return J({ error: { message: "データが大きすぎます" } }, 413);
      const st = [db.prepare("UPDATE orooms SET pub=?, rev=rev+1, t=?" + (b.start ? ", st='started'" : "") + " WHERE code=?").bind(pub, Date.now(), code)];
      for (const [pid, c] of Object.entries(b.cards || {})) { const v = c ? JSON.stringify(c) : null; if (v && v.length > 900000) continue; st.push(db.prepare("UPDATE mem SET card=?, crev=COALESCE(crev,0)+1 WHERE code=? AND pid=?").bind(v, code, pid)); }
      await db.batch(st); return J({ ok: true, now: Date.now() });
    }
    return J({ error: { message: "not found" } }, 404);
  }
  if (p === "/o/join" || p === "/o/me" || p === "/o/leave") {
    const code = String(b.code || "").toUpperCase(), pid = String(b.pid || "");
    if (!/^[A-Z0-9]{4,8}$/.test(code) || !/^[A-Za-z0-9_-]{10,40}$/.test(pid)) return J({ error: { message: "合言葉が正しくありません" } }, 400);
    const rm = await db.prepare("SELECT st,pub,rev FROM rooms WHERE code=?").bind(code).first();
    if (!rm) return J({ error: { message: "この合言葉の村はありません" } }, 404);
    if (p === "/o/join") {
      const name = String(b.name || "").trim().slice(0, 12), pk = JSON.stringify(b.pk || null);
      if (!name) return J({ error: { message: "名前を入れてください" } }, 400);
      if (pk.length > 1000) return J({ error: { message: "bad" } }, 400);
      const ex = await db.prepare("SELECT pid FROM mem WHERE code=? AND name=? AND pid<>?").bind(code, name, pid).first();
      if (ex) return J({ error: { message: "同じ名前の人がすでに参加しています" } }, 409);
      const me = await db.prepare("SELECT pid FROM mem WHERE code=? AND pid=?").bind(code, pid).first();
      if (!me) {
        if (rm.st !== "open") return J({ error: { message: "この村はすでに始まっています" } }, 409);
        const c = await db.prepare("SELECT COUNT(*) AS n FROM mem WHERE code=?").bind(code).first();
        if (c.n >= 40) return J({ error: { message: "参加者が多すぎます" } }, 409);
      }
      await db.prepare("INSERT INTO mem(code,pid,name,pk,card,t) VALUES(?,?,?,?,NULL,?) ON CONFLICT(code,pid) DO UPDATE SET name=excluded.name, pk=excluded.pk").bind(code, pid, name, pk, Date.now()).run();
      return J({ ok: true });
    }
    if (p === "/o/leave") { await db.prepare("DELETE FROM mem WHERE code=? AND pid=?").bind(code, pid).run(); return J({ ok: true }); }
    const me = await db.prepare("SELECT name,card FROM mem WHERE code=? AND pid=?").bind(code, pid).first();
    const ms = await db.prepare("SELECT name FROM mem WHERE code=? ORDER BY t").bind(code).all();
    return J({ st: rm.st, rev: rm.rev, pub: rm.st === "started" ? rm.pub : null, me: me ? { name: me.name, card: me.card } : null, names: (ms.results || []).map(x => x.name) });
  }
  const u = await chkTok(b.tok);
  if (!u) return J({ error: { message: "ログインし直してください" } }, 401);
  if (p.startsWith("/o/adm/")) {
    if (!u.adm) return J({ error: { message: "権限がありません" } }, 403);
    if (p === "/o/adm/list") { const r = await db.prepare("SELECT id,t FROM gms ORDER BY t DESC").all(); return J({ items: r.results || [] }); }
    if (p === "/o/adm/stat") {
      // 中継が数えた値を返す(Cloudflareの鍵は使わない)。未反映の分も含めるため、先に書き出す。
      await flushUse(env.DB, true);
      const r = await db.prepare("SELECT day,req,rr,rw FROM usage ORDER BY day DESC LIMIT 62").all();
      const L = r.results || [], T = dayUTC(), M = T.slice(0, 8) + "01";
      const pick = arr => ({ req: arr.reduce((a, x) => a + x.req, 0), rr: arr.reduce((a, x) => a + x.rr, 0), rw: arr.reduce((a, x) => a + x.rw, 0) });
      const cu = await db.prepare("SELECT mb FROM calluse WHERE ym=?").bind(callCycleStart()).first();
      return J({ at: new Date().toISOString(), today: pick(L.filter(x => x.day === T)), month: pick(L.filter(x => x.day >= M)), days: L.slice(0, 14).map(x => ({ d: x.day, req: x.req, rr: x.rr, rw: x.rw })), stage: stageNow(), lim: LIM, call: { mb: cu ? cu.mb : 0, cap: CALL_CAP_MB, from: callCycleStart(), next: callNextReset() } });
    }
    if (p === "/o/adm/presets") {
      const L = Array.isArray(b.list) ? b.list : null;
      const ok = !!L && L.length <= 300 && L.every(q => q && Number.isInteger(q.n) && q.n >= 1 && q.n <= 99 && typeof q.bid === "string" && q.bid.length > 0 && q.bid.length <= 300 && q.sel && typeof q.sel === "object");
      if (!ok) return J({ error: { message: "定型レギュの形式が違います" } }, 400);
      const s = JSON.stringify(L.map(q => ({ n: q.n, name: String(q.name || "").slice(0, 12), sel: q.sel, reg: q.reg || null, bid: q.bid })));
      if (s.length > 300000) return J({ error: { message: "定型レギュが大きすぎます" } }, 400);
      const cur = await db.prepare("SELECT v FROM kv WHERE k='offpresets'").first();
      if (cur) await db.prepare("INSERT INTO kv(k,v) VALUES('offpresets_prev',?) ON CONFLICT(k) DO UPDATE SET v=excluded.v").bind(cur.v).run();
      await db.prepare("INSERT INTO kv(k,v) VALUES('offpresets',?) ON CONFLICT(k) DO UPDATE SET v=excluded.v").bind(s).run();
      return J({ ok: true, n: L.length });
    }
    if (p === "/o/adm/presets/undo") {
      const pv = await db.prepare("SELECT v FROM kv WHERE k='offpresets_prev'").first();
      if (!pv) return J({ error: { message: "戻せる前の内容がありません" } }, 400);
      const cur = await db.prepare("SELECT v FROM kv WHERE k='offpresets'").first();
      await db.prepare("INSERT INTO kv(k,v) VALUES('offpresets',?) ON CONFLICT(k) DO UPDATE SET v=excluded.v").bind(pv.v).run();
      if (cur) await db.prepare("INSERT INTO kv(k,v) VALUES('offpresets_prev',?) ON CONFLICT(k) DO UPDATE SET v=excluded.v").bind(cur.v).run();
      else await db.prepare("DELETE FROM kv WHERE k='offpresets_prev'").run();
      return J({ ok: true });
    }
    if (p === "/o/adm/cfg") { await db.prepare("INSERT INTO kv(k,v) VALUES('gmreq',?) ON CONFLICT(k) DO UPDATE SET v=excluded.v").bind(b.gmreq ? "1" : "0").run(); return J({ ok: true, gmreq: b.gmreq ? 1 : 0 }); }
    const id = String(b.id || "").trim().toLowerCase();
    if (!/^[a-z0-9_-]{3,20}$/.test(id) || id === "admin" || id === ADMIN_ID) return J({ error: { message: "IDは半角英数字3〜20文字です" } }, 400);
    if (p === "/o/adm/add") {
      const pw = String(b.pw || "");
      if (pw.length < 6) return J({ error: { message: "パスワードは6文字以上です" } }, 400);
      await db.prepare("INSERT INTO gms(id,ph,t) VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET ph=excluded.ph").bind(id, await sha2("gm:" + id + ":" + pw), Date.now()).run();
      return J({ ok: true });
    }
    if (p === "/o/adm/del") { await db.prepare("DELETE FROM gms WHERE id=?").bind(id).run(); return J({ ok: true }); }
  }
  if (p === "/o/pass") {
    if (u.adm) return J({ error: { message: "管理者のパスワードはここでは変えられません" } }, 400);
    const pw = String(b.pw || "");
    if (pw.length < 6) return J({ error: { message: "パスワードは6文字以上です" } }, 400);
    await db.prepare("UPDATE gms SET ph=? WHERE id=?").bind(await sha2("gm:" + u.id + ":" + pw), u.id).run();
    return J({ ok: true });
  }
  if (p === "/o/room/new") {
    const old = Date.now() - 864e5 * 3;
    await db.prepare("DELETE FROM mem WHERE code IN (SELECT code FROM rooms WHERE t<?)").bind(old).run();
    await db.prepare("DELETE FROM rooms WHERE t<?").bind(old).run();
    const C = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
    for (let k = 0; k < 8; k++) {
      const a = crypto.getRandomValues(new Uint8Array(5)), code = [...a].map(x => C[x % C.length]).join("");
      const r = await db.prepare("INSERT OR IGNORE INTO rooms(code,gm,st,pub,rev,t) VALUES(?,?,'open',NULL,0,?)").bind(code, u.id, Date.now()).run();
      if (r.meta && r.meta.changes) return J({ code });
    }
    return J({ error: { message: "合言葉を作れませんでした" } }, 500);
  }
  const code = String(b.code || "").toUpperCase(), rm = await db.prepare("SELECT gm,st FROM rooms WHERE code=?").bind(code).first();
  if (!rm || (rm.gm !== u.id && !u.adm)) return J({ error: { message: "この村を操作する権限がありません" } }, 403);
  if (p === "/o/room/state") { const ms = await db.prepare("SELECT pid,name,pk FROM mem WHERE code=? ORDER BY t").bind(code).all(); return J({ st: rm.st, mem: ms.results || [] }); }
  if (p === "/o/room/deal") {
    const pub = JSON.stringify(b.pub || null);
    if (pub.length > 150000) return J({ error: { message: "データが大きすぎます" } }, 413);
    const st = [db.prepare("UPDATE rooms SET st='started', pub=?, rev=rev+1, t=? WHERE code=?").bind(pub, Date.now(), code)];
    for (const [pid, c] of Object.entries(b.cards || {})) { const v = JSON.stringify(c); if (v.length > 6000) continue; st.push(db.prepare("UPDATE mem SET card=? WHERE code=? AND pid=?").bind(v, code, pid)); }
    await db.batch(st);
    return J({ ok: true });
  }
  if (p === "/o/room/reopen") { await db.batch([db.prepare("UPDATE rooms SET st='open', pub=NULL, rev=rev+1, t=? WHERE code=?").bind(Date.now(), code), db.prepare("UPDATE mem SET card=NULL WHERE code=?").bind(code)]); return J({ ok: true }); }
  if (p === "/o/room/kick") { await db.prepare("DELETE FROM mem WHERE code=? AND pid=?").bind(code, String(b.pid || "")).run(); return J({ ok: true }); }
  return J({ error: { message: "not found" } }, 404);
}

export default {
  async fetch(req, env) {
    SECRET = (env && env.SECRET) || ""; ADMIN_ID = (env && env.ADMIN_ID) || ""; ADMIN_KEY = (env && env.ADMIN_KEY) || "";
    if (!SECRET) return new Response(JSON.stringify({ error: { message: "サーバーの設定(SECRET)がまだです" } }), { status: 503, headers: { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*" } });
    const o = req.headers.get("Origin") || "";
    const ok = OK_ORIGIN.test(o);
    const H = { "Access-Control-Allow-Origin": ok ? o : "null", "Access-Control-Allow-Methods": "POST, OPTIONS", "Access-Control-Allow-Headers": "Content-Type", "Vary": "Origin", "Content-Type": "application/json" };
    let lim = null;
    const J = (x, s = 200) => new Response(JSON.stringify(lim ? Object.assign({ lim }, x) : x), { status: s, headers: H });
    _pend.req += 1;
    if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: H });
    if (req.method === "GET") return J({ ok: true, app: "jinro-ai" });
    if (!ok) return J({ error: { message: "このページからは使えません" } }, 403);
    if (req.method !== "POST") return J({ error: { message: "method" } }, 405);
    let b;
    try { b = await req.json(); } catch (e) { return J({ error: { message: "bad request" } }, 400); }
    const p = new URL(req.url).pathname;
    if (env && env.DB) await flushUse(env.DB, false);
    const st = stageNow();
    if (st && (st === 2 ? !KEEP2.test(p) : STOP1.includes(p))) {
      lim = { st, msg: STOP_MSG[st], until: nextResetISO() };
      return J({ error: { message: STOP_MSG[st], code: "paused" } }, 503);
    }
    if (st) lim = { st, msg: STOP_MSG[st], until: nextResetISO() };

    if (p === "/seal") {
      const key = String(b.key || "").trim();
      if (!/^[0-9A-Za-z_.-]{20,200}$/.test(key)) return J({ error: { message: "API key not valid" } }, 400);
      const r = await fetch(G + "models?pageSize=1", { headers: { "x-goog-api-key": key } });
      if (!r.ok) { const j = await r.json().catch(() => ({})); return J({ error: (j && j.error) || { message: "API key not valid" } }, 400); }
      return J({ t: NEWT + await seal(key) });
    }

    if (p.startsWith("/o/")) { try { return await online(p, b, env, J); } catch (e) { return J({ error: { message: String(e.message || e) } }, 500); } }
    // ===== 村の共有(ID+パスワード) =====
    if (p.startsWith("/s/")) {
      if (!env || !(env.SHARE || env.KV)) return J({ error: { message: "共有の保存場所(KV)が未設定です" } }, 500);
      const KV = env.SHARE || env.KV, id = String(b.id || "").toLowerCase();
      if (!/^[a-z0-9_-]{3,20}$/.test(id)) return J({ error: { message: "IDは半角英数字(3〜20文字)です" } }, 400);
      const sha = async s => b64u(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s)));
      const owner = async () => { const o = await KV.get("o:" + id); return o && o === await sha("own:" + String(b.own || "")); };
      if (p === "/s/reg") {
        if (String(b.own || "").length < 20) return J({ error: { message: "bad" } }, 400);
        const o = await KV.get("o:" + id);
        if (o) return o === await sha("own:" + b.own) ? J({ ok: true }) : J({ error: { message: "このIDはすでに使われています" } }, 409);
        await KV.put("o:" + id, await sha("own:" + b.own));
        return J({ ok: true });
      }
      if (p === "/s/get") {
        const slot = String(b.slot || "cur");
        if (slot !== "cur" && !(await owner())) return J({ error: { message: "権限がありません" } }, 403);
        if (!/^(cur|a\d{10,14})$/.test(slot)) return J({ error: { message: "bad" } }, 400);
        const v = await KV.get("d:" + id + ":" + slot);
        return v ? new Response(v, { status: 200, headers: H }) : J({ error: { message: "まだ公開されていません" } }, 404);
      }
      if (!(await owner())) return J({ error: { message: "このIDを操作する権限がありません" } }, 403);
      if (p === "/s/put") {
        const slot = String(b.slot || "cur");
        if (!/^(cur|a\d{10,14})$/.test(slot)) return J({ error: { message: "bad" } }, 400);
        const v = JSON.stringify({ x: String(b.data || ""), t: Date.now(), m: b.meta || null });
        if (v.length > 300000) return J({ error: { message: "データが大きすぎます" } }, 413);
        await KV.put("d:" + id + ":" + slot, v, slot === "cur" ? { expirationTtl: 60 * 60 * 24 * 90 } : { metadata: b.meta || null });
        return J({ ok: true });
      }
      if (p === "/s/bind") { // 共有の村の鍵を、共有のIDに結び付け直す。終わった村は印を付けて使えなくする
        const sid = "s:" + id;
        const prev = (await KV.get("ai:" + id)) || "";
        const out = !b.ended && typeof b.ai === "string" && b.ai ? await bindAi(b.ai, sid, prev) : "";
        if (out) await KV.put("ai:" + id, out); // 断られたときは前の鍵の記録を消さない（締切後の同じ村の鍵の照合に使う）
        if (b.ended) await KV.put("aiend:" + id, "1"); else await KV.delete("aiend:" + id);
        return J({ ai: out });
      }
      if (p === "/s/list") {
        const r = await KV.list({ prefix: "d:" + id + ":a", limit: 200 });
        return J({ items: r.keys.map(k => ({ slot: k.name.split(":").pop(), meta: k.metadata || null })) });
      }
      if (p === "/s/del") {
        const slot = String(b.slot || "");
        if (!/^a\d{10,14}$/.test(slot)) return J({ error: { message: "bad" } }, 400);
        await KV.delete("d:" + id + ":" + slot);
        return J({ ok: true });
      }
      return J({ error: { message: "not found" } }, 404);
    }

    const ai = await openAi(b.t);
    if (!ai) return J({ error: { message: "GMのAI設定が無効です" } }, 400);
    const key = ai.k;

    if (p === "/models") {
      if (!ai.u && !(await aiOk(ai, env))) return J({ error: { message: "この村ではAIを使えません（村が終わったか、期限が過ぎています）" } }, 403);
      const r = await fetch(G + "models?pageSize=1000", { headers: { "x-goog-api-key": key } });
      return new Response(r.body, { status: r.status, headers: H });
    }
    if (p === "/gen") {
      if (!(await aiOk(ai, env))) return J({ error: { message: "この村ではAIを使えません（村が終わったか、期限が過ぎています）" } }, 403);
      const m = String(b.model || "");
      if (!/^[a-z0-9.-]+$/.test(m) || !/flash/.test(m)) return J({ error: { message: "model" } }, 400);
      const body = JSON.stringify(b.body || {});
      if (body.length > 100000) return J({ error: { message: "too large" } }, 413);
      const r = await fetch(G + "models/" + m + ":generateContent", { method: "POST", headers: { "Content-Type": "application/json", "x-goog-api-key": key }, body });
      return new Response(r.body, { status: r.status, headers: H });
    }
    return J({ error: { message: "not found" } }, 404);
  }
};
