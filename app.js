import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { SUPABASE_URL, SUPABASE_KEY, VAPID_PUBLIC, PUSH } from "./config.js";
const IN_APP = location.hostname === "localhost";   // bundled Android app
import { makeSticker } from "./stickers.js";
import { decorate } from "./deco.js";
import { compressImage, Recorder, baseMime, extOf, MAX_VOICE_SECS, voiceErrorText } from "./media.js";

const sb = createClient(SUPABASE_URL, SUPABASE_KEY);
const $ = (id) => document.getElementById(id);
const DOMAIN = "@chatapp.example.com";
const ONLINE_MS = 70000;
let skew = 0;                    // server time minus device time, so a wrong phone clock cannot break presence
let summary = {};                // conversation id -> {unread, last_at, last_id}
let otherRead = 0;               // last message id the other person has read (direct chats)
const lastMarked = {};
let presenceBound = false, lastBeat = 0;

let me = null, mode = "login";
let convs = [], profiles = {}, friends = [], rels = [];
let current = null, lastId = 0, replyTo = null;
let channel = null, typingCh = null, typingReady = false;
let timers = [];
let pendingRecovery = false;     // new account: show the recovery code once after the first sign-in
let prefs = {};                  // conversation id -> {pinned, muted}
let reacts = {};                 // message id -> {userId: emoji}
let searchOn = false;
const msgCache = new Map();      // id -> message (current conversation)
const urlCache = new Map();      // sticker path -> {url, exp}
const typingTimers = {};
let lastTypingSent = 0;

function el(tag, props = {}, ...kids) {
  const e = document.createElement(tag);
  Object.assign(e, props);
  kids.forEach((k) => e.append(k));
  return e;
}
const fmt = (d) => new Date(d).toLocaleTimeString("ar", { hour: "2-digit", minute: "2-digit" });
const nowMs = () => Date.now() + skew;
const isOnline = (p) => p && p.last_seen && nowMs() - new Date(p.last_seen).getTime() < ONLINE_MS;
function statusText(p) {
  if (!p || !p.last_seen) return "";
  if (isOnline(p)) return "متصل الآن";
  const d = new Date(p.last_seen), now = new Date(nowMs());
  const same = d.toDateString() === now.toDateString();
  const y = new Date(now.getTime() - 864e5).toDateString() === d.toDateString();
  const day = same ? "اليوم" : y ? "أمس" : d.toLocaleDateString("ar", { day: "numeric", month: "short" });
  return `آخر ظهور ${day} ${fmt(d)}`;
}
async function cacheProfiles(ids) {
  const need = [...new Set(ids)].filter(Boolean);
  if (!need.length) return;
  const { data } = await sb.from("profiles").select("*").in("id", need);
  (data || []).forEach((p) => (profiles[p.id] = p));
}

// ---------- modal ----------
function openModal(...nodes) {
  const card = $("modal-card");
  card.replaceChildren(...nodes);
  $("modal").classList.remove("hidden");
}
function closeModal() { $("modal").classList.add("hidden"); }
$("modal").addEventListener("click", (e) => { if (e.target === $("modal")) closeModal(); });

// ---------- auth ----------
function setMode(m) {
  mode = m;
  $("tab-login").classList.toggle("active", m === "login");
  $("tab-signup").classList.toggle("active", m === "signup");
  $("f-name").classList.toggle("hidden", m === "login");
  $("f-invite").classList.toggle("hidden", m === "login");
  $("forgot").classList.toggle("hidden", m !== "login");
  $("auth-submit").textContent = m === "login" ? "دخول" : "إنشاء حساب";
  $("f-pass").autocomplete = m === "login" ? "current-password" : "new-password";
  $("auth-err").textContent = "";
}
$("tab-login").onclick = () => setMode("login");
$("tab-signup").onclick = () => setMode("signup");

$("auth-form").onsubmit = async (e) => {
  e.preventDefault();
  const username = $("f-user").value.trim().toLowerCase();
  const password = $("f-pass").value;
  const err = $("auth-err");
  err.textContent = "";
  if (!/^[a-z0-9_]{3,20}$/.test(username)) { err.textContent = "اسم المستخدم: ٣ لـ ٢٠ حرف إنجليزي أو أرقام أو _"; return; }
  if (password.length < 6) { err.textContent = "كلمة السر قصيرة (٦ أحرف على الأقل)"; return; }
  $("auth-submit").disabled = true;
  try {
    if (mode === "signup") {
      const display_name = $("f-name").value.trim() || username;
      const invite = $("f-invite").value.trim().toUpperCase();
      if (!invite) { err.textContent = "التسجيل بدعوة فقط. اكتب كود الدعوة."; return; }
      const chk = await sb.rpc("signup_check", { uname: username, code: invite });
      if (chk.error) throw chk.error;
      if (chk.data === "bad_invite") { err.textContent = "كود الدعوة غلط أو منتهي"; return; }
      if (chk.data === "taken") { err.textContent = "اسم المستخدم مأخوذ"; return; }
      if (chk.data !== "ok") { err.textContent = "اسم المستخدم غير صالح"; return; }
      pendingRecovery = true;
      const { data, error } = await sb.auth.signUp({ email: username + DOMAIN, password, options: { data: { username, display_name, invite } } });
      if (error) throw error;
      if (!data.session) {
        const r = await sb.auth.signInWithPassword({ email: username + DOMAIN, password });
        if (r.error) throw r.error;
      }
    } else {
      const { error } = await sb.auth.signInWithPassword({ email: username + DOMAIN, password });
      if (error) throw error;
    }
  } catch (ex) {
    const m = (ex.message || "").toLowerCase();
    pendingRecovery = false;
    err.textContent = m.includes("already") || m.includes("database error") ? "اسم المستخدم مأخوذ" :
      m.includes("invalid login") ? "اسم المستخدم أو كلمة السر غلط" : "صار خطأ: " + ex.message;
  } finally {
    $("auth-submit").disabled = false;
  }
};
$("logout").onclick = async () => { await sb.auth.signOut(); };
sb.auth.onAuthStateChange((_ev, session) => {
  setTimeout(() => (session ? boot(session.user) : showAuth()), 0);
});

function showAuth() {
  me = null; current = null; summary = {}; prefs = {}; reacts = {}; els.clear();
  Object.keys(lastMarked).forEach((k) => delete lastMarked[k]);
  stopLive();
  $("app").classList.add("hidden");
  $("auth").classList.remove("hidden");
  $("f-pass").value = "";
}

async function boot(user) {
  if (me && me.id === user.id) return;
  const { data, error } = await sb.from("profiles").select("*").eq("id", user.id).single();
  if (error || !data) { await sb.auth.signOut(); showAuth(); $("auth-err").textContent = "انتهت الجلسة. سجّل دخول من جديد."; return; }
  me = data;
  profiles[me.id] = me;
  $("me-name").textContent = me.display_name;
  setMeAvatar();
  $("me-user").textContent = "@" + me.username;
  $("auth").classList.add("hidden");
  $("app").classList.remove("hidden", "in-chat");
  $("chat").classList.add("hidden");
  $("placeholder").classList.remove("hidden");
  await Promise.all([loadFriends(), loadConvs()]);
  startLive();
  resyncPush();
  if (pendingRecovery) { pendingRecovery = false; showNewRecovery(true); }
}


// ---------- theme ----------
function applyTheme(t) {
  document.documentElement.dataset.theme = t;
  try { localStorage.setItem("theme", t); } catch {}
}
applyTheme((() => { try { return localStorage.getItem("theme") || "light"; } catch { return "light"; } })());

// ---------- recovery code ----------
async function showNewRecovery(first) {
  const { data, error } = await sb.rpc("new_recovery_code");
  if (error || !data) { alert("ما قدرت أولّد كود الاسترجاع"); return; }
  const box = el("div", { className: "code-box", textContent: data });
  box.setAttribute("dir", "ltr");
  const cp = el("button", { textContent: "نسخ الكود", onclick: async () => { try { await navigator.clipboard.writeText(data); cp.textContent = "اننسخ"; } catch {} } });
  openModal(el("h2", { className: "engrave", textContent: "كود استرجاع الحساب" }),
    el("p", { className: "sub", textContent: (first ? "حسابك جاهز. " : "") + "احفظ هالكود بمكان آمن (صوّره أو اكتبه). بيطلع مرة وحدة بس، وإذا نسيت كلمة السر هو الطريقة الوحيدة لاسترجاع الحساب." + (first ? "" : " هذا الكود بيلغي أي كود قديم.") }),
    box, el("div", { className: "sheet" }, cp, el("button", { className: "primary", textContent: "حفظته", onclick: closeModal })));
}
$("forgot").onclick = () => {
  const u = el("input", { placeholder: "اسم المستخدم", autocapitalize: "none" }); u.setAttribute("dir", "ltr");
  const c = el("input", { placeholder: "كود الاسترجاع (XXXX-XXXX-...)" }); c.setAttribute("dir", "ltr");
  const p = el("input", { type: "password", placeholder: "كلمة السر الجديدة (٦ أحرف على الأقل)" }); p.setAttribute("dir", "ltr");
  const err = el("p", { className: "err" });
  const go = el("button", { className: "primary", textContent: "تغيير كلمة السر" });
  go.onclick = async () => {
    err.textContent = ""; go.disabled = true;
    const uname = u.value.trim().toLowerCase().replace(/^@/, "");
    const { data, error } = await sb.rpc("reset_password", { uname, code: c.value, newpass: p.value });
    go.disabled = false;
    if (error) { err.textContent = "صار خطأ، جرب بعدين"; return; }
    if (data === "weak") { err.textContent = "كلمة السر لازم ٦ أحرف على الأقل"; return; }
    if (data === "locked") { err.textContent = "محاولات كثيرة غلط. انتظر ساعة وجرب."; return; }
    if (typeof data !== "string" || !data.startsWith("ok:")) { err.textContent = "اسم المستخدم أو الكود غلط"; return; }
    const fresh = data.slice(3);
    const { error: e2 } = await sb.auth.signInWithPassword({ email: uname + DOMAIN, password: p.value });
    const box = el("div", { className: "code-box", textContent: fresh }); box.setAttribute("dir", "ltr");
    openModal(el("h2", { className: "engrave", textContent: "انغيّرت كلمة السر" }),
      el("p", { className: "sub", textContent: (e2 ? "سجّل دخول بكلمة السر الجديدة. " : "") + "هذا كود الاسترجاع الجديد، احفظه. الكود القديم ما عاد يشتغل." }),
      box, el("div", { className: "sheet" }, el("button", { className: "primary", textContent: "حفظته", onclick: closeModal })));
  };
  openModal(el("h2", { className: "engrave", textContent: "استرجاع الحساب" }), el("p", { className: "sub", textContent: "اكتب اسمك وكود الاسترجاع اللي حصلت عليه وقت التسجيل." }), u, c, p, err,
    el("div", { className: "row" }, el("button", { className: "ghost", textContent: "إلغاء", onclick: closeModal }), go));
};


// ---------- push notifications ----------
const pushOK = () => "serviceWorker" in navigator && "PushManager" in window && "Notification" in window;
const b64u8 = (s) => { const p = "=".repeat((4 - (s.length % 4)) % 4); const r = atob((s + p).replace(/-/g, "+").replace(/_/g, "/")); return Uint8Array.from([...r].map((c) => c.charCodeAt(0))); };
async function pushSub() {
  if (!pushOK()) return null;
  const reg = await navigator.serviceWorker.getRegistration("sw.js") || await navigator.serviceWorker.getRegistration();
  return reg ? reg.pushManager.getSubscription() : null;
}
async function enablePush() {
  const perm = await Notification.requestPermission();
  if (perm !== "granted") return "denied";
  const reg = await navigator.serviceWorker.register("sw.js");
  await navigator.serviceWorker.ready;
  let sub = await reg.pushManager.getSubscription();
  if (!sub) sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: b64u8(VAPID_PUBLIC) });
  const j = sub.toJSON();
  const { error } = await sb.rpc("save_push", { ep: j.endpoint, p: j.keys.p256dh, a: j.keys.auth });
  return error ? "error" : "ok";
}
async function disablePush() {
  const sub = await pushSub();
  if (sub) { await sb.rpc("remove_push", { ep: sub.endpoint }); await sub.unsubscribe(); }
}
async function resyncPush() {   // keep the saved subscription tied to whoever is signed in on this device
  try {
    if (!pushOK() || Notification.permission !== "granted") return;
    const sub = await pushSub();
    if (sub) { const j = sub.toJSON(); await sb.rpc("save_push", { ep: j.endpoint, p: j.keys.p256dh, a: j.keys.auth }); }
  } catch {}
}

// ---------- settings + invites (admin) ----------
$("settings").onclick = () => {
  const dark = document.documentElement.dataset.theme === "dark";
  const parts = [el("h2", { className: "engrave", textContent: "الإعدادات" })];
  const tb = el("button", { textContent: dark ? "☀️ الوضع الفضي (فاتح)" : "🌙 الوضع الداكن" });
  tb.onclick = () => { applyTheme(dark ? "light" : "dark"); closeModal(); };
  const avRow = el("div", { className: "avatar-row" }, avatarNode(me, "big"),
    el("div", { className: "grow" }, el("b", { textContent: "الصورة الشخصية" }), el("br"), el("small", { className: "sub", textContent: "بتظهر لأصحابك بالمحادثات والمجموعات" })));
  const pb = el("button", { textContent: "🖼️ تغيير الصورة الشخصية" });
  pb.onclick = () => { closeModal(); pickAvatar(); };
  parts.push(avRow, pb);
  if (me.avatar_path) {
    const db = el("button", { className: "danger", textContent: "🗑️ إزالة الصورة" });
    db.onclick = async () => {
      db.disabled = true;
      const old = me.avatar_path;
      const { error } = await sb.from("profiles").update({ avatar_path: null }).eq("id", me.id);
      if (error) { db.disabled = false; return; }
      me.avatar_path = null; if (profiles[me.id]) profiles[me.id].avatar_path = null;
      if (old) { try { await sb.storage.from("avatars").remove([old]); } catch {} }
      setMeAvatar(); renderConvs(); renderFriendList();
      closeModal();
    };
    parts.push(db);
  }
  const rb = el("button", { textContent: "🔑 كود استرجاع جديد" });
  rb.onclick = () => showNewRecovery(false);
  parts.push(el("div", { className: "sheet" }, tb, rb));
  if (me.is_admin) {
    const ab = el("button", { className: "primary", textContent: "🎟️ أكواد الدعوة" });
    ab.onclick = showInvites;
    parts.push(el("div", { className: "sheet" }, ab));
  }
  if (PUSH) addPushControls(parts);
  parts.push(el("div", { className: "sheet" }, el("button", { textContent: "إغلاق", onclick: closeModal })));
  openModal(...parts);
};
function addPushControls(parts) {
  const nb = el("button", { textContent: "🔔 الإشعارات" });
  const nmsg = el("p", { className: "sub" });
  if (!pushOK()) { nb.disabled = true; nmsg.textContent = IN_APP ? "إشعارات تطبيق الأندرويد تحتاج إعداد Firebase (مش مفعّلة بعد)." : "المتصفح هاد ما بيدعم الإشعارات. افتح الموقع بكروم (أندرويد) أو Safari بعد «إضافة للشاشة الرئيسية» (آيفون) وفعّلها من هناك."; }
  else pushSub().then((s) => { nb.textContent = s && Notification.permission === "granted" ? "🔕 إيقاف الإشعارات على هالجهاز" : "🔔 تفعيل الإشعارات على هالجهاز"; nb.dataset.on = s && Notification.permission === "granted" ? "1" : ""; });
  nb.onclick = async () => {
    nb.disabled = true;
    if (nb.dataset.on) { await disablePush(); nb.dataset.on = ""; nb.textContent = "🔔 تفعيل الإشعارات على هالجهاز"; nmsg.textContent = "انوقفت"; }
    else {
      const r = await enablePush();
      if (r === "ok") { nb.dataset.on = "1"; nb.textContent = "🔕 إيقاف الإشعارات على هالجهاز"; nmsg.textContent = "اشتغلت. بتوصلك إشعارات لما التطبيق يكون مسكّر."; }
      else nmsg.textContent = r === "denied" ? "انرفض الإذن. فعّله من إعدادات المتصفح." : "ما زبطت، جرب بعدين.";
    }
    nb.disabled = false;
  };
  parts.push(el("div", { className: "sheet" }, nb), nmsg);
}
async function showInvites() {
  const { data, error } = await sb.rpc("list_invites");
  const ul = el("ul", { className: "list" });
  (data || []).forEach((i) => {
    const state = i.revoked ? "ملغي" : i.uses >= i.max_uses ? "مستخدم" : `${i.uses}/${i.max_uses}`;
    const link = IN_APP ? i.code : location.origin + location.pathname + "#invite=" + i.code;
    const row = el("li", {}, el("span", {}, el("b", { textContent: i.code }), el("small", { textContent: state + (i.note ? " · " + i.note : "") })));
    const acts = el("span", {});
    if (!i.revoked && i.uses < i.max_uses) {
      acts.append(el("button", { textContent: IN_APP ? "نسخ الكود" : "رابط", onclick: async (e) => { try { await navigator.clipboard.writeText(link); e.target.textContent = "اننسخ"; } catch { prompt("انسخ الرابط", link); } } }), " ",
        el("button", { className: "danger", textContent: "إلغاء", onclick: async () => { await sb.rpc("revoke_invite", { icode: i.code }); showInvites(); } }));
    }
    row.append(acts); ul.append(row);
  });
  if (!data || !data.length) ul.append(el("li", { textContent: "ما في أكواد" }));
  const n = el("input", { type: "number", min: 1, max: 100, value: 1, placeholder: "عدد الاستخدامات" });
  const note = el("input", { placeholder: "ملاحظة (مثلاً: لمين الكود)", maxLength: 60 });
  const add = el("button", { className: "primary", textContent: "ولّد كود جديد" });
  add.onclick = async () => { add.disabled = true; await sb.rpc("create_invite", { uses_allowed: Number(n.value) || 1, memo: note.value }); showInvites(); };
  openModal(el("h2", { className: "engrave", textContent: "أكواد الدعوة" }), error ? el("p", { className: "err", textContent: "ما قدرت أحمّل الأكواد" }) : "", ul,
    el("small", { className: "sub", textContent: "عدد الاستخدامات" }), n, note, add, el("div", { className: "sheet" }, el("button", { textContent: "رجوع", onclick: () => $("settings").onclick() })));
}
// ---------- profile picture ----------
function pickAvatar() {
  const inp = el("input", { type: "file", accept: "image/jpeg,image/png,image/webp" });
  inp.style.display = "none";
  inp.onchange = () => { const f = inp.files && inp.files[0]; inp.remove(); if (f) cropAvatar(f); };
  document.body.append(inp);
  inp.click();
}
function cropAvatar(file) {
  if (file.size > 8 * 1024 * 1024) { alert("الصورة كبيرة كتير، جرّب صورة أصغر"); return; }
  const url = URL.createObjectURL(file);
  const img = new Image();
  img.onload = () => {
    const SIZE = 260;
    const stage = el("div", { className: "crop-stage" });
    const im = el("img", { className: "crop-img", alt: "" });
    im.draggable = false; im.src = url;
    stage.append(im);
    const base = Math.max(SIZE / img.width, SIZE / img.height);
    let scale = base, x = (SIZE - img.width * scale) / 2, y = (SIZE - img.height * scale) / 2;
    const clamp = () => { const w = img.width * scale, h = img.height * scale; x = Math.min(0, Math.max(SIZE - w, x)); y = Math.min(0, Math.max(SIZE - h, y)); };
    const apply = () => { im.style.width = img.width * scale + "px"; im.style.transform = `translate(${x}px,${y}px)`; };
    apply();
    let drag = null;
    stage.addEventListener("pointerdown", (e) => { drag = { x: e.clientX - x, y: e.clientY - y }; try { stage.setPointerCapture(e.pointerId); } catch {} });
    stage.addEventListener("pointermove", (e) => { if (!drag) return; x = e.clientX - drag.x; y = e.clientY - drag.y; clamp(); apply(); });
    stage.addEventListener("pointerup", () => { drag = null; });
    stage.addEventListener("pointercancel", () => { drag = null; });
    const zoom = el("input", { type: "range" });
    zoom.min = String(base); zoom.max = String(base * 4); zoom.step = String(base / 50); zoom.value = String(base);
    zoom.style.width = "100%";
    zoom.oninput = () => {
      const s0 = scale, s1 = Number(zoom.value), cx = SIZE / 2;
      x = cx - (cx - x) * (s1 / s0); y = cx - (cx - y) * (s1 / s0);
      scale = s1; clamp(); apply();
    };
    const msg = el("p", { className: "err" });
    const save = el("button", { className: "primary", textContent: "حفظ الصورة" });
    save.onclick = async () => {
      save.disabled = true; msg.textContent = "";
      try {
        const k = 256 / SIZE;
        const cv = document.createElement("canvas"); cv.width = cv.height = 256;
        cv.getContext("2d").drawImage(img, x * k, y * k, img.width * scale * k, img.height * scale * k);
        const blob = await new Promise((r) => cv.toBlob(r, "image/jpeg", 0.85));
        if (!blob) throw new Error("no blob");
        const path = me.id + "/avatar-" + Date.now() + ".jpg";
        const up = await sb.storage.from("avatars").upload(path, blob, { contentType: "image/jpeg" });
        if (up.error) throw up.error;
        const old = me.avatar_path;
        const u2 = await sb.from("profiles").update({ avatar_path: path }).eq("id", me.id);
        if (u2.error) throw u2.error;
        me.avatar_path = path; if (profiles[me.id]) profiles[me.id].avatar_path = path;
        if (old) { try { await sb.storage.from("avatars").remove([old]); } catch {} }
        URL.revokeObjectURL(url);
        setMeAvatar(); renderConvs(); renderFriendList(); if (current) updateHeader(false);
        closeModal();
      } catch (ex) { msg.textContent = "ما قدرت أرفع الصورة، جرّب مرة تانية"; save.disabled = false; }
    };
    openModal(el("h2", { className: "engrave", textContent: "قصّ الصورة" }), stage,
      el("small", { className: "sub", textContent: "اسحب الصورة وكبّرها أو صغّرها حتى تضبط" }), zoom, msg,
      el("div", { className: "sheet" }, save, el("button", { textContent: "إلغاء", onclick: () => { URL.revokeObjectURL(url); closeModal(); } })));
  };
  img.onerror = () => { URL.revokeObjectURL(url); alert("هالملف مو صورة صالحة"); };
  img.src = url;
}

(function () {
  const m = /invite=([A-Za-z0-9-]+)/.exec(location.hash || "");
  if (m) { setMode("signup"); $("f-invite").value = m[1].toUpperCase(); }
})();

// ---------- nav ----------
function nav(tab) {
  $("nav-chats").classList.toggle("active", tab === "chats");
  $("nav-friends").classList.toggle("active", tab === "friends");
  $("pane-chats").classList.toggle("hidden", tab !== "chats");
  $("pane-friends").classList.toggle("hidden", tab !== "friends");
}
$("nav-chats").onclick = () => nav("chats");
$("nav-friends").onclick = () => { nav("friends"); loadFriends(); };

// ---------- friends ----------
async function loadFriends() {
  if (!me) return;
  const { data } = await sb.from("friendships").select("*");
  rels = data || [];
  const ids = new Set();
  rels.forEach((r) => { ids.add(r.requester); ids.add(r.addressee); });
  ids.delete(me.id);
  await cacheProfiles([...ids]);
  const other = (r) => profiles[r.requester === me.id ? r.addressee : r.requester];
  friends = rels.filter((r) => r.status === "accepted").map(other).filter(Boolean);
  const incoming = rels.filter((r) => r.status === "pending" && r.addressee === me.id);
  const outgoing = rels.filter((r) => r.status === "pending" && r.requester === me.id);

  const rl = $("req-list"); rl.replaceChildren();
  incoming.forEach((r) => {
    const p = profiles[r.requester]; if (!p) return;
    rl.append(el("li", {}, avatarNode(p), el("span", { className: "grow" }, p.display_name, el("small", { textContent: "@" + p.username })),
      el("span", {}, el("button", { className: "primary", textContent: "قبول", onclick: async () => { await sb.from("friendships").update({ status: "accepted" }).eq("id", r.id); loadFriends(); } }),
        " ", el("button", { className: "ghost", textContent: "رفض", onclick: async () => { await sb.from("friendships").delete().eq("id", r.id); loadFriends(); } }))));
  });
  outgoing.forEach((r) => {
    const p = profiles[r.addressee]; if (!p) return;
    rl.append(el("li", {}, avatarNode(p), el("span", { className: "grow" }, p.display_name, el("small", { textContent: "@" + p.username })), el("small", { textContent: "بانتظار القبول" })));
  });
  const badge = $("badge");
  badge.textContent = incoming.length; badge.classList.toggle("hidden", !incoming.length);

  renderFriendList();
}
function renderFriendList() {
  const fl = $("friend-list"); fl.replaceChildren();
  friends.forEach((p) => {
    const li = el("li", { className: "click" },
      avatarNode(p),
      el("span", { className: "grow" }, el("span", { className: "dot" + (isOnline(p) ? " on" : "") }), p.display_name, el("small", { textContent: "@" + p.username })),
      el("button", { className: "primary", textContent: "راسل", onclick: (e) => { e.stopPropagation(); openDirect(p.id); } }));
    li.onclick = () => showProfile(p.id);
    fl.append(li);
  });
  $("friends-empty").classList.toggle("hidden", friends.length > 0);
}

async function sendRequest(uid) {
  const { error } = await sb.from("friendships").insert({ requester: me.id, addressee: uid });
  if (error) {
    const { data: rev } = await sb.from("friendships").select("*").eq("requester", uid).eq("addressee", me.id).maybeSingle();
    if (rev) await sb.from("friendships").update({ status: "accepted" }).eq("id", rev.id);
    else return "الطلب موجود من قبل";
    await loadFriends();
    return "صرتوا أصحاب";
  }
  await loadFriends();
  return "انرسل الطلب";
}

$("add-form").onsubmit = async (e) => {
  e.preventDefault();
  const u = $("add-user").value.trim().toLowerCase().replace(/^@/, "");
  const msg = $("add-msg"); msg.textContent = "";
  if (!u) return;
  const { data: p } = await sb.from("profiles").select("*").eq("username", u).maybeSingle();
  if (!p) { msg.textContent = "ما لقيت مستخدم بهالاسم"; return; }
  if (p.id === me.id) { msg.textContent = "هذا انت"; return; }
  profiles[p.id] = p;
  msg.textContent = await sendRequest(p.id);
  $("add-user").value = "";
};

// profile card (used from group info, friends list and the chat header)
async function showProfile(uid) {
  await cacheProfiles([uid]);
  const p = profiles[uid]; if (!p) return;
  const { data: fresh } = await sb.from("profiles").select("*").eq("id", uid).single();
  if (fresh) profiles[uid] = Object.assign(p, fresh);
  await loadFriends();
  const rel = rels.find((r) => (r.requester === uid && r.addressee === me.id) || (r.requester === me.id && r.addressee === uid));
  const msg = el("p", { className: "err" });
  const actions = el("div", { className: "sheet" });
  if (uid !== me.id) {
    if (!rel) {
      actions.append(el("button", { className: "primary", textContent: "أرسل طلب صداقة", onclick: async () => { msg.textContent = await sendRequest(uid); actions.replaceChildren(); } }));
    } else if (rel.status === "accepted") {
      actions.append(el("button", { className: "primary", textContent: "راسل", onclick: () => { closeModal(); openDirect(uid); } }));
    } else if (rel.addressee === me.id) {
      actions.append(el("button", { className: "primary", textContent: "قبول طلب الصداقة", onclick: async () => { await sb.from("friendships").update({ status: "accepted" }).eq("id", rel.id); await loadFriends(); msg.textContent = "صرتوا أصحاب"; actions.replaceChildren(); } }));
    } else {
      actions.append(el("p", { className: "sub", textContent: "طلب الصداقة بانتظار القبول" }));
    }
  }
  actions.append(el("button", { textContent: "إغلاق", onclick: closeModal }));
  openModal(
    el("div", { className: "center" }, avatarNode(p, "big")),
    el("h2", { className: "engrave", textContent: p.display_name }),
    el("p", { className: "sub", textContent: "@" + p.username }),
    el("p", {}, el("span", { className: "dot" + (isOnline(profiles[uid]) ? " on" : "") }), statusText(profiles[uid])),
    msg, actions);
}

// ---------- conversations ----------
async function loadSummary() {
  const { data } = await sb.rpc("unread_summary");
  summary = {};
  (data || []).forEach((r) => (summary[r.conversation_id] = { unread: Number(r.unread) || 0, last_at: r.last_at, last_id: r.last_id }));
}
function sortConvs() {
  const t = (c) => new Date((summary[c.id] && summary[c.id].last_at) || c.created_at).getTime();
  const pin = (c) => (prefs[c.id]?.pinned ? 1 : 0);
  convs.sort((x, y) => pin(y) - pin(x) || t(y) - t(x));
}
async function loadPrefs() {
  const { data } = await sb.from("conv_prefs").select("*");
  prefs = {};
  (data || []).forEach((r) => (prefs[r.conversation_id] = { pinned: r.pinned, muted: r.muted }));
}
async function loadConvs() {
  if (!me) return;
  const [{ data: cs }, { data: ms }] = await Promise.all([sb.from("conversations").select("*"), sb.from("members").select("*")]);
  await Promise.all([loadSummary(), loadPrefs()]);
  const byConv = {};
  (ms || []).forEach((m) => (byConv[m.conversation_id] ||= []).push(m.user_id));
  await cacheProfiles(Object.values(byConv).flat().filter((id) => !profiles[id]));
  convs = (cs || []).map((c) => {
    const others = (byConv[c.id] || []).filter((id) => id !== me.id).map((id) => profiles[id]).filter(Boolean);
    return { ...c, members: byConv[c.id] || [], other: others[0], title: c.kind === "group" ? c.name : (others[0]?.display_name || "محادثة") };
  });
  sortConvs();
  renderConvs();
  if (current) updateHeader();
}
// cheap refresh used every few seconds: new messages move chats to the top and bump unread counts
async function refreshSummary() {
  if (!me) return;
  await Promise.all([loadSummary(), loadPrefs()]);
  sortConvs();
  renderConvs();
}
// presence: re-read everyone I can see, so "online" and "last seen" never go stale
async function refreshProfiles() {
  if (!me) return;
  const ids = new Set(friends.map((p) => p.id));
  convs.forEach((c) => c.members.forEach((id) => ids.add(id)));
  ids.delete(me.id);
  if (!ids.size) return;
  const { data } = await sb.from("profiles").select("*").in("id", [...ids]);
  (data || []).forEach((p) => (profiles[p.id] = p));
  friends = friends.map((f) => profiles[f.id] || f);
  convs.forEach((c) => { const o = c.members.filter((id) => id !== me.id).map((id) => profiles[id]).filter(Boolean); c.other = o[0]; });
  renderConvs(); renderFriendList();
  if (current) updateHeader(false);
}
const unreadOf = (c) => (c.id === current ? 0 : (summary[c.id]?.unread || 0));
function updateTitleBadge() {
  const n = convs.reduce((a, c) => a + (prefs[c.id]?.muted ? 0 : unreadOf(c)), 0);
  document.title = (n ? `(${n}) ` : "") + "Chat.ra";
}
function renderConvs() {
  const ul = $("chat-list"); ul.replaceChildren();
  convs.forEach((c) => {
    const u = unreadOf(c);
    const dot = c.kind !== "group" ? el("span", { className: "dot" + (isOnline(c.other) ? " on" : "") }) : "";
    const av = c.kind === "group" ? el("span", { className: "avatar grp", textContent: "👥" }) : avatarNode(c.other);
    const li = el("li", { className: "click" + (c.id === current ? " sel" : "") + (u ? " has-unread" : "") },
      av,
      el("span", { className: "grow" }, (prefs[c.id]?.pinned ? "📌 " : ""), dot, c.title, (prefs[c.id]?.muted ? " 🔕" : "")));
    if (u) li.append(el("span", { className: "unread" + (prefs[c.id]?.muted ? " muted" : ""), textContent: u > 99 ? "99+" : String(u) }));
    li.onclick = () => openConv(c.id);
    ul.append(li);
  });
  $("chats-empty").classList.toggle("hidden", convs.length > 0);
  updateTitleBadge();
}
async function openDirect(uid) {
  const { data, error } = await sb.rpc("start_direct", { other: uid });
  if (error) { alert("ما قدرت أفتح المحادثة"); return; }
  await loadConvs();
  nav("chats");
  openConv(data);
}

function curConv() { return convs.find((x) => x.id === current); }
async function updateHeader(fetchFresh = true) {
  const c = curConv(); if (!c) return;
  $("chat-title").textContent = c.title;
  const ids = c.members.filter((id) => id !== me.id);
  if (fetchFresh) {
    const { data } = await sb.from("profiles").select("*").in("id", ids);
    (data || []).forEach((p) => (profiles[p.id] = p));
  }
  if (c.kind === "group") {
    const on = ids.filter((id) => isOnline(profiles[id])).length;
    $("chat-status").textContent = `${c.members.length} أعضاء` + (on ? ` · ${on} متصل` : "");
    $("chat-avatar").replaceChildren(el("span", { className: "avatar grp", textContent: "👥" }));
  } else {
    $("chat-status").textContent = statusText(profiles[ids[0]]);
    $("chat-avatar").replaceChildren(avatarNode(profiles[ids[0]]));
  }
}
$("conv-menu").onclick = () => {
  const c = curConv(); if (!c) return;
  const pr = prefs[c.id] || {};
  const pin = el("button", { textContent: pr.pinned ? "📌 إلغاء التثبيت" : "📌 تثبيت المحادثة" });
  pin.onclick = async () => { closeModal(); await sb.rpc("set_pref", { cid: c.id, p_pinned: !pr.pinned }); await loadPrefs(); sortConvs(); renderConvs(); };
  const mute = el("button", { textContent: pr.muted ? "🔔 إلغاء الكتم" : "🔕 كتم الإشعارات" });
  mute.onclick = async () => { closeModal(); await sb.rpc("set_pref", { cid: c.id, p_muted: !pr.muted }); await loadPrefs(); renderConvs(); };
  openModal(el("h2", { className: "engrave", textContent: c.title }), el("div", { className: "sheet" }, pin, mute, el("button", { textContent: "إغلاق", onclick: closeModal })));
};
$("search-btn").onclick = () => {
  searchOn = !searchOn;
  $("search-bar").classList.toggle("hidden", !searchOn);
  if (searchOn) $("search-input").focus(); else { $("search-input").value = ""; $("search-results").replaceChildren(); }
};
$("search-close").onclick = () => { searchOn = true; $("search-btn").onclick(); };
let searchTimer = null;
$("search-input").addEventListener("input", () => { clearTimeout(searchTimer); searchTimer = setTimeout(runSearch, 300); });
async function runSearch() {
  const q = $("search-input").value.trim(), ul = $("search-results");
  ul.replaceChildren();
  if (!current || q.length < 2) return;
  const esc = q.replace(/[\\%_]/g, (ch) => "\\" + ch);
  const cid = current;
  const { data } = await sb.from("messages").select("id,sender_id,body,created_at").eq("conversation_id", cid).eq("kind", "text").is("deleted_at", null).ilike("body", `%${esc}%`).order("id", { ascending: false }).limit(30);
  if (cid !== current) return;
  await cacheProfiles((data || []).map((m) => m.sender_id).filter((id) => !profiles[id]));
  if (!data || !data.length) { ul.append(el("li", { textContent: "ما لقيت شي" })); return; }
  data.forEach((m) => {
    const li = el("li", { className: "click" }, el("span", {}, el("b", { textContent: (m.sender_id === me.id ? "أنت" : profiles[m.sender_id]?.display_name || "؟") }), el("small", { textContent: m.body.slice(0, 80) })), el("small", { textContent: new Date(m.created_at).toLocaleDateString("ar", { day: "numeric", month: "short" }) }));
    li.onclick = async () => {
      let t = $("m-" + m.id);
      for (let i = 0; i < 20 && !t; i++) { await fetchMsgs(); t = $("m-" + m.id); if (!t) break; }
      if (t) { t.scrollIntoView({ block: "center", behavior: "smooth" }); t.classList.add("flash"); setTimeout(() => t.classList.remove("flash"), 1500); }
    };
    ul.append(li);
  });
}
$("chat-info").onclick = () => {
  const c = curConv(); if (!c) return;
  if (c.kind === "group") showGroupInfo(c); else if (c.other) showProfile(c.other.id);
};

async function showGroupInfo(c) {
  await cacheProfiles(c.members);
  const { data } = await sb.from("profiles").select("*").in("id", c.members);
  (data || []).forEach((p) => (profiles[p.id] = p));
  const ul = el("ul", { className: "list" });
  c.members.map((id) => profiles[id]).filter(Boolean).forEach((p) => {
    const li = el("li", { className: "click" },
      avatarNode(p),
      el("span", { className: "grow" }, el("span", { className: "dot" + (isOnline(p) ? " on" : "") }), p.display_name + (p.id === me.id ? " (أنت)" : ""),
        el("small", { textContent: "@" + p.username + " · " + statusText(p) })));
    li.onclick = () => showProfile(p.id);
    ul.append(li);
  });
  const parts = [el("h2", { className: "engrave", textContent: c.name }), el("p", { className: "sub", textContent: `${c.members.length} أعضاء` }), ul];
  if (c.created_by === me.id) {
    const cand = friends.filter((p) => !c.members.includes(p.id));
    const msg = el("p", { className: "err" });
    parts.push(el("h3", { textContent: "إضافة أعضاء" }));
    const al = el("ul", { className: "list" });
    if (!cand.length) al.append(el("li", { textContent: "كل أصحابك موجودين بالمجموعة" }));
    cand.forEach((p) => {
      const b = el("button", { className: "primary", textContent: "إضافة" });
      b.onclick = async () => {
        b.disabled = true;
        const { error } = await sb.rpc("add_to_group", { cid: c.id, uid: p.id });
        if (error) { msg.textContent = "ما قدرت أضيفه"; b.disabled = false; return; }
        await loadConvs();
        const nc = convs.find((x) => x.id === c.id);
        if (nc) showGroupInfo(nc);
      };
      al.append(el("li", {}, el("span", {}, p.display_name, el("small", { textContent: "@" + p.username })), b));
    });
    parts.push(al, msg);
  }
  parts.push(el("div", { className: "sheet" }, el("button", { textContent: "إغلاق", onclick: closeModal })));
  openModal(...parts);
}

async function openConv(id) {
  current = id;
  $("placeholder").classList.add("hidden");
  $("chat").classList.remove("hidden");
  $("app").classList.add("in-chat");
  $("msgs").replaceChildren();
  $("typing").textContent = "";
  $("sticker-panel").classList.add("hidden");
  if (searchOn) $("search-btn").onclick();
  cancelVoice();
  setReply(null);
  reacts = {};
  msgCache.clear();
  lastId = 0;
  otherRead = 0;
  renderConvs();
  updateHeader();
  joinTyping(id);
  await fetchMsgs();
  $("msg-input").focus();
}
$("back").onclick = () => { cancelVoice(); $("app").classList.remove("in-chat"); current = null; leaveTyping(); renderConvs(); };

// ---------- messages ----------
const els = new Map();           // message id -> bubble element
async function fetchMsgs() {
  if (!current) return;
  const cid = current;
  const { data } = await sb.from("messages").select("*").eq("conversation_id", cid).gt("id", lastId).order("id").limit(200);
  if (cid !== current || !data) return;
  await cacheProfiles(data.map((m) => m.sender_id).filter((id) => !profiles[id]));
  data.forEach((m) => msgCache.set(m.id, m));
  const missing = data.map((m) => m.reply_to).filter((id) => id && !msgCache.has(id));
  if (missing.length) {
    const { data: refs } = await sb.from("messages").select("*").in("id", missing);
    (refs || []).forEach((m) => msgCache.set(m.id, m));
  }
  for (const m of data) { await addMsg(m); clearTyping(m.sender_id); }
  await syncDeleted(cid);
  await syncEdits(cid);
  await syncReactions(cid);
  await syncReads(cid);
  markRead(cid);
}
async function syncEdits(cid) {
  const { data } = await sb.from("messages").select("id,body,edited_at").eq("conversation_id", cid).not("edited_at", "is", null).is("deleted_at", null).order("id", { ascending: false }).limit(60);
  if (cid !== current || !data) return;
  for (const r of data) {
    const m = msgCache.get(r.id);
    if (m && m.edited_at !== r.edited_at) {
      Object.assign(m, { body: r.body, edited_at: r.edited_at });
      const old = els.get(m.id);
      if (old) { const nb = buildBubble(m); old.replaceWith(nb); els.set(m.id, nb); }
    }
  }
}
async function syncReactions(cid) {
  const { data } = await sb.from("reactions").select("message_id,user_id,emoji").eq("conversation_id", cid);
  if (cid !== current || !data) return;
  const next = {};
  data.forEach((r) => ((next[r.message_id] ||= {})[r.user_id] = r.emoji));
  const changed = new Set();
  for (const id of new Set([...Object.keys(next), ...Object.keys(reacts)])) {
    if (JSON.stringify(next[id] || {}) !== JSON.stringify(reacts[id] || {})) changed.add(Number(id));
  }
  reacts = next;
  changed.forEach((id) => { const m = msgCache.get(id), old = els.get(id); if (m && old) { const nb = buildBubble(m); old.replaceWith(nb); els.set(id, nb); } });
}
// messages deleted by their sender disappear for everyone
async function syncDeleted(cid) {
  const { data } = await sb.from("messages").select("id,deleted_at").eq("conversation_id", cid).not("deleted_at", "is", null).order("id", { ascending: false }).limit(60);
  if (cid !== current || !data) return;
  for (const r of data) {
    const m = msgCache.get(r.id);
    if (m && !m.deleted_at) {
      Object.assign(m, { deleted_at: r.deleted_at, body: "", sticker_path: null, media_path: null });
      const old = els.get(m.id);
      if (old) { const nb = buildBubble(m); old.replaceWith(nb); els.set(m.id, nb); }
    }
  }
}
async function syncReads(cid) {
  const c = curConv();
  if (!c || c.kind === "group") return;
  const { data } = await sb.from("reads").select("user_id,last_read_id").eq("conversation_id", cid);
  const o = (data || []).find((r) => r.user_id !== me.id);
  if (o) { otherRead = Number(o.last_read_id); updateTicks(); }
}
function updateTicks() {
  document.querySelectorAll("#msgs .tick").forEach((t) => {
    const seen = Number(t.dataset.id) <= otherRead;
    t.textContent = seen ? "✓✓" : "✓";
    t.classList.toggle("seen", seen);
  });
}
async function markRead(cid) {
  if (cid !== current || !lastId || document.visibilityState !== "visible") return;
  if ((lastMarked[cid] || 0) >= lastId) return;
  lastMarked[cid] = lastId;
  await sb.rpc("mark_read", { cid, mid: lastId });
  if (summary[cid]) summary[cid].unread = 0;
  renderConvs();
}

async function signedUrl(path, bucket = "stickers") {
  const key = bucket + "/" + path;
  const c = urlCache.get(key);
  if (c && c.exp > Date.now()) return c.url;
  const { data } = await sb.storage.from(bucket).createSignedUrl(path, 3600);
  if (!data) return "";
  urlCache.set(key, { url: data.signedUrl, exp: Date.now() + 3000 * 1000 });
  return data.signedUrl;
}

// round profile picture; falls back to the first letter of the name
function avatarNode(p, cls = "") {
  const node = el("span", { className: ("avatar " + cls).trim() });
  if (p && p.avatar_path) {
    const img = el("img", { alt: "" });
    signedUrl(p.avatar_path, "avatars").then((u) => { if (u) img.src = u; });
    node.append(img);
  } else {
    node.classList.add("empty");
    node.textContent = ((p && p.display_name) || "؟").trim().slice(0, 1);
  }
  return node;
}
function setMeAvatar() { const n = $("me-avatar"); if (n && me) n.replaceChildren(avatarNode(me, "sm")); }

const snippet = (m) => (!m || m.deleted_at) ? "رسالة محذوفة" : m.kind === "sticker" ? "🏷️ ملصق" : m.kind === "image" ? "🖼️ صورة" + (m.body ? " " + m.body : "") : m.kind === "voice" ? "🎤 رسالة صوتية" : m.body;

function buildBubble(m) {
  const mine = m.sender_id === me.id;
  const c = curConv();
  const kind = m.deleted_at ? "deleted" : m.kind;
  const cls = "m" + (mine ? " mine" : "") + (kind === "sticker" ? " stk" : kind === "image" ? " img" : kind === "deleted" ? " deleted" : "");
  const bubble = el("div", { className: cls, id: "m-" + m.id });
  if (!mine && c && c.kind === "group") bubble.append(el("span", { className: "who" }, avatarNode(profiles[m.sender_id], "xs"), profiles[m.sender_id]?.display_name || "؟"));
  if (m.reply_to && kind !== "deleted") {
    const ref = msgCache.get(m.reply_to);
    const q = el("div", { className: "quote" }, el("b", { textContent: ref ? (ref.sender_id === me.id ? "أنت" : profiles[ref.sender_id]?.display_name || "؟") : "" }), el("span", { textContent: snippet(ref) }));
    q.onclick = (e) => {
      e.stopPropagation();
      const t = $("m-" + m.reply_to);
      if (t) { t.scrollIntoView({ block: "center", behavior: "smooth" }); t.classList.add("flash"); setTimeout(() => t.classList.remove("flash"), 1200); }
    };
    bubble.append(q);
  }
  if (kind === "deleted") bubble.append(document.createTextNode("🚫 تم حذف هذه الرسالة"));
  else if (kind === "sticker") {
    const img = el("img", { alt: "ملصق" });
    signedUrl(m.sticker_path).then((u) => { img.src = u; });
    bubble.append(img);
  } else if (kind === "image") {
    const img = el("img", { alt: "صورة", className: "pic" });
    signedUrl(m.media_path, "media").then((u) => { img.src = u; });
    img.onclick = (e) => { e.stopPropagation(); $("lightbox").querySelector("img").src = img.src; $("lightbox").classList.remove("hidden"); };
    bubble.append(img);
    if (m.body) bubble.append(el("div", { textContent: m.body }));
  } else if (kind === "voice") {
    const a = el("audio", { controls: true, preload: "none" });
    signedUrl(m.media_path, "media").then((u) => { a.src = u; });
    a.onclick = (e) => e.stopPropagation();
    bubble.append(a);
  } else bubble.append(document.createTextNode(m.body));
  const t = el("span", { className: "t", textContent: (m.edited_at ? "معدّلة · " : "") + fmt(m.created_at) });
  if (mine && c && c.kind !== "group" && kind !== "deleted") { const k = el("span", { className: "tick", textContent: "✓" }); k.dataset.id = String(m.id); t.append(k); }
  bubble.append(t);
  const rs = reacts[m.id];
  if (rs && kind !== "deleted") {
    const counts = {};
    Object.values(rs).forEach((e) => (counts[e] = (counts[e] || 0) + 1));
    const row = el("div", { className: "reacts" });
    Object.entries(counts).forEach(([e, n]) => row.append(el("span", { className: "chip" + (rs[me.id] === e ? " mine" : ""), textContent: e + (n > 1 ? " " + n : "") })));
    bubble.append(row);
  }
  if (kind !== "deleted") bubble.onclick = () => messageMenu(msgCache.get(m.id) || m);
  return bubble;
}

async function addMsg(m) {
  if (m.id <= lastId) return;
  lastId = m.id;
  const box = $("msgs");
  const bubble = buildBubble(m);
  els.set(m.id, bubble);
  const near = box.scrollHeight - box.scrollTop - box.clientHeight < 160;
  box.append(bubble);
  if (near || m.sender_id === me.id) box.scrollTop = box.scrollHeight;
  updateTicks();
}

function messageMenu(m) {
  if (!m || m.deleted_at) return;
  const mine = m.sender_id === me.id;
  const mineReact = reacts[m.id]?.[me.id];
  const emojiRow = el("div", { className: "emoji-row" });
  ["👍", "❤️", "😂", "😮", "😢", "🙏"].forEach((e) => emojiRow.append(el("button", { className: "emo" + (mineReact === e ? " sel" : ""), textContent: e, onclick: async () => {
    closeModal();
    await sb.rpc("react", { mid: m.id, e: mineReact === e ? null : e });
    await syncReactions(current);
  } })));
  const btns = [el("button", { className: "primary", textContent: "رد", onclick: () => { closeModal(); setReply(m); } })];
  if (m.kind === "text") btns.push(el("button", { textContent: "نسخ", onclick: async () => { try { await navigator.clipboard.writeText(m.body); } catch {} closeModal(); } }));
  if (mine && m.kind === "text") btns.push(el("button", { textContent: "تعديل", onclick: () => editMessage(m) }));
  if (mine) {
    const del = el("button", { className: "danger", textContent: "حذف للجميع" });
    let armed = false;
    del.onclick = async () => {
      if (!armed) { armed = true; del.textContent = "تأكيد الحذف؟ ما فيه رجعة"; return; }
      del.disabled = true;
      const { data, error } = await sb.rpc("delete_message", { mid: m.id });
      if (error) { alert("ما انحذفت الرسالة"); closeModal(); return; }
      if (data) await sb.storage.from("media").remove([data]);
      closeModal();
      await syncDeleted(current);
    };
    btns.push(del);
  }
  btns.push(el("button", { textContent: "إلغاء", onclick: closeModal }));
  openModal(emojiRow, el("div", { className: "quote" }, el("span", { textContent: snippet(m) })), el("div", { className: "sheet" }, ...btns));
}
function editMessage(m) {
  const inp = el("input", { value: m.body, maxLength: 4000 });
  const err = el("p", { className: "err" });
  const save = el("button", { className: "primary", textContent: "حفظ" });
  save.onclick = async () => {
    const nb = inp.value.trim();
    if (!nb) { err.textContent = "الرسالة فاضية"; return; }
    if (nb === m.body) { closeModal(); return; }
    save.disabled = true;
    const { error } = await sb.rpc("edit_message", { mid: m.id, nb });
    if (error) { err.textContent = "ما انعدلت"; save.disabled = false; return; }
    closeModal();
    await syncEdits(current);
  };
  openModal(el("h2", { className: "engrave", textContent: "تعديل الرسالة" }), inp, err, el("div", { className: "row" }, el("button", { className: "ghost", textContent: "إلغاء", onclick: closeModal }), save));
  inp.focus();
}
function setReply(m) {
  replyTo = m;
  $("reply-bar").classList.toggle("hidden", !m);
  if (m) {
    $("reply-who").textContent = "ردًا على " + (m.sender_id === me.id ? "نفسك" : profiles[m.sender_id]?.display_name || "");
    $("reply-text").textContent = snippet(m);
    $("msg-input").focus();
  }
}
$("reply-cancel").onclick = () => setReply(null);
$("lightbox").onclick = () => { $("lightbox").classList.add("hidden"); $("lightbox").querySelector("img").src = ""; };

async function insertMessage(fields) {
  const row = { conversation_id: current, sender_id: me.id, reply_to: replyTo ? replyTo.id : null, ...fields };
  const { error } = await sb.from("messages").insert(row);
  if (error) { alert("ما انرسلت الرسالة"); return false; }
  setReply(null);
  await fetchMsgs();
  refreshSummary();
  return true;
}
$("send-form").onsubmit = async (e) => {
  e.preventDefault();
  const body = $("msg-input").value.trim();
  if (!body || !current) return;
  $("msg-input").value = "";
  if (!(await insertMessage({ body, kind: "text" }))) $("msg-input").value = body;
};

// ---------- images ----------
function mediaPath(ext) { return `${current}/${me.id}/${Date.now()}-${Math.random().toString(36).slice(2, 8)}.${ext}`; }
$("img-file").onchange = async (e) => {
  const file = e.target.files[0];
  e.target.value = "";
  if (!file || !current) return;
  let blob;
  try { blob = await compressImage(file); }
  catch (ex) { alert(ex.message === "input_too_big" ? "الصورة كبيرة كثير" : ex.message === "too_big" ? "ما قدرت أصغّر الصورة" : "هذا مش ملف صورة"); return; }
  const url = URL.createObjectURL(blob);
  const cap = el("input", { placeholder: "تعليق (اختياري)", maxLength: 500 });
  const err = el("p", { className: "err" });
  const send = el("button", { className: "primary", textContent: "إرسال" });
  const cancel = el("button", { textContent: "إلغاء", onclick: () => { URL.revokeObjectURL(url); closeModal(); } });
  send.onclick = async () => {
    send.disabled = true; err.textContent = "";
    const path = mediaPath("jpg");
    const up = await sb.storage.from("media").upload(path, blob, { contentType: "image/jpeg" });
    if (up.error) { err.textContent = "ما انرفعت الصورة"; send.disabled = false; return; }
    const ok = await insertMessage({ kind: "image", media_path: path, body: cap.value.trim() });
    if (!ok) { await sb.storage.from("media").remove([path]); send.disabled = false; return; }
    URL.revokeObjectURL(url); closeModal();
  };
  openModal(el("img", { src: url, className: "prev-img" }), cap, err, el("div", { className: "sheet" }, send, cancel));
};

// ---------- voice messages ----------
let recorder = null, voice = null;
function voiceUI(state) {   // idle | rec | prev
  $("rec-bar").classList.toggle("hidden", state !== "rec");
  $("voice-prev").classList.toggle("hidden", state !== "prev");
  $("send-form").classList.toggle("hidden", state !== "idle");
}
function cancelVoice() {
  if (recorder) { recorder.cancel(); recorder = null; }
  if (voice) { URL.revokeObjectURL(voice.url); voice = null; }
  voiceUI("idle");
}
function voiceFallback(reason) {
  $("voice-file-btn").classList.remove("hidden");
  alert(reason + "\n\nإذا ما زبط، استخدم زر 🎙️ اللي ظهر جنب المايك: بيسجّل من تطبيق الصوت تبع الجوال.");
}
$("mic-btn").onclick = async () => {
  if (!current || recorder) return;
  recorder = new Recorder();
  try {
    await recorder.start((s) => { $("rec-time").textContent = Math.floor(s / 60) + ":" + String(s % 60).padStart(2, "0"); });
  } catch (ex) {
    recorder = null;
    voiceFallback(voiceErrorText(ex.code || ex.message));
    return;
  }
  recorder.onMax = () => $("rec-stop").onclick();
  $("rec-time").textContent = "0:00";
  voiceUI("rec");
};
$("rec-cancel").onclick = cancelVoice;
// fallback: record with the phone's own recorder app, then send the file
$("voice-file").onchange = (e) => {
  const f = e.target.files && e.target.files[0];
  e.target.value = "";
  if (!f || !current) return;
  if (f.size > 5 * 1024 * 1024) { alert("الملف أكبر من 5 ميجا. سجّل مقطع أقصر."); return; }
  if (recorder) { recorder.cancel(); recorder = null; }
  if (voice) URL.revokeObjectURL(voice.url);
  voice = { blob: f, secs: 0, mime: f.type || "audio/webm", url: URL.createObjectURL(f) };
  $("vp-audio").src = voice.url;
  $("vp-audio").onloadedmetadata = () => {
    const d = $("vp-audio").duration;
    if (voice && isFinite(d) && d > 0) voice.secs = Math.max(1, Math.round(d));
  };
  voiceUI("prev");
};
$("rec-stop").onclick = async () => {
  if (!recorder) return;
  const r = recorder; recorder = null;
  const out = await r.stop();
  if (!out || !out.blob.size) { voiceUI("idle"); return; }
  voice = { ...out, url: URL.createObjectURL(out.blob) };
  $("vp-audio").src = voice.url;
  voiceUI("prev");
};
$("vp-cancel").onclick = cancelVoice;
$("vp-send").onclick = async () => {
  if (!voice || !current) return;
  const v = voice;
  $("vp-send").disabled = true;
  const type = baseMime(v.mime);
  const path = mediaPath(extOf(type));
  const up = await sb.storage.from("media").upload(path, v.blob, { contentType: type });
  if (up.error) { alert("ما انرفع التسجيل"); $("vp-send").disabled = false; return; }
  const ok = await insertMessage({ kind: "voice", media_path: path, body: String(v.secs) });
  $("vp-send").disabled = false;
  if (!ok) { await sb.storage.from("media").remove([path]); return; }
  cancelVoice();
};

// ---------- typing indicator (realtime broadcast, nothing stored) ----------
function joinTyping(cid) {
  leaveTyping();
  typingReady = false;
  typingCh = sb.channel("typing:" + cid, { config: { broadcast: { self: false } } })
    .on("broadcast", { event: "typing" }, ({ payload }) => {
      if (!payload || payload.uid === me.id) return;
      typingNames[payload.uid] = payload.name;
      renderTyping();
      clearTimeout(typingTimers[payload.uid]);
      typingTimers[payload.uid] = setTimeout(() => clearTyping(payload.uid), 3500);
    })
    .subscribe((s) => { typingReady = s === "SUBSCRIBED"; });
}
const typingNames = {};
function leaveTyping() {
  if (typingCh) { sb.removeChannel(typingCh); typingCh = null; }
  Object.keys(typingNames).forEach((k) => delete typingNames[k]);
  renderTyping();
}
function clearTyping(uid) { delete typingNames[uid]; renderTyping(); }
function renderTyping() {
  const names = Object.values(typingNames);
  $("typing").textContent = names.length ? (names.length === 1 ? `${names[0]} يكتب...` : `${names.join("، ")} يكتبون...`) : "";
}
$("msg-input").addEventListener("input", () => {
  if (!typingCh || !typingReady || !$("msg-input").value) return;
  const now = Date.now();
  if (now - lastTypingSent < 2000) return;
  lastTypingSent = now;
  typingCh.send({ type: "broadcast", event: "typing", payload: { uid: me.id, name: me.display_name } });
});

// ---------- stickers ----------
$("sticker-btn").onclick = async () => {
  const p = $("sticker-panel");
  p.classList.toggle("hidden");
  if (!p.classList.contains("hidden")) loadStickers();
};
async function loadStickers() {
  const { data } = await sb.from("stickers").select("*").order("created_at", { ascending: false });
  const grid = $("sticker-grid"); grid.replaceChildren();
  if (!data || !data.length) grid.append(el("small", { className: "sub", textContent: "ما عندك ملصقات. أنشئ من صورة أو فيديو." }));
  for (const s of data || []) {
    const img = el("img", { alt: "" });
    signedUrl(s.path).then((u) => { img.src = u; });
    const x = el("button", { className: "x", textContent: "✕", title: "حذف" });
    x.onclick = async (e) => {
      e.stopPropagation();
      await sb.from("stickers").delete().eq("id", s.id);
      await sb.storage.from("stickers").remove([s.path]);
      loadStickers();
    };
    const box = el("div", { className: "sk" }, img, x);
    box.onclick = async () => { $("sticker-panel").classList.add("hidden"); await insertMessage({ kind: "sticker", sticker_path: s.path, body: "" }); };
    grid.append(box);
  }
}
$("sticker-file").onchange = async (e) => {
  const file = e.target.files[0];
  e.target.value = "";
  const msg = $("sticker-msg"); msg.textContent = "";
  if (!file) return;
  try {
    msg.textContent = "جاري التجهيز...";
    const { blob, ext, animated } = await makeSticker(file, (pct) => { msg.textContent = `جاري التجهيز ${pct}%`; });
    const path = `${me.id}/${crypto.randomUUID()}.${ext}`;
    const up = await sb.storage.from("stickers").upload(path, blob, { contentType: blob.type });
    if (up.error) throw up.error;
    const ins = await sb.from("stickers").insert({ path, animated });
    if (ins.error) throw ins.error;
    msg.textContent = "";
    loadStickers();
  } catch (ex) {
    const m = ex.message || "";
    msg.textContent = m === "too_big" || m === "input_too_big" ? "الملف كبير، جرب أصغر أو أقصر" : m === "type" ? "اختار صورة أو فيديو" : "ما انعمل الملصق";
  }
};

// ---------- groups ----------
$("new-group").onclick = () => {
  const name = el("input", { placeholder: "اسم المجموعة" });
  const err = el("p", { className: "err" });
  const ul = el("ul", { className: "list" });
  if (!friends.length) ul.append(el("li", { textContent: "ضيف أصحاب أول" }));
  friends.forEach((p) => {
    const cb = el("input", { type: "checkbox", value: p.id });
    cb.style.width = "auto"; cb.style.margin = "0";
    ul.append(el("li", {}, el("label", { className: "row" }, cb, p.display_name)));
  });
  const create = el("button", { className: "primary", textContent: "إنشاء" });
  create.onclick = async () => {
    const ids = [...ul.querySelectorAll("input:checked")].map((i) => i.value);
    if (!name.value.trim()) { err.textContent = "اكتب اسم للمجموعة"; return; }
    if (!ids.length) { err.textContent = "اختار صاحب واحد على الأقل"; return; }
    const { data, error } = await sb.rpc("create_group", { gname: name.value.trim(), member_ids: ids });
    if (error) { err.textContent = "صار خطأ"; return; }
    closeModal();
    await loadConvs();
    nav("chats");
    openConv(data);
  };
  openModal(el("h2", { className: "engrave", textContent: "مجموعة جديدة" }), name, ul, err,
    el("div", { className: "row" }, el("button", { className: "ghost", textContent: "إلغاء", onclick: closeModal }), create));
};

// ---------- live updates + presence ----------
async function beat() {
  if (!me || document.visibilityState !== "visible") return;
  lastBeat = Date.now();
  const { data } = await sb.rpc("touch");
  if (data) { skew = new Date(data).getTime() - Date.now(); me.last_seen = data; }
}
function startLive() {
  stopLive();
  channel = sb.channel("live-" + me.id)
    .on("postgres_changes", { event: "INSERT", schema: "public", table: "messages" }, (p) => { if (p.new.conversation_id === current) fetchMsgs(); refreshSummary(); })
    .on("postgres_changes", { event: "UPDATE", schema: "public", table: "messages" }, (p) => { if (p.new.conversation_id === current) { syncDeleted(current); syncEdits(current); } })
    .on("postgres_changes", { event: "*", schema: "public", table: "reactions" }, () => { if (current) syncReactions(current); })
    .on("postgres_changes", { event: "*", schema: "public", table: "friendships" }, () => loadFriends())
    .on("postgres_changes", { event: "INSERT", schema: "public", table: "members" }, () => loadConvs())
    .subscribe();
  beat();
  timers.push(setInterval(beat, 25000));
  timers.push(setInterval(fetchMsgs, 3000));
  timers.push(setInterval(refreshSummary, 5000));
  timers.push(setInterval(refreshProfiles, 12000));
  timers.push(setInterval(() => { loadConvs(); loadFriends(); }, 30000));
  if (!presenceBound) {
    presenceBound = true;
    const wake = () => { if (me && Date.now() - lastBeat > 8000) { beat(); refreshProfiles(); } };
    document.addEventListener("visibilitychange", () => { wake(); if (document.visibilityState === "visible") markRead(current); });
    ["focus", "pageshow", "online", "pointerdown", "keydown"].forEach((ev) => window.addEventListener(ev, wake, { passive: true }));
  }
}
function stopLive() {
  if (channel) { sb.removeChannel(channel); channel = null; }
  leaveTyping();
  timers.forEach(clearInterval); timers = [];
}

decorate();
setMode("login");
sb.auth.getSession().then(({ data }) => { if (!data.session) showAuth(); });
