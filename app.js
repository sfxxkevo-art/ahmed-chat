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
let otherDelivered = 0;          // last message id the other person's device received
const lastMarked = {};
const lastDlv = {};              // conversation id -> last delivery marker sent
let iBlocked = new Set(), blockedMe = new Set();
let stars = new Set();           // message ids I starred
let pollsCache = {}, votesCache = {}; // message id -> poll options / {userId: optionIdx}
let drafts = {};
try { drafts = JSON.parse(localStorage.getItem("chatra_drafts") || "{}") || {}; } catch { drafts = {}; }
function saveDrafts() { try { localStorage.setItem("chatra_drafts", JSON.stringify(drafts)); } catch {} }
let sdT = 0; function saveDraftsSoon() { clearTimeout(sdT); sdT = setTimeout(saveDrafts, 600); }
let presenceBound = false, lastBeat = 0;

let me = null, mode = "login";
let convs = [], profiles = {}, friends = [], rels = [];
let current = null, lastId = 0, replyTo = null, replySeg = null;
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


// ---------- v6: clean SVG icons, splash ----------
const ICONS = {
  play: '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M8 5.5v13a1 1 0 0 0 1.5.86l10.5-6.5a1 1 0 0 0 0-1.72L9.5 4.64A1 1 0 0 0 8 5.5z"/></svg>',
  pause: '<svg viewBox="0 0 24 24" fill="currentColor"><rect x="6.5" y="5" width="4" height="14" rx="1.4"/><rect x="13.5" y="5" width="4" height="14" rx="1.4"/></svg>',
  check: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg>',
  check2: '<svg viewBox="0 0 28 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"><path d="M2.5 12.5L7 17l9-9.5"/><path d="M11.5 15.5l1.5 1.5 9.5-9.5"/></svg>',
  x: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"><path d="M6 6l12 12M18 6L6 18"/></svg>',
  vol: '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M4 9.5h3.2L12 5.6v12.8L7.2 14.5H4z"/><path d="M15.2 8.6a4.6 4.6 0 0 1 0 6.8" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round"/><path d="M17.6 6.2a8 8 0 0 1 0 11.6" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round"/></svg>',
  muted: '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M4 9.5h3.2L12 5.6v12.8L7.2 14.5H4z"/><path d="M15.4 9.6l4.8 4.8M20.2 9.6l-4.8 4.8" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round"/></svg>',
};
ICONS.reply = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M9 7L4 12l5 5"/><path d="M4 12h9a7 7 0 0 1 7 7"/></svg>';
const REDUCED = window.matchMedia && matchMedia("(prefers-reduced-motion: reduce)").matches;
(function splash() {
  const sp = document.getElementById("splash");
  if (!sp) return;
  let seen = false; try { seen = !!sessionStorage.getItem("sp6"); sessionStorage.setItem("sp6", "1"); } catch {}
  if (seen || REDUCED) { sp.remove(); return; }
  setTimeout(() => sp.classList.add("out"), 2500);
  setTimeout(() => sp.remove(), 3050);
})();

function el(tag, props = {}, ...kids) {
  const e = document.createElement(tag);
  Object.assign(e, props);
  kids.forEach((k) => e.append(k));
  return e;
}
const fmt = (d) => new Date(d).toLocaleTimeString("ar", { hour: "2-digit", minute: "2-digit" });
const nowMs = () => Date.now() + skew;
const isOnline = (p) => p && p.show_online !== false && p.last_seen && nowMs() - new Date(p.last_seen).getTime() < ONLINE_MS;
function statusText(p) {
  if (!p || p.show_online === false || !p.last_seen) return "";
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
  if (!/^[a-z0-9_]{3,20}$/.test(username)) { err.textContent = "اسم المستخدم: من ٣ إلى ٢٠ حرفًا إنجليزيًا أو أرقامًا أو _"; return; }
  if (password.length < 6) { err.textContent = "كلمة السر قصيرة (٦ أحرف على الأقل)"; return; }
  $("auth-submit").disabled = true;
  try {
    if (mode === "signup") {
      const display_name = $("f-name").value.trim() || username;
      const invite = $("f-invite").value.trim().toUpperCase();
      if (!invite) { err.textContent = "التسجيل بدعوة فقط. اكتب كود الدعوة."; return; }
      const chk = await sb.rpc("signup_check", { uname: username, code: invite });
      if (chk.error) throw chk.error;
      if (chk.data === "bad_invite") { err.textContent = "كود الدعوة غير صحيح أو منتهٍ"; return; }
      if (chk.data === "taken") { err.textContent = "اسم المستخدم مستخدم مسبقًا"; return; }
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
    err.textContent = m.includes("already") || m.includes("database error") ? "اسم المستخدم مستخدم مسبقًا" :
      m.includes("invalid login") ? "اسم المستخدم أو كلمة السر غير صحيحة" : "حدث خطأ: " + ex.message;
  } finally {
    $("auth-submit").disabled = false;
  }
};
sb.auth.onAuthStateChange((_ev, session) => {
  setTimeout(() => (session ? boot(session.user) : showAuth()), 0);
});

function showAuth() {
  setTimeout(() => { try { paintTicketBubble(); } catch {} }, 60);
  me = null; current = null; summary = {}; prefs = {}; reacts = {}; els.clear();
  Object.keys(lastMarked).forEach((k) => delete lastMarked[k]);
  Object.keys(lastDlv).forEach((k) => delete lastDlv[k]);
  otherDelivered = 0; iBlocked = new Set(); blockedMe = new Set(); stars = new Set();
  stopLive();
  $("app").classList.add("hidden");
  $("auth").classList.remove("hidden");
  $("f-pass").value = "";
}

async function boot(user) {
  if (me && me.id === user.id) return;
  const { data, error } = await sb.from("profiles").select("*").eq("id", user.id).single();
  if (error || !data) { await sb.auth.signOut(); showAuth(); $("auth-err").textContent = "انتهت الجلسة. سجّل الدخول من جديد."; return; }
  me = data;
  profiles[me.id] = me;
  $("auth").classList.add("hidden");
  $("app").classList.remove("hidden", "in-chat");
  $("chat").classList.add("hidden");
  $("placeholder").classList.remove("hidden");
  await Promise.all([loadFriends(), loadConvs(), loadBlocks(), loadStars()]);
  try { sb.rpc("tickets_cleanup"); } catch {}
  loadStatuses();
  refreshTicket();
  startLive();
  resyncPush();
  registerPush();
  lnInit();
  if (lnPendingOpen) { const id = lnPendingOpen; lnPendingOpen = null; openConv(id); }
  if (lnPendingReply) { const r = lnPendingReply; lnPendingReply = null; quickReply(r.cid, r.t); }
  if (pendingRecovery) { pendingRecovery = false; showNewRecovery(true); }
}


// ---------- settings (local, per device) ----------
function loadSettings() {
  const def = { autodl: true, dl: { image: true, sticker: true, voice: true, location: true }, sound: true, theme: "auto", font: "m" };
  let s = {};
  try { s = JSON.parse(localStorage.getItem("settings") || "{}") || {}; } catch {}
  try { const old = localStorage.getItem("theme"); if (old && !s.theme) s.theme = old === "dark" ? "dark" : "light"; } catch {}
  return { ...def, ...s, dl: { ...def.dl, ...(s.dl || {}) } };
}
const settings = loadSettings();
function saveSettings() { try { localStorage.setItem("settings", JSON.stringify(settings)); } catch {} }
const dlOn = (k) => settings.autodl && settings.dl[k];

// ---------- theme ----------
const mqDark = window.matchMedia ? window.matchMedia("(prefers-color-scheme: dark)") : { matches: false };
function applyTheme() {
  const t = settings.theme === "auto" ? (mqDark.matches ? "dark" : "light") : settings.theme;
  document.documentElement.dataset.theme = t;
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.content = t === "dark" ? "#0A1120" : "#2B53C5";
}
function applyFont() { document.documentElement.dataset.font = settings.font; }
if (mqDark.addEventListener) mqDark.addEventListener("change", () => { if (settings.theme === "auto") applyTheme(); });
applyTheme();
applyFont();

// in-app sounds (WebAudio, no asset files)
let actx = null;
function tone(freq, dur, vol, type, delay) {
  if (!settings.sound) return;
  try {
    actx = actx || new (window.AudioContext || window.webkitAudioContext)();
    if (actx.state === "suspended") actx.resume();
    const t0 = actx.currentTime + (delay || 0);
    const o = actx.createOscillator(), g = actx.createGain();
    o.type = type || "sine"; o.frequency.value = freq;
    g.gain.setValueAtTime(0.0001, t0);
    g.gain.exponentialRampToValueAtTime(vol, t0 + 0.012);
    g.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
    o.connect(g); g.connect(actx.destination);
    o.start(t0); o.stop(t0 + dur + 0.02);
  } catch {}
}
function blip() { tone(740, 0.15, 0.06); }                                    // incoming message while in the chat
let sentSoundPending = 0;   // armed on send, played when my bubble actually lands in the list
function sendPop() { tone(520, 0.09, 0.05); tone(780, 0.12, 0.05, "sine", 0.07); }   // my message sent
let lastTypingTick = 0;
function typingTick() { const n = Date.now(); if (n - lastTypingTick < 2500) return; lastTypingTick = n; tone(1150, 0.05, 0.018, "triangle"); }

// ---------- recovery code ----------
async function showNewRecovery(first) {
  const { data, error } = await sb.rpc("new_recovery_code");
  if (error || !data) { alert("تعذّر توليد كود الاسترجاع"); return; }
  const box = el("div", { className: "code-box", textContent: data });
  box.setAttribute("dir", "ltr");
  const cp = el("button", { textContent: "نسخ الكود", onclick: async () => { try { await navigator.clipboard.writeText(data); cp.textContent = "تم النسخ"; } catch {} } });
  openModal(el("h2", { className: "engrave", textContent: "كود استرجاع الحساب" }),
    el("p", { className: "sub", textContent: (first ? "حسابك جاهز. " : "") + "احفظ هذا الكود في مكان آمن (صوّره أو اكتبه). يظهر مرة واحدة فقط، وهو الطريقة الوحيدة لاسترجاع الحساب إذا نسيت كلمة السر." + (first ? "" : " هذا الكود يلغي أي كود قديم.") }),
    box, el("div", { className: "sheet" }, cp, el("button", { className: "primary", textContent: "حفظته", onclick: closeModal })));
}
$("forgot").onclick = () => {
  const u = el("input", { placeholder: "اسم المستخدم", autocapitalize: "none" }); u.setAttribute("dir", "ltr");
  const c = el("input", { placeholder: "الكود (XXXX-XXXX)" }); c.setAttribute("dir", "ltr");
  const p = el("input", { type: "password", placeholder: "كلمة السر الجديدة (٦ أحرف على الأقل)" }); p.setAttribute("dir", "ltr");
  const err = el("p", { className: "err" });
  const go = el("button", { className: "primary", textContent: "تغيير كلمة السر" });
  go.onclick = async () => {
    err.textContent = ""; go.disabled = true;
    const uname = u.value.trim().toLowerCase().replace(/^@/, "");
    // 1) a code issued by support (single use, expires)
    const adm = await sb.rpc("admin_code_reset", { p_uname: uname, p_code: c.value, p_newpass: p.value });
    if (!adm.error && adm.data === "ok") {
      const { error: e3 } = await sb.auth.signInWithPassword({ email: uname + DOMAIN, password: p.value });
      openModal(el("h2", { className: "engrave", textContent: "تم تغيير كلمة السر" }),
        el("p", { className: "sub", textContent: "تم تعيين كلمة السر الجديدة، وانقطعت الجلسات الثانية على هذا الحساب." + (e3 ? " سجّل الدخول بكلمة السر الجديدة." : "") }),
        el("div", { className: "sheet" }, el("button", { className: "primary", textContent: "تم", onclick: closeModal })));
      return;
    }
    if (!adm.error && adm.data === "weak") { go.disabled = false; err.textContent = "يجب ألا تقل كلمة السر عن ٦ أحرف"; return; }
    if (!adm.error && adm.data === "locked") { go.disabled = false; err.textContent = "محاولات كثيرة غلط. انتظر ساعة وجرب."; return; }
    // 2) the account's own recovery code
    const { data, error } = await sb.rpc("reset_password", { uname, code: c.value, newpass: p.value });
    go.disabled = false;
    if (error) { err.textContent = "حدث خطأ، حاول لاحقًا"; return; }
    if (data === "weak") { err.textContent = "يجب ألا تقل كلمة السر عن ٦ أحرف"; return; }
    if (data === "locked") { err.textContent = "محاولات كثيرة غلط. انتظر ساعة وجرب."; return; }
    if (typeof data !== "string" || !data.startsWith("ok:")) { err.textContent = "اسم المستخدم أو الكود غير صحيح"; return; }
    const fresh = data.slice(3);
    const { error: e2 } = await sb.auth.signInWithPassword({ email: uname + DOMAIN, password: p.value });
    const box = el("div", { className: "code-box", textContent: fresh }); box.setAttribute("dir", "ltr");
    openModal(el("h2", { className: "engrave", textContent: "تم تغيير كلمة السر" }),
      el("p", { className: "sub", textContent: (e2 ? "سجّل الدخول بكلمة السر الجديدة. " : "") + "هذا كود الاسترجاع الجديد، احفظه. الكود القديم لم يعد يعمل." }),
      box, el("div", { className: "sheet" }, el("button", { className: "primary", textContent: "حفظته", onclick: closeModal })));
  };
  openModal(el("h2", { className: "engrave", textContent: "استرجاع الحساب" }), el("p", { className: "sub", textContent: "اكتب اسمك والكود: كود الاسترجاع الذي حصلت عليه عند التسجيل، أو الكود الذي يعطيك إياه الدعم." }), u, c, p, err,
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

// ---------- Android local notifications (Capacitor; no Firebase needed while the app is alive in background) ----------
const LN = () => (window.Capacitor && Capacitor.Plugins && Capacitor.Plugins.LocalNotifications) || null;
let lnBound = false, lnPendingOpen = null, lnPendingReply = null;
async function lnInit() {
  const L = LN();
  if (!L || lnBound) return;
  lnBound = true;
  try {
    if (L.createChannel) await L.createChannel({ id: "chatra_msgs", name: "رسائل Chat.ra", description: "تنبيهات الرسائل", importance: 5, visibility: 1, vibration: true, lights: true });
    await L.registerActionTypes({ types: [{ id: "CHATRA_MSG", actions: [{ id: "reply", title: "رد", input: true }] }] });
    await L.addListener("localNotificationActionPerformed", (ev) => {
      const x = (ev.notification && ev.notification.extra) || {};
      if (!x.cid) return;
      if (ev.actionId === "reply") {
        const t = (ev.inputValue || "").trim();
        if (t) { if (me) quickReply(x.cid, t); else lnPendingReply = { cid: x.cid, t }; }
        else lnOpen(x.cid);
      } else lnOpen(x.cid);
    });
  } catch {}
}
function lnOpen(cid) { if (me) openConv(cid); else lnPendingOpen = cid; }
async function lnAllowed() {
  const L = LN(); if (!L) return false;
  try {
    const p = await L.checkPermissions();
    if (p.display === "granted") return true;
    return (await L.requestPermissions()).display === "granted";
  } catch { return false; }
}
const lnId = (cid) => { let h = 7; for (let i = 0; i < cid.length; i++) h = (h * 31 + cid.charCodeAt(i)) | 0; return 2000000 + Math.abs(h % 1000000); };
async function quickReply(cid, body) {
  const { error } = await sb.from("messages").insert({ conversation_id: cid, sender_id: me.id, reply_to: null, body, kind: "text" });
  if (error) return;
  const L = LN();
  if (L) try { await L.cancel({ notifications: [{ id: lnId(cid) }] }); } catch {}
  if (current === cid) fetchMsgs();
  refreshSummary();
}
function kindLabel(k) { return k === "image" ? "صورة" : k === "video" ? "فيديو" : k === "voice" ? "رسالة صوتية" : k === "sticker" ? "ملصق" : k === "file" ? "ملف" : k === "location" ? "موقع" : k === "poll" ? "استطلاع" : "رسالة جديدة"; }
function mentionsMe(body) {
  const un = me && profiles[me.id] && profiles[me.id].username;
  if (!un || !body) return false;
  try { return new RegExp("(^|[^a-z0-9_])@" + un.toLowerCase() + "([^a-z0-9_]|$)", "i").test(body); } catch { return false; }
}
async function notifyMsg(m) {
  const L = LN();
  if (!L || !me || m.sender_id === me.id) return;
  if (fcmToken) return;   // FCM delivers this one through the native service
  if (prefs[m.conversation_id] && prefs[m.conversation_id].muted) return;
  if (m.conversation_id === current && !document.hidden) return;
  if (!(await lnAllowed())) return;
  await cacheProfiles([m.sender_id].filter((id) => !profiles[id]));
  const who = (profiles[m.sender_id] && profiles[m.sender_id].display_name) || "رسالة";
  const c = convs.find((x) => x.id === m.conversation_id);
  const title = c && c.kind === "group" ? c.title + " · " + who : who;
  let body = m.kind === "text" ? (m.body || "").slice(0, 120) : kindLabel(m.kind);
  if (c && c.kind === "group" && m.kind === "text" && mentionsMe(m.body)) body = "تم ذكرك: " + body;
  try { await L.schedule({ notifications: [{ id: lnId(m.conversation_id), title, body, channelId: "chatra_msgs", extra: { cid: m.conversation_id }, actionTypeId: "CHATRA_MSG" }] }); } catch {}
}
function addLocalNotifControls(card) {
  const nmsg = el("small", { className: "sub" });
  const nb = el("button");
  const sync = async () => {
    const L = LN();
    const p = L ? await L.checkPermissions() : null;
    const on = !!(p && p.display === "granted");
    nb.textContent = on ? "الإشعارات مفعّلة" : "تفعيل الإشعارات";
    nb.disabled = on;
    nmsg.textContent = on
      ? (fcmToken
        ? "مفعّلة ومسجّلة على الخادم: يصلك التنبيه وشاشة القفل مع الرد المباشر حتى لو كان التطبيق مغلقًا تمامًا."
        : "مفعّلة محليًا فقط. لم تُسجَّل بعد على الخادم، فالتنبيهات قد لا تصلك والتطبيق مغلق.")
      : "تنبيه على الشاشة وشاشة القفل مع رد مباشر من الإشعار ما دام التطبيق في الخلفية.";
  };
  nb.onclick = async () => { await lnAllowed(); sync(); };
  card.append(el("div", { className: "srow" }, el("div", { className: "grow" }, el("b", { textContent: "التنبيهات" }), nmsg), nb));
  sync();
}
lnInit();

// ---------- settings page ----------
function refreshSettings() { if (me && $("pane-settings") && !$("pane-settings").classList.contains("hidden")) renderSettings(); }
function swtch(on, onchg, disabled) {
  const b = el("button", { className: "sw" + (on ? " on" : ""), type: "button" });
  b.setAttribute("role", "switch");
  b.append(el("i"));
  if (disabled) b.disabled = true;
  b.onclick = () => { if (b.disabled) return; const v = !b.classList.contains("on"); b.classList.toggle("on", v); onchg(v); };
  return b;
}
function srow(title, sub, ctrl) {
  return el("div", { className: "srow" }, el("div", { className: "grow" }, el("b", { textContent: title }), sub ? el("small", { className: "sub", textContent: sub }) : ""), ctrl || "");
}
function scard(title, ...kids) { return el("section", { className: "scard" }, title ? el("h3", { textContent: title }) : "", ...kids); }
function seg(opts, cur, onchg) {
  const w = el("div", { className: "seg" });
  opts.forEach(([v, label]) => {
    const b = el("button", { className: v === cur ? "active" : "", textContent: label, type: "button" });
    b.onclick = () => { [...w.children].forEach((x) => x.classList.remove("active")); b.classList.add("active"); onchg(v); };
    w.append(b);
  });
  return w;
}
function renderSettings() {
  const pg = $("settings-page");
  if (!me) return;
  pg.replaceChildren();

  // الحساب
  const avRow = el("div", { className: "avatar-row" }, avatarNode(me, "big"),
    el("div", { className: "grow" }, el("b", { className: "sname", textContent: me.display_name }), el("small", { className: "sub", textContent: "@" + me.username })));
  const accBtns = el("div", { className: "row" }, el("button", { textContent: "تغيير الصورة", onclick: pickAvatar }));
  if (me.avatar_path) {
    const db = el("button", { className: "danger", textContent: "إزالة الصورة" });
    db.onclick = async () => {
      db.disabled = true;
      const old = me.avatar_path;
      const { error } = await sb.rpc("set_my_avatar", { path: null });
      if (error) { db.disabled = false; return; }
      me.avatar_path = null; if (profiles[me.id]) profiles[me.id].avatar_path = null;
      if (old) { try { await sb.storage.from("avatars").remove([old]); } catch {} }
      renderSettings(); renderConvs(); renderFriendList();
    };
    accBtns.append(db);
  }
  const bioIn = el("input", { value: me.bio || "", placeholder: "نبذة قصيرة عنك", maxlength: "140" });
  const bioBtn = el("button", { textContent: "حفظ النبذة" });
  bioBtn.onclick = async () => {
    bioBtn.disabled = true;
    const v = bioIn.value.trim();
    const { error } = await sb.rpc("set_my_bio", { p: v });
    if (!error) { me.bio = v; if (profiles[me.id]) profiles[me.id].bio = v; }
    bioBtn.disabled = false;
  };
  pg.append(scard("الحساب", avRow, accBtns, el("div", { className: "row" }, bioIn, bioBtn)));
  pg.append(scard("الدعم", el("div", { className: "row" }, el("button", { textContent: "البلاغات والدعم", onclick: showReportEntry }))));

  // المظهر
  pg.append(scard("المظهر",
    srow("الوضع", "فاتح أو داكن، أو حسب إعدادات الجهاز", seg([["light", "فاتح"], ["dark", "داكن"], ["auto", "تلقائي"]], settings.theme, (v) => { settings.theme = v; saveSettings(); applyTheme(); })),
    srow("حجم الخط", "", seg([["s", "صغير"], ["m", "وسط"], ["l", "كبير"]], settings.font, (v) => { settings.font = v; saveSettings(); applyFont(); }))));

  // الوسائط: قفل/فتح التنزيل التلقائي + خيارات كل نوع
  const mediaCard = scard("الوسائط والتنزيل التلقائي");
  const master = swtch(settings.autodl, (v) => { settings.autodl = v; saveSettings(); renderSettings(); });
  mediaCard.append(srow("تنزيل الوسائط تلقائيًا", settings.autodl ? "مفتوح — تُنزَّل تلقائيًا" : "مقفول — لا تُنزَّل إلا عند الضغط عليها", master),
    el("small", { className: "sub", textContent: "عند فتح القفل، اختر الأنواع التي تُنزَّل تلقائيًا:" }));
  const mkType = (key, label) => mediaCard.append(srow(label, "", swtch(settings.autodl && settings.dl[key], (v) => { settings.dl[key] = v; saveSettings(); }, !settings.autodl)));
  mkType("image", "الصور");
  mkType("sticker", "الملصقات");
  mkType("voice", "الرسائل الصوتية");
  pg.append(mediaCard);

  // الإشعارات
  const notif = scard("الإشعارات",
    srow("صوت التنبيه داخل التطبيق", "نغمة خفيفة عند وصول رسالة والتطبيق مفتوح", swtch(settings.sound, (v) => { settings.sound = v; saveSettings(); })));
  if (IN_APP && BAT()) addBatteryControls(notif);
  if (IN_APP && LN()) addLocalNotifControls(notif);
  else if (PUSH) addPushControls(notif);
  else notif.append(el("small", { className: "sub", textContent: "إشعارات الخلفية (عند إغلاق التطبيق) غير مفعّلة هنا بعد." }));
  pg.append(notif);

  // الرسائل المحفوظة
  pg.append(scard("الرسائل المحفوظة",
    srow("المحفوظة بنجمة", "رسائل حفظتها من أي محادثة، تصل إليها من هنا", el("button", { textContent: "فتح", onclick: showStarred }))));

  // الخصوصية
  const onlineT = swtch(me.show_online !== false, async (v) => {
    const { error } = await sb.from("profiles").update({ show_online: v }).eq("id", me.id);
    if (error) return;
    me.show_online = v; if (profiles[me.id]) profiles[me.id].show_online = v;
  });
  pg.append(scard("الخصوصية",
    srow("إظهار حالة الاتصال", "إذا أوقفتها فلن يرى أصدقاؤك «متصل الآن» ولا آخر ظهور", onlineT)));

  // التخزين والكاش
  const stMsg = el("small", { className: "sub", textContent: "" });
  if (navigator.storage && navigator.storage.estimate) navigator.storage.estimate().then((e) => { if (e && e.usage != null) stMsg.textContent = `التطبيق مستخدم حوالي ${(e.usage / 1048576).toFixed(1)} ميغابايت على هذا الجهاز`; }).catch(() => {});
  const clr = el("button", { textContent: "مسح الكاش" });
  clr.onclick = async () => {
    urlCache.clear();
    try { if (window.caches) { const ks = await caches.keys(); await Promise.all(ks.map((k) => caches.delete(k))); } } catch {}
    clr.textContent = "تم المسح"; setTimeout(() => (clr.textContent = "مسح الكاش"), 1500);
  };
  pg.append(scard("التخزين والكاش", srow("مسح ذاكرة التخزين المؤقت", "يمسح الصور والملفات المحمّلة مؤقتًا — رسائلك لا تُحذف", clr), stMsg));

  // الأمان
  pg.append(scard("الأمان", srow("كود الاسترجاع", "تحتاجه إذا نسيت كلمة السر. ولّد كودًا جديدًا واحفظه.", el("button", { textContent: "كود جديد", onclick: () => showNewRecovery(false) }))));

  // الأدمن
  if (me.is_admin) pg.append(scard("الأدمن",
    srow("أكواد الدعوة", "ولّد أكواد تسجيل جديدة وتابعها", el("button", { className: "primary", textContent: "فتح الأكواد", onclick: showInvites })),
    srow("إعادة تعيين كلمة السر", "ابحث باسم المستخدم، راجع أجهزته، وأصدر كودًا للدعم", el("button", { className: "primary", textContent: "فتح", onclick: showAdminReset }))));

  // حذف الحساب
  if (me) {
    const del = el("button", { className: "danger wide", textContent: "حذف حسابي نهائيًا" });
    del.onclick = () => {
      const warn = el("p", { className: "sub", textContent: "سيُحذف حسابك ورسائلك وحالاتك وبلاغاتك نهائيًا. لا يمكن الرجوع بعد هذا." });
      const inp = el("input", { placeholder: 'اكتب اسم المستخدم للتأكيد' });
      inp.setAttribute("dir", "ltr");
      const err = el("p", { className: "err" });
      const go = el("button", { className: "danger", textContent: "حذف نهائي" });
      go.onclick = async () => {
        if (inp.value.trim().toLowerCase().replace(/^@/, "") !== me.username) { err.textContent = "الاسم غير مطابق"; return; }
        go.disabled = true;
        const { error } = await sb.rpc("delete_my_account");
        if (error) { go.disabled = false; err.textContent = "تعذّر حذف الحساب، حاول لاحقًا"; return; }
        try { await sb.auth.signOut(); } catch {}
      };
      openModal(el("h2", { className: "engrave", textContent: "حذف الحساب" }), warn, inp, err,
        el("div", { className: "row" }, el("button", { textContent: "إلغاء", onclick: closeModal }), go));
    };
    pg.append(scard("منطقة الخطر", srow("حذف الحساب", "يحذف حسابك وبياناتك نهائيًا", del)));
  }

  // خروج
  const lo = el("button", { className: "danger wide", textContent: "تسجيل الخروج" });
  lo.onclick = async () => { try { if (fcmToken) await sb.from("push_tokens").delete().eq("token", fcmToken); } catch {} await sb.auth.signOut(); };
  pg.append(scard("", lo));
  const ORDER = ["الحساب", "المظهر", "الإشعارات", "الخصوصية", "الأمان", "الوسائط والتنزيل التلقائي", "الرسائل المحفوظة", "التخزين والكاش", "الأدمن", ""];
  const rank = (n) => { const t = n.querySelector("h3"), i = ORDER.indexOf(t ? t.textContent : ""); return i < 0 ? 50 : i; };
  [...pg.children].map((n, i) => [n, rank(n), i]).sort((a, b) => a[1] - b[1] || a[2] - b[2]).forEach(([n]) => pg.append(n));
}
function addPushControls(card) {
  const nb = el("button", { textContent: "إشعارات الخلفية" });
  const nmsg = el("p", { className: "sub" });
  if (!pushOK()) { nb.disabled = true; nmsg.textContent = IN_APP ? "إشعارات تطبيق أندرويد تحتاج إلى إعداد Firebase (غير مفعّلة بعد)." : "هذا المتصفح لا يدعم الإشعارات. افتح الموقع في كروم (أندرويد) أو Safari بعد «إضافة إلى الشاشة الرئيسية» (آيفون) وفعّلها من هناك."; }
  else pushSub().then((s) => { nb.textContent = s && Notification.permission === "granted" ? "إيقاف إشعارات الخلفية على هذا الجهاز" : "تفعيل إشعارات الخلفية على هذا الجهاز"; nb.dataset.on = s && Notification.permission === "granted" ? "1" : ""; });
  nb.onclick = async () => {
    nb.disabled = true;
    if (nb.dataset.on) { await disablePush(); nb.dataset.on = ""; nb.textContent = "تفعيل إشعارات الخلفية على هذا الجهاز"; nmsg.textContent = "تم الإيقاف"; }
    else {
      const r = await enablePush();
      if (r === "ok") { nb.dataset.on = "1"; nb.textContent = "إيقاف إشعارات الخلفية على هذا الجهاز"; nmsg.textContent = "تم التفعيل. ستصلك الإشعارات عند إغلاق التطبيق."; }
      else nmsg.textContent = r === "denied" ? "تم رفض الإذن. فعّله من إعدادات المتصفح." : "لم تنجح العملية، حاول لاحقًا.";
    }
    nb.disabled = false;
  };
  card.append(el("div", { className: "srow" }, el("div", { className: "grow" }, el("b", { textContent: "إشعارات الخلفية" }), nmsg), nb));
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
      acts.append(el("button", { textContent: IN_APP ? "نسخ الكود" : "رابط", onclick: async (e) => { try { await navigator.clipboard.writeText(link); e.target.textContent = "تم النسخ"; } catch { prompt("انسخ الرابط", link); } } }), " ",
        el("button", { className: "danger", textContent: "إلغاء", onclick: async () => { await sb.rpc("revoke_invite", { icode: i.code }); showInvites(); } }));
    }
    row.append(acts); ul.append(row);
  });
  if (!data || !data.length) ul.append(el("li", { textContent: "لا توجد أكواد" }));
  const n = el("input", { type: "number", min: 1, max: 100, value: 1, placeholder: "عدد الاستخدامات" });
  const note = el("input", { placeholder: "ملاحظة (مثلاً: لمن الكود)", maxLength: 60 });
  const add = el("button", { className: "primary", textContent: "ولّد كودًا جديدًا" });
  add.onclick = async () => { add.disabled = true; await sb.rpc("create_invite", { uses_allowed: Number(n.value) || 1, memo: note.value }); showInvites(); };
  openModal(el("h2", { className: "engrave", textContent: "أكواد الدعوة" }), error ? el("p", { className: "err", textContent: "تعذّر تحميل الأكواد" }) : "", ul,
    el("small", { className: "sub", textContent: "عدد الاستخدامات" }), n, note, add, el("div", { className: "sheet" }, el("button", { textContent: "إغلاق", onclick: closeModal })));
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
  if (file.size > 8 * 1024 * 1024) { alert("الصورة كبيرة جدًا، جرّب صورة أصغر"); return; }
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
        const u2 = await sb.rpc("set_my_avatar", { path });
        if (u2.error) throw u2.error;
        me.avatar_path = path; if (profiles[me.id]) profiles[me.id].avatar_path = path;
        if (old) { try { await sb.storage.from("avatars").remove([old]); } catch {} }
        URL.revokeObjectURL(url);
        refreshSettings(); renderConvs(); renderFriendList(); if (current) updateHeader(false);
        closeModal();
      } catch (ex) { msg.textContent = "تعذّر رفع الصورة، حاول مرة أخرى"; save.disabled = false; }
    };
    openModal(el("h2", { className: "engrave", textContent: "قصّ الصورة" }), stage,
      el("small", { className: "sub", textContent: "اسحب الصورة وكبّرها أو صغّرها حتى تضبطها" }), zoom, msg,
      el("div", { className: "sheet" }, save, el("button", { textContent: "إلغاء", onclick: () => { URL.revokeObjectURL(url); closeModal(); } })));
  };
  img.onerror = () => { URL.revokeObjectURL(url); alert("هذا الملف ليس صورة صالحة"); };
  img.src = url;
}

(function () {
  const m = /invite=([A-Za-z0-9-]+)/.exec(location.hash || "");
  if (m) { setMode("signup"); $("f-invite").value = m[1].toUpperCase(); }
})();

// ---------- nav (bottom glass bar) ----------
function nav(tab) {
  if (tab === "calls") { toast("المكالمات قريبًا"); return; }
  ["chats", "friends", "settings"].forEach((t) => {
    const p = $("pane-" + t);
    const show = t === tab;
    p.classList.toggle("hidden", !show);
    if (show) { p.classList.remove("pane-in"); void p.offsetWidth; p.classList.add("pane-in"); clearTimeout(p._pt); p._pt = setTimeout(() => p.classList.remove("pane-in"), 700); }
  });
  document.querySelectorAll("#bbar button").forEach((b) => b.classList.toggle("active", b.dataset.tab === tab));
  $("fab").classList.toggle("hidden", tab !== "chats");
  if (tab === "friends") { renderFriendList(); loadFriends(); }
  if (tab === "settings") renderSettings();
}
document.querySelectorAll("#bbar button").forEach((b) => (b.onclick = () => nav(b.dataset.tab)));
$("fab").onclick = () => {
  openModal(el("h2", { className: "engrave", textContent: "جديد" }),
    el("div", { className: "sheet" },
      el("button", { className: "primary", textContent: "محادثة جديدة", onclick: () => { closeModal(); nav("friends"); } }),
      el("button", { textContent: "مجموعة جديدة", onclick: () => { closeModal(); openNewGroup(); } }),
      el("button", { textContent: "إلغاء", onclick: closeModal })));
};
let chatQuery = "", chipFilter = "all", gsTimer = null;
$("chat-filter").addEventListener("input", () => {
  chatQuery = $("chat-filter").value.trim();
  renderConvs();
  clearTimeout(gsTimer); gsTimer = setTimeout(globalSearch, 400);
});
async function globalSearch() {
  const q = chatQuery, ul = $("global-results");
  if (!ul) return;
  ul.replaceChildren();
  if (!me || q.length < 2) { ul.classList.add("hidden"); return; }
  const esc = q.replace(/[\\%_]/g, (ch) => "\\" + ch);
  const { data } = await sb.from("messages").select("id,conversation_id,sender_id,body").eq("kind", "text").is("deleted_at", null).ilike("body", `%${esc}%`).order("id", { ascending: false }).limit(15);
  if (q !== chatQuery) return;
  if (!data || !data.length) { ul.classList.add("hidden"); return; }
  await cacheProfiles(data.map((m) => m.sender_id).filter((id) => !profiles[id]));
  ul.append(el("li", { className: "gs-head", textContent: "في الرسائل:" }));
  data.forEach((m) => {
    const c = convs.find((x) => x.id === m.conversation_id);
    const li = el("li", { className: "click" }, el("span", { className: "grow" },
      el("span", { textContent: m.body.slice(0, 80) }),
      el("small", { textContent: (c ? c.title : "") + " · " + (m.sender_id === me.id ? "أنت" : profiles[m.sender_id]?.display_name || "") })));
    li.onclick = async () => {
      ul.classList.add("hidden");
      openConv(m.conversation_id);
      let t = null;
      for (let i = 0; i < 25 && !t; i++) { await fetchMsgs(); t = $("m-" + m.id); if (!t) await new Promise((r) => setTimeout(r, 150)); }
      if (t) { t.scrollIntoView({ block: "center", behavior: "smooth" }); t.classList.add("flash"); setTimeout(() => t.classList.remove("flash"), 1500); }
    };
    ul.append(li);
  });
  ul.classList.remove("hidden");
}
document.querySelectorAll(".chip-f").forEach((b) => (b.onclick = () => {
  chipFilter = b.dataset.f;
  document.querySelectorAll(".chip-f").forEach((x) => x.classList.toggle("active", x === b));
  renderConvs();
}));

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
    else return "الطلب موجود مسبقًا";
    await loadFriends();
    return "أصبحتما صديقين";
  }
  await loadFriends();
  return "تم إرسال الطلب";
}

$("add-form").onsubmit = async (e) => {
  e.preventDefault();
  const u = $("add-user").value.trim().toLowerCase().replace(/^@/, "");
  const msg = $("add-msg"); msg.textContent = "";
  if (!u) return;
  const { data: p } = await sb.from("profiles").select("*").eq("username", u).maybeSingle();
  if (!p) { msg.textContent = "لا يوجد مستخدم بهذا الاسم"; return; }
  if (p.id === me.id) { msg.textContent = "هذا أنت"; return; }
  profiles[p.id] = p;
  msg.textContent = await sendRequest(p.id);
  $("add-user").value = "";
};

// profile card (used from group info, friends list and the chat header)
async function loadSharedMedia(uid, box) {
  const c = convs.find((x) => x.kind !== "group" && x.other && x.other.id === uid);
  if (!c) return;
  const { data } = await sb.from("messages").select("id,kind,media_path").eq("conversation_id", c.id).in("kind", ["image", "video"]).is("deleted_at", null).order("id", { ascending: false }).limit(24);
  const items = (data || []).filter((m) => m.media_path);
  if (!items.length) return;
  box.append(el("h3", { className: "ptitle", textContent: "الوسائط المرسلة" }));
  const grid = el("div", { className: "mgrid" });
  items.forEach((m) => {
    if (m.kind === "image") {
      const img = el("img", { className: "mthumb", alt: "صورة", loading: "lazy" });
      signedUrl(m.media_path, "media").then((u) => { img.src = u; });
      img.onclick = () => { $("lightbox").querySelector("img").src = img.src; $("lightbox").classList.remove("hidden"); };
      grid.append(img);
    } else {
      const v = el("video", { className: "mthumb", muted: true, preload: "metadata" });
      signedUrl(m.media_path, "media").then((u) => { v.src = u; });
      v.onclick = () => { closeModal(); openConv(c.id); };
      grid.append(v);
    }
  });
  box.append(grid);
}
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
      actions.append(el("button", { className: "primary", textContent: "قبول طلب الصداقة", onclick: async () => { await sb.from("friendships").update({ status: "accepted" }).eq("id", rel.id); await loadFriends(); msg.textContent = "أصبحتما صديقين"; actions.replaceChildren(); } }));
    } else {
      actions.append(el("p", { className: "sub", textContent: "طلب الصداقة بانتظار القبول" }));
    }
  }
  let blk = null;
  if (uid !== me.id) {
    blk = el("button", { className: iBlocked.has(uid) ? "" : "danger", textContent: iBlocked.has(uid) ? "إلغاء الحظر" : "حظر المستخدم" });
    blk.onclick = async () => {
      blk.disabled = true;
      if (iBlocked.has(uid)) await sb.from("blocks").delete().eq("blocker", me.id).eq("blocked", uid);
      else await sb.from("blocks").insert({ blocker: me.id, blocked: uid });
      await loadBlocks();
      if (current) { updateHeader(false); voiceUI("idle"); }
      closeModal();
      renderConvs();
    };
  }
  if (me.is_admin && uid !== me.id) actions.append(el("button", { textContent: "الأجهزة والجلسات", onclick: () => adminDevices(uid) }));
  actions.append(el("button", { textContent: "إغلاق", onclick: closeModal }));
  if (blk) actions.append(blk);
  const avBig = el("div", { className: "center" }, avatarNode(p, "big"));
  avBig.style.cursor = "zoom-in";
  avBig.onclick = () => { const im = avBig.querySelector("img"); if (im && im.src) { $("lightbox").querySelector("img").src = im.src; $("lightbox").classList.remove("hidden"); } };
  const mediaBox = el("div", { className: "pmedia" });
  if (uid !== me.id) loadSharedMedia(uid, mediaBox);
  openModal(
    avBig,
    el("h2", { className: "engrave", textContent: p.display_name }),
    el("p", { className: "sub", textContent: "@" + p.username }), ...(p.bio ? [el("p", { className: "sub bio", textContent: p.bio })] : []), mediaBox,
    el("p", {}, el("span", { className: "dot" + (isOnline(profiles[uid]) ? " on" : "") }), statusText(profiles[uid])),
    msg, actions);
}

// ---------- reports ----------
async function showReports() {
  const admin = !!me.is_admin;
  const list = el("div");
  const err = el("p", { className: "err" });
  const reload = async () => {
    list.replaceChildren();
    const { data, error } = await sb.from("reports").select("*").order("id", { ascending: false }).limit(50);
    if (error) { err.textContent = "تعذّر تحميل البلاغات: " + (error.message || error.code || ""); return; }
    err.textContent = "";
    if (!data || !data.length) { list.append(el("p", { className: "empty", textContent: "لا توجد بلاغات" })); return; }
    data.forEach((r) => {
      const card = el("div", { className: "repcard" }, el("p", { textContent: r.body }), el("small", { className: "sub", textContent: fmtList(r.created_at) }));
      if (admin) {
        const rta = el("textarea", { rows: 2, maxLength: 1000, placeholder: "الرد — يظهر للمستخدم باسم «دعم البلاغات»" });
        rta.value = r.reply || "";
        const rb = el("button", { textContent: r.reply ? "تحديث الرد" : "رد" });
        rb.onclick = async () => {
          rb.disabled = true;
          await sb.from("reports").update({ reply: rta.value.trim(), replied_at: new Date().toISOString() }).eq("id", r.id);
          rb.disabled = false; reload();
        };
        card.append(rta, rb);
      } else if (r.reply) {
        card.append(el("div", { className: "reprep" }, el("b", { textContent: "دعم البلاغات" }), el("p", { textContent: r.reply })));
      }
      list.append(card);
    });
  };
  const kids = [el("h2", { className: "engrave", textContent: "البلاغات" }), err];
  if (!admin) {
    const ta = el("textarea", { rows: 5, maxLength: 1000, placeholder: "اكتب بلاغك هنا" });
    const send = el("button", { className: "primary", textContent: "إرسال البلاغ" });
    send.onclick = async () => {
      const b = ta.value.trim(); if (!b) return;
      send.disabled = true;
      const { error } = await sb.from("reports").insert({ reporter: me.id, body: b });
      send.disabled = false;
      if (error) { err.textContent = "تعذّر إرسال البلاغ"; return; }
      ta.value = ""; reload();
    };
    kids.push(ta, send);
  }
  kids.push(list, el("button", { textContent: "إغلاق", onclick: closeModal }));
  openModal(...kids);
  reload();
}
$("report-link").onclick = () => showReportEntry();

// ---------- admin: user devices ----------
// ---------- admin-issued password reset ----------
function arDevRow(d) {
  const ua = deviceLabel(d.device);
  const last = d.last_seen ? "آخر نشاط: " + fmtList(d.last_seen) : "لا نشاط مسجّل";
  return el("li", {}, el("span", { className: "grow" }, el("b", { textContent: ua }), el("small", { textContent: last })));
}
function arStatus(t) {
  return t === "used" ? "استُخدم" : (t === "expired" ? "انتهى بلا استخدام" : "لم يُستخدم بعد");
}
async function showAdminReset() {
  const q = el("input", { placeholder: "اسم المستخدم", autocapitalize: "none" });
  q.setAttribute("dir", "ltr");
  const err = el("p", { className: "err" });
  const res = el("div", { className: "col" });
  const log = el("div", { className: "col" });
  const search = el("button", { className: "primary", textContent: "بحث" });

  const loadLog = async () => {
    log.replaceChildren();
    const { data, error } = await sb.rpc("admin_reset_log");
    if (error) { log.append(el("p", { className: "empty", textContent: "تعذّر تحميل السجل" })); return; }
    if (!data || !data.length) { log.append(el("p", { className: "empty", textContent: "لا أكواد صادرة بعد" })); return; }
    const ul = el("ul", { className: "list" });
    data.forEach((r) => {
      ul.append(el("li", {}, el("span", { className: "grow" },
        el("b", { textContent: "@" + (r.target_username || "—") }),
        el("small", { textContent: fmtList(r.created_at) + " · أصدره @" + (r.admin_username || "—") + " · " + arStatus(r.status) }))));
    });
    log.append(ul);
  };

  const issue = (username) => {
    const btn = el("button", { className: "primary", textContent: "إصدار كود إعادة تعيين" });
    btn.onclick = async () => {
      btn.disabled = true;
      const { data, error } = await sb.rpc("admin_issue_reset", { p_username: username });
      btn.disabled = false;
      if (error || !data) { err.textContent = "تعذّر إصدار الكود"; return; }
      err.textContent = "";
      const box = el("div", { className: "code-box", textContent: data.code });
      box.setAttribute("dir", "ltr");
      const cp = el("button", { textContent: "نسخ الكود" });
      cp.onclick = async () => { try { await navigator.clipboard.writeText(data.code); cp.textContent = "تم النسخ"; } catch { cp.textContent = "انسخه يدويًا"; } };
      openModal(el("h2", { className: "engrave", textContent: "كود إعادة التعيين" }),
        el("p", { className: "sub", textContent: "أعطِ هذا الكود للشخص عبر واتساب أو مكالمة. يظهر مرة واحدة فقط، يُستخدم مرة واحدة، وينتهي بعد ٢٤ ساعة." }),
        box,
        el("p", { className: "sub", textContent: "لما يدخله في «نسيت كلمة السر» بيُطلب منه كلمة سر جديدة، وبتنقطع كل جلساته الثانية على الحساب." }),
        el("div", { className: "sheet" }, cp, el("button", { className: "primary", textContent: "تم", onclick: () => { closeModal(); loadLog(); } })));
      loadLog();
    };
    return btn;
  };

  const showAccount = (u) => {
    res.replaceChildren();
    const card = el("section", { className: "scard" },
      el("h3", { textContent: u.display_name || u.username }),
      el("p", { className: "sub", textContent: "@" + u.username + (u.is_admin ? " · أدمن" : "") + (u.last_sign_in ? " · آخر دخول: " + fmtList(u.last_sign_in) : "") }));
    const devs = el("ul", { className: "list" });
    if (!u.devices || !u.devices.length) devs.append(el("p", { className: "empty", textContent: "لا جلسات نشطة" }));
    else u.devices.forEach((d) => devs.append(arDevRow(d)));
    if (u.registered && u.registered.length) {
      u.registered.forEach((r) => {
        const nm = r.platform === "android" ? "تطبيق Chat.ra على أندرويد" : r.platform;
        devs.append(el("li", {}, el("span", { className: "grow" }, el("b", { textContent: nm }),
          el("small", { textContent: "آخر تسجيل للجهاز: " + (r.last_seen ? fmtList(r.last_seen) : "—") }))));
      });
    }
    card.append(el("h3", { textContent: "الأجهزة" }), devs, issue(u.username));
    res.append(card);
  };

  const run = async () => {
    const name = q.value.trim().replace(/^@/, "");
    err.textContent = "";
    res.replaceChildren();
    if (!name) { err.textContent = "اكتب اسم المستخدم"; return; }
    search.disabled = true;
    const { data, error } = await sb.rpc("admin_user_lookup", { p_q: name });
    search.disabled = false;
    if (error || !data) { err.textContent = "تعذّر البحث"; return; }
    if (!data.found) {
      err.textContent = "لا يوجد حساب بهذا الاسم";
      if (data.suggestions && data.suggestions.length) {
        const ul = el("ul", { className: "list" });
        data.suggestions.forEach((s) => {
          const b = el("button", { textContent: "@" + s.username + (s.display_name ? " · " + s.display_name : "") });
          b.onclick = () => { q.value = s.username; run(); };
          ul.append(el("li", {}, b));
        });
        res.append(ul);
      }
      return;
    }
    showAccount(data);
  };
  search.onclick = run;
  q.onkeydown = (e) => { if (e.key === "Enter") run(); };

  openModal(el("h2", { className: "engrave", textContent: "إعادة تعيين كلمة السر" }),
    el("p", { className: "sub", textContent: "ابحث باسم المستخدم، تحقق من أجهزته مع الشخص نفسه، وبعدها أصدر كودًا." }),
    el("div", { className: "row" }, q, search),
    err, res,
    el("h3", { textContent: "سجل الأكواد" }), log,
    el("div", { className: "sheet" }, el("button", { textContent: "إغلاق", onclick: closeModal })));
  loadLog();
}

function deviceLabel(ua) {
  if (!ua) return "جهاز غير معروف";
  const os = /android/i.test(ua) ? "أندرويد" : (/iphone|ipad/i.test(ua) ? "آيفون" : (/windows/i.test(ua) ? "ويندوز" : (/mac os x|macintosh/i.test(ua) ? "ماك" : (/linux/i.test(ua) ? "لينكس" : "نظام غير معروف"))));
  const br = /wv\)|capacitor/i.test(ua) ? "تطبيق Chat.ra" : (/edg\//i.test(ua) ? "متصفح Edge" : (/chrome\//i.test(ua) ? "متصفح Chrome" : (/firefox\//i.test(ua) ? "متصفح Firefox" : (/safari\//i.test(ua) ? "متصفح Safari" : ""))));
  return br ? br + " على " + os : os;
}
async function adminDevices(uid) {
  const list = el("ul", { className: "list" });
  openModal(el("h2", { className: "engrave", textContent: "الأجهزة والجلسات" }), list, el("button", { textContent: "إغلاق", onclick: closeModal }));
  const { data, error } = await sb.rpc("admin_list_devices", { uid });
  list.replaceChildren();
  if (error || !data || !data.length) { list.append(el("p", { className: "empty", textContent: "لا توجد جلسات نشطة" })); return; }
  data.forEach((d) => {
    const kick = el("button", { className: "danger", textContent: "طرد" });
    kick.onclick = async () => {
      kick.disabled = true;
      await sb.rpc("admin_kick_device", { p_session: d.session_id });
      adminDevices(uid);
    };
    const ua = deviceLabel(d.user_agent);
    list.append(el("li", {}, el("span", { className: "grow" }, el("b", { textContent: ua }), el("small", { textContent: "آخر نشاط: " + fmtList(d.updated_at) })), kick));
  });
}

// ---------- conversations ----------
async function loadSummary() {
  const { data } = await sb.rpc("unread_summary");
  summary = {};
  (data || []).forEach((r) => (summary[r.conversation_id] = { unread: Number(r.unread) || 0, last_at: r.last_at, last_id: r.last_id, last_kind: r.last_kind, last_body: r.last_body, last_sender: r.last_sender, last_deleted: r.last_deleted, mentions: Number(r.mentions) || 0 }));
  // delivery catch-up: messages that arrived while the app was closed count as delivered once the device sees them
  (data || []).forEach((r) => { if (r.last_id) markDelivered(r.conversation_id, r.last_id); });
}
function sortConvs() {
  const t = (c) => new Date((summary[c.id] && summary[c.id].last_at) || c.created_at).getTime();
  const pin = (c) => (prefs[c.id]?.pinned ? 1 : 0);
  convs.sort((x, y) => pin(y) - pin(x) || t(y) - t(x));
}
async function loadPrefs() {
  const { data } = await sb.from("conv_prefs").select("*");
  prefs = {};
  (data || []).forEach((r) => (prefs[r.conversation_id] = { pinned: r.pinned, muted: r.muted, archived: r.archived, hidden_at: r.hidden_at }));
}
async function loadBlocks() {
  const { data } = await sb.from("blocks").select("*");
  iBlocked = new Set(); blockedMe = new Set();
  (data || []).forEach((b) => { if (b.blocker === me.id) iBlocked.add(b.blocked); else if (b.blocked === me.id) blockedMe.add(b.blocker); });
}
async function loadStars() {
  const { data } = await sb.from("stars").select("message_id");
  stars = new Set((data || []).map((r) => r.message_id));
}
function convBlocked() {
  const c = curConv();
  if (!c || c.kind === "group") return false;
  const o = c.members.find((x) => x !== me.id);
  return !!(o && (iBlocked.has(o) || blockedMe.has(o)));
}
async function loadConvs() {
  if (!me) return;
  const [{ data: cs }, { data: ms }] = await Promise.all([sb.from("conversations").select("*"), sb.from("members").select("*")]);
  await Promise.all([loadSummary(), loadPrefs()]);
  const byConv = {}, rolesByConv = {};
  (ms || []).forEach((m) => { (byConv[m.conversation_id] ||= []).push(m.user_id); (rolesByConv[m.conversation_id] ||= {})[m.user_id] = m.role; });
  await cacheProfiles(Object.values(byConv).flat().filter((id) => !profiles[id]));
  convs = (cs || []).map((c) => {
    const others = (byConv[c.id] || []).filter((id) => id !== me.id).map((id) => profiles[id]).filter(Boolean);
    return { ...c, members: byConv[c.id] || [], roles: rolesByConv[c.id] || {}, other: others[0], title: c.kind === "group" ? c.name : (others[0]?.display_name || "محادثة") };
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
const mentionsOf = (c) => (c.id === current ? 0 : (summary[c.id]?.mentions || 0));
const isConvHidden = (c) => { const h = prefs[c.id]?.hidden_at; if (!h) return false; const la = summary[c.id]?.last_at; return !la || !(new Date(la).getTime() > new Date(h).getTime()); };
function syncAppBadge(total) {
  try {
    const B = window.Capacitor && Capacitor.Plugins && Capacitor.Plugins.Badge;
    if (!B) return;
    if (total > 0) B.set({ count: total }); else B.clear();
  } catch {}
}
function updateTitleBadge() {
  const n = convs.reduce((a, c) => a + ((prefs[c.id]?.muted || isConvHidden(c)) ? 0 : unreadOf(c)), 0);
  document.title = (n ? `(${n}) ` : "") + "Chat.ra";
  if (typeof syncAppBadge === "function") syncAppBadge(n);
}
function listSnippet(s) {
  if (!s || !s.last_id) return "";
  let txt;
  if (s.last_deleted) txt = "رسالة محذوفة";
  else if (s.last_kind === "sticker") txt = "ملصق";
  else if (s.last_kind === "image") txt = "صورة";
  else if (s.last_kind === "voice") txt = "رسالة صوتية";
  else if (s.last_kind === "file") txt = "ملف";
  else if (s.last_kind === "location") txt = "موقع";
  else if (s.last_kind === "poll") txt = "استطلاع";
  else txt = s.last_body || "";
  if (txt.length > 60) txt = txt.slice(0, 60) + "…";
  return txt;
}
function fmtList(d) {
  if (!d) return "";
  const dt = new Date(d), now = new Date(nowMs());
  if (dt.toDateString() === now.toDateString()) return fmt(dt);
  if (new Date(now.getTime() - 864e5).toDateString() === dt.toDateString()) return "أمس";
  return dt.toLocaleDateString("ar", { day: "numeric", month: "short" });
}
function convVisible(c) {
  if (isConvHidden(c)) return false;
  const arch = !!prefs[c.id]?.archived;
  if (chipFilter === "archived") { if (!arch) return false; }
  else if (arch) return false;
  if (chipFilter === "unread" && !unreadOf(c)) return false;
  if (chipFilter === "groups" && c.kind !== "group") return false;
  if (chipFilter === "pinned" && !prefs[c.id]?.pinned) return false;
  if (chatQuery && !c.title.includes(chatQuery)) return false;
  return true;
}
let convSig = "";
function renderConvs() {
  const ul = $("chat-list");
  if (typeof paintStatusStrip === "function") paintStatusStrip();
  const hasTk = typeof myTicket !== "undefined" && myTicket && typeof ticketRow === "function";
  if (hasTk) ul.dataset.ticket = "1";
  const tkTime = hasTk ? new Date(myTicket.lastAt || myTicket.created_at || 0).getTime() : 0;
  let tkPlaced = !hasTk;
  const vis = convs.filter(convVisible);
  const sig = JSON.stringify([chipFilter, current, hasTk ? tkTime : 0, vis.map((c) => { const s = summary[c.id] || {}; const pr = prefs[c.id] || {}; return [c.id, c.title, c.other && c.other.avatar_path, c.avatar_path, s.last_id, s.last_at, s.last_kind, s.last_deleted, s.last_sender, unreadOf(c), mentionsOf(c), pr.pinned, pr.muted, c.kind !== "group" && isOnline(c.other) ? 1 : 0]; })]);
  if (sig === convSig && ul.children.length === vis.length + (hasTk ? 1 : 0)) { updateTitleBadge(); return; }
  convSig = sig;
  const sc = ul.closest("section") || ul.parentElement;
  const st = sc ? sc.scrollTop : 0;
  ul.replaceChildren();
  vis.forEach((c) => {
    if (!tkPlaced) {
      const cTime = new Date((summary[c.id] && summary[c.id].last_at) || 0).getTime();
      if (!(cTime > tkTime)) { ul.append(ticketRow()); tkPlaced = true; }
    }
    const u = unreadOf(c);
    const s = summary[c.id];
    const pr = prefs[c.id] || {};
    const av = c.kind === "group" ? grpAvatarNode(c) : avatarNode(c.other);
    const avw = el("span", { className: "avwrap" }, av);
    if (c.kind !== "group" && isOnline(c.other)) avw.append(el("i", { className: "onl" }));
    let prev = listSnippet(s);
    if (prev && s.last_sender === me.id) prev = "أنت: " + prev;
    else if (prev && c.kind === "group" && s.last_sender) { const n = profiles[s.last_sender]?.display_name; if (n) prev = n.split(" ")[0] + ": " + prev; }
    const meta = el("span", { className: "cmeta" }, el("small", { className: "ctime", textContent: fmtList(s && s.last_at) }));
    if (mentionsOf(c)) meta.append(el("span", { className: "mnt" + (pr.muted ? " muted" : ""), textContent: "@" }));
    if (u) meta.append(el("span", { className: "unread" + (pr.muted ? " muted" : ""), textContent: u > 99 ? "99+" : String(u) }));
    const ico = el("i", { className: "cico" });
    ico.innerHTML = (pr.pinned ? SVG_PIN : "") + (pr.muted ? SVG_MUTE : "");
    const li = el("li", { className: "click crow" + (c.id === current ? " sel" : "") + (u ? " has-unread" : "") },
      avw,
      el("span", { className: "grow ctext" },
        el("span", { className: "cname" }, el("b", { textContent: c.title }), ico),
        el("small", { className: "csnip", textContent: prev })),
      meta);
    li.onclick = () => openConv(c.id);
    ul.append(li);
  });
  if (!tkPlaced) ul.append(ticketRow());
  const emp = $("chats-empty");
  emp.classList.toggle("hidden", vis.length > 0);
  if (sc) sc.scrollTop = st;
  emp.textContent = convs.length ? (chipFilter === "archived" ? "لا توجد محادثات مؤرشفة" : "لا شيء ضمن هذا التصنيف") : "لا توجد محادثات. أضف صديقًا من «الأشخاص» وابدأ.";
  updateTitleBadge();
}
async function openDirect(uid) {
  const { data, error } = await sb.rpc("start_direct", { other: uid });
  if (error) { alert("تعذّر فتح المحادثة"); return; }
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
    $("chat-avatar").replaceChildren(grpAvatarNode(c));
  } else {
    const oid = ids[0];
    const blk = oid && (iBlocked.has(oid) || blockedMe.has(oid));
    $("chat-status").textContent = blk ? "محظور" : statusText(profiles[oid]);
    $("chat-avatar").replaceChildren(avatarNode(profiles[oid]));
  }
}
$("conv-menu").onclick = () => {
  const c = curConv(); if (!c) return;
  const pr = prefs[c.id] || {};
  const pin = el("button", { textContent: pr.pinned ? "إلغاء التثبيت" : "تثبيت المحادثة" });
  pin.onclick = async () => { closeModal(); await sb.rpc("set_pref", { cid: c.id, p_pinned: !pr.pinned }); await loadPrefs(); sortConvs(); renderConvs(); };
  const mute = el("button", { textContent: pr.muted ? "إلغاء الكتم" : "كتم الإشعارات" });
  mute.onclick = async () => { closeModal(); await sb.rpc("set_pref", { cid: c.id, p_muted: !pr.muted }); await loadPrefs(); renderConvs(); };
  const arch = el("button", { textContent: pr.archived ? "إلغاء الأرشفة" : "أرشفة المحادثة" });
  arch.onclick = async () => { closeModal(); await sb.rpc("set_pref", { cid: c.id, p_archived: !pr.archived }); await loadPrefs(); sortConvs(); renderConvs(); };
  const dis = el("button", { textContent: "رسائل مؤقتة" + (c.disappear_seconds ? " (" + disLabel(c.disappear_seconds) + ")" : "") });
  dis.onclick = () => showDisappear(c);
  const med = el("button", { textContent: "الوسائط والملفات" });
  med.onclick = () => showMedia(c);
  const sch = el("button", { textContent: "جدولة رسالة" });
  sch.onclick = () => showScheduler(c);
  const del = el("button", { className: "danger", textContent: "حذف المحادثة" });
  del.onclick = async () => {
    if (!del.dataset.armed) { del.dataset.armed = "1"; del.textContent = "تأكيد الحذف"; return; }
    del.disabled = true;
    await sb.rpc("hide_conversation", { cid: c.id });
    await loadPrefs(); closeModal();
    if (current === c.id) $("back").click();
    renderConvs();
  };
  openModal(el("h2", { className: "engrave", textContent: c.title }), el("div", { className: "sheet" }, med, pin, mute, arch, dis, sch, del, el("button", { textContent: "إغلاق", onclick: closeModal })));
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
  if (!data || !data.length) { ul.append(el("li", { textContent: "لا نتائج" })); return; }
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
  const isAdmin = c.created_by === me.id || (c.roles && c.roles[me.id] === "admin");
  const msg = el("p", { className: "err" });
  const ul = el("ul", { className: "list" });
  c.members.map((id) => profiles[id]).filter(Boolean).forEach((p) => {
    const isAdm = (c.roles && c.roles[p.id] === "admin") || c.created_by === p.id;
    const li = el("li", { className: "click" },
      avatarNode(p),
      el("span", { className: "grow" }, el("span", { className: "dot" + (isOnline(p) ? " on" : "") }), p.display_name + (p.id === me.id ? " (أنت)" : ""),
        el("small", { textContent: "@" + p.username + (isAdm ? " · أدمن" : "") + " · " + statusText(p) })));
    li.onclick = () => showProfile(p.id);
    if (isAdmin && p.id !== me.id && c.created_by !== p.id) {
      const rm = el("button", { className: "danger", textContent: "إزالة" });
      rm.onclick = async (e) => {
        e.stopPropagation();
        rm.disabled = true;
        const { error } = await sb.rpc("remove_from_group", { cid: c.id, uid: p.id });
        if (error) { msg.textContent = "تعذّرت الإزالة"; rm.disabled = false; return; }
        await loadConvs();
        const nc = convs.find((x) => x.id === c.id);
        if (nc) showGroupInfo(nc);
      };
      li.append(rm);
    }
    ul.append(li);
  });
  const parts = [
    el("div", { className: "center" }, grpAvatarNode(c, "big")),
    el("h2", { className: "engrave", textContent: c.name }),
    el("p", { className: "sub", textContent: c.about ? `${c.about} · ${c.members.length} أعضاء` : `${c.members.length} أعضاء` }), ul];
  if (isAdmin) {
    parts.push(el("div", { className: "row" },
      el("button", { textContent: "تعديل الاسم والوصف", onclick: () => showGroupEdit(c) }),
      el("button", { textContent: "تغيير صورة المجموعة", onclick: () => pickGroupAvatar(c) })));
    const cand = friends.filter((p) => !c.members.includes(p.id));
    parts.push(el("h3", { textContent: "إضافة أعضاء" }));
    const al = el("ul", { className: "list" });
    if (!cand.length) al.append(el("li", { textContent: "جميع أصدقائك موجودون في المجموعة" }));
    cand.forEach((p) => {
      const b = el("button", { className: "primary", textContent: "إضافة" });
      b.onclick = async () => {
        b.disabled = true;
        const { error } = await sb.rpc("add_to_group", { cid: c.id, uid: p.id });
        if (error) { msg.textContent = "تعذّرت إضافته"; b.disabled = false; return; }
        await loadConvs();
        const nc = convs.find((x) => x.id === c.id);
        if (nc) showGroupInfo(nc);
      };
      al.append(el("li", {}, el("span", {}, p.display_name, el("small", { textContent: "@" + p.username })), b));
    });
    parts.push(al);
  }
  parts.push(msg);
  const leave = el("button", { className: "danger", textContent: "مغادرة المجموعة" });
  let larm = false;
  leave.onclick = async () => {
    if (!larm) { larm = true; leave.textContent = "هل أنت متأكد؟ ستغادر المجموعة"; return; }
    leave.disabled = true;
    const { error } = await sb.from("members").delete().eq("conversation_id", c.id).eq("user_id", me.id);
    if (error) { msg.textContent = "لم تنجح العملية"; leave.disabled = false; return; }
    closeModal();
    if (current === c.id) $("back").onclick();
    await loadConvs();
  };
  parts.push(el("div", { className: "sheet" }, leave, el("button", { textContent: "إغلاق", onclick: closeModal })));
  openModal(...parts);
}
function showGroupEdit(c) {
  const name = el("input", { value: c.name || "", maxLength: 60, placeholder: "اسم المجموعة" });
  const about = el("textarea", { maxLength: 200, placeholder: "وصف المجموعة (اختياري)", rows: 3 });
  about.value = c.about || "";
  const err = el("p", { className: "err" });
  const save = el("button", { className: "primary", textContent: "حفظ" });
  save.onclick = async () => {
    save.disabled = true;
    const { error } = await sb.rpc("update_group", { cid: c.id, gname: name.value.trim(), gabout: about.value.trim() });
    if (error) { err.textContent = "تعذّر الحفظ"; save.disabled = false; return; }
    closeModal();
    await loadConvs();
    if (current === c.id) updateHeader(false);
  };
  openModal(el("h2", { className: "engrave", textContent: "تعديل المجموعة" }), name, about, err,
    el("div", { className: "row" }, el("button", { className: "ghost", textContent: "إلغاء", onclick: closeModal }), save));
}
function pickGroupAvatar(c) {
  const inp = el("input", { type: "file", accept: "image/jpeg,image/png,image/webp" });
  inp.style.display = "none";
  inp.onchange = async () => {
    const f = inp.files && inp.files[0]; inp.remove();
    if (!f) return;
    let blob;
    try { blob = await compressImage(f); }
    catch (ex) { alert(ex.message === "input_too_big" ? "الصورة كبيرة جدًا" : ex.message === "too_big" ? "تعذّر تصغير الصورة" : "هذا ليس ملف صورة"); return; }
    const path = `${me.id}/grp-${c.id}-${Date.now()}.jpg`;
    const up = await sb.storage.from("avatars").upload(path, blob, { contentType: "image/jpeg", upsert: true });
    if (up.error) { alert("تعذّر رفع الصورة"); return; }
    const { error } = await sb.rpc("set_group_avatar", { cid: c.id, path });
    if (error) { alert("تعذّر حفظ الصورة"); return; }
    closeModal();
    await loadConvs();
    if (current === c.id) updateHeader(false);
  };
  document.body.append(inp);
  inp.click();
}

async function openConv(id) {
  current = id;
  $("placeholder").classList.add("hidden");
  $("chat").classList.remove("hidden");
  $("app").classList.add("in-chat");
  const mn = $("main");
  mn.classList.remove("chat-flip"); void mn.offsetWidth; mn.classList.add("chat-flip");
  $("msgs").replaceChildren();
  $("typing").textContent = "";
  $("sticker-panel").classList.add("hidden");
  if (searchOn) $("search-btn").onclick();
  pauseAllMedia();
  cancelVoice();
  setReply(null);
  reacts = {};
  pollsCache = {}; votesCache = {};
  msgCache.clear();
  lastId = 0;
  otherRead = 0;
  otherDelivered = 0;
  const cached = rowsCache.get(id);
  if (cached && cached.length) {
    const box = $("msgs"); box.classList.add("restoring");
    cached.forEach((m) => msgCache.set(m.id, m));
    for (const m of cached) await addMsg(m, true);
    box.scrollTop = box.scrollHeight;
    requestAnimationFrame(() => box.classList.remove("restoring"));
  } else {
    $("msgs").append(skeleton());
  }
  renderConvs();
  updateHeader();
  joinTyping(id);
  await fetchMsgs();
  $("msg-input").value = drafts[id] || "";
}
$("back").onclick = () => {
  try { if (document.activeElement && document.activeElement.blur) document.activeElement.blur(); } catch {}
  pauseAllMedia();
  cancelVoice();
  const app = $("app");
  app.classList.add("chat-exit");
  setTimeout(() => app.classList.remove("in-chat", "chat-exit"), 200);
  current = null; leaveTyping(); renderConvs();
};

// ---------- messages ----------
const els = new Map();           // message id -> bubble element
const rowsCache = new Map();     // conversation id -> last fetched rows (instant reopen)
function skeleton() {
  const w = el("div", { className: "skelwrap" });
  [["l", 58], ["r", 40], ["l", 72], ["r", 52], ["l", 34]].forEach(([s, wd]) => w.append(el("i", { className: "sk " + s, style: "width:" + wd + "%" })));
  return w;
}
function pushRows(cid, rows) {
  const arr = rowsCache.get(cid) || [];
  rows.forEach((m) => { if (!arr.length || m.id > arr[arr.length - 1].id) arr.push(m); });
  while (arr.length > 80) arr.shift();
  rowsCache.set(cid, arr);
}
async function fetchMsgs(light) {
  if (!current) return;
  const cid = current;
  const { data } = await sb.from("messages").select("*").eq("conversation_id", cid).gt("id", lastId).order("id").limit(200);
  const sk = $("msgs").querySelector(".skelwrap"); if (sk && cid === current) sk.remove();
  if (cid !== current || !data) return;
  if (light === true && !data.length) return;
  pushRows(cid, data);
  await cacheProfiles(data.map((m) => m.sender_id).filter((id) => !profiles[id]));
  data.forEach((m) => msgCache.set(m.id, m));
  const missing = data.map((m) => m.reply_to).filter((id) => id && !msgCache.has(id));
  if (missing.length) {
    const { data: refs } = await sb.from("messages").select("*").in("id", missing);
    (refs || []).forEach((m) => msgCache.set(m.id, m));
  }
  const had = lastId > 0;
  for (const m of data) {
    await addMsg(m); clearTyping(m.sender_id);
    if (had && m.sender_id !== me.id && !(prefs[m.conversation_id] && prefs[m.conversation_id].muted)) blip();
  }
  if (light !== true) { await syncDeleted(cid); await syncEdits(cid); await syncReactions(cid); await syncPolls(cid); }
  await syncReads(cid);
  await syncDelivered(cid);
  markRead(cid);
  if (lastId) markDelivered(cid, lastId);
}
async function syncPolls(cid) {
  const { data: ps } = await sb.from("polls").select("*").eq("conversation_id", cid);
  const pm = {}; (ps || []).forEach((p) => (pm[p.message_id] = p.options));
  const { data: vs } = await sb.from("poll_votes").select("*");
  const vm = {}; (vs || []).forEach((v) => { if (pm[v.message_id]) (vm[v.message_id] ||= {})[v.user_id] = v.option_idx; });
  if (JSON.stringify(pm) === JSON.stringify(pollsCache) && JSON.stringify(vm) === JSON.stringify(votesCache)) return;
  pollsCache = pm; votesCache = vm;
  Object.keys(pm).forEach((id) => { const m = msgCache.get(Number(id)), old = els.get(Number(id)); if (m && old) { const nb = buildBubble(m); old.replaceWith(nb); els.set(m.id, nb); } });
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
async function syncDelivered(cid) {
  const c = curConv();
  if (!c || c.kind === "group") return;
  const { data } = await sb.from("deliveries").select("user_id,last_delivered_id").eq("conversation_id", cid);
  const o = (data || []).find((r) => r.user_id !== me.id);
  if (o) { otherDelivered = Number(o.last_delivered_id); updateTicks(); }
}
function updateTicks() {
  document.querySelectorAll("#msgs .tick").forEach((t) => {
    const id = Number(t.dataset.id);
    const seen = id <= otherRead;
    const dlv = !seen && id <= otherDelivered;
    const st = seen || dlv ? "2" : "1";
    if (t.dataset.st !== st) { t.dataset.st = st; t.innerHTML = st === "2" ? ICONS.check2 : ICONS.check; }
    t.classList.toggle("seen", seen);
    t.classList.toggle("dlv", dlv);
  });
}
async function markDelivered(cid, mid) {
  if (!mid || (lastDlv[cid] || 0) >= mid) return;
  lastDlv[cid] = mid;
  try { await sb.rpc("mark_delivered", { cid, mid }); } catch {}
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
// settings page re-renders itself on open; avatar changes trigger a refresh if it is visible

const snippet = (m) => (!m || m.deleted_at) ? "رسالة محذوفة" : m.kind === "sticker" ? "ملصق" : m.kind === "image" ? "صورة" + (m.body ? " " + m.body : "") : m.kind === "voice" ? "رسالة صوتية" : m.kind === "file" ? "ملف: " + (m.body || "").split(" · ")[0] : m.kind === "location" ? "موقع" : m.kind === "poll" ? "استطلاع: " + m.body : m.body;
const fmtSize = (b) => b > 1048576 ? (b / 1048576).toFixed(1) + " ميغابايت" : Math.max(1, Math.round(b / 1024)) + " كيلو";
const SVG_USERS = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="9" cy="8" r="3.5"/><path d="M2.5 20c0-3.6 2.9-6 6.5-6s6.5 2.4 6.5 6"/><path d="M16 5.2a3.5 3.5 0 0 1 0 5.6"/><path d="M18.5 14.6c1.9.8 3 2.4 3 4.4"/></svg>';
const SVG_PIN = '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M9 3h6v2l-1 1v4l3 3v1H7v-1l3-3V6L9 5V3z"/><rect x="11" y="14" width="2" height="7" rx="1"/></svg>';
const SVG_MUTE = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5" fill="currentColor" stroke="none"/><line x1="23" y1="9" x2="17" y2="15"/><line x1="17" y1="9" x2="23" y2="15"/></svg>';
const SVG_STAR = '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M12 3.6l2.5 5.2 5.7.8-4.1 4 1 5.7-5.1-2.7-5.1 2.7 1-5.7-4.1-4 5.7-.8z"/></svg>';
const SVG_DOC = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M14 2.5H6.5a2 2 0 0 0-2 2v15a2 2 0 0 0 2 2h11a2 2 0 0 0 2-2V7.5z"/><path d="M14 2.5v5h5.5"/><line x1="8.5" y1="12.5" x2="15.5" y2="12.5"/><line x1="8.5" y1="16" x2="13" y2="16"/></svg>';
const SVG_TIMER = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/></svg>';
const URL_SPLIT = /(https?:\/\/[^\s<>"']+)/g;
const URL_ONE = /^https?:\/\/[^\s<>"']+$/;
function richText(body, c) {
  const frag = document.createDocumentFragment();
  (body || "").split(URL_SPLIT).forEach((part) => {
    if (URL_ONE.test(part)) {
      const a = el("a", { className: "lnk", href: part, target: "_blank", rel: "noopener", textContent: part.length > 45 ? part.slice(0, 45) + "…" : part });
      a.onclick = (e) => e.stopPropagation();
      frag.append(a);
    } else if (part) {
      part.split(/(@[a-z0-9_]{2,})/gi).forEach((w) => {
        if (/^@[a-z0-9_]{2,}$/i.test(w) && c && c.kind === "group") frag.append(el("span", { className: "mention", textContent: w }));
        else if (w) frag.append(document.createTextNode(w));
      });
    }
  });
  return frag;
}
function pollNode(m) {
  const opts = pollsCache[m.id] || [];
  const votes = votesCache[m.id] || {};
  const counts = opts.map((_, i) => Object.values(votes).filter((v) => v === i).length);
  const total = Object.keys(votes).length;
  const box = el("div", { className: "poll", onclick: (e) => e.stopPropagation() }, el("b", { textContent: m.body }));
  opts.forEach((o, i) => {
    const my = votes[me.id] === i;
    const pct = total ? Math.round((counts[i] / total) * 100) : 0;
    const row = el("button", { className: "pollopt" + (my ? " my" : ""), type: "button" },
      el("span", { className: "pollbar", style: `width:${pct}%` }),
      el("span", { className: "polltxt", textContent: o }),
      el("span", { className: "pollnum", textContent: counts[i] ? String(counts[i]) : "" }));
    row.onclick = async () => { await sb.rpc("vote_poll", { mid: m.id, idx: i }); await syncPolls(current); };
    box.append(row);
  });
  box.append(el("small", { className: "pollmeta", textContent: total ? `${total} صوت` : "اضغط عالخيار للتصويت" }));
  return box;
}
function grpAvatar() { const s = el("span", { className: "avatar grp" }); s.innerHTML = SVG_USERS; return s; }
function grpAvatarNode(c, cls = "") {
  const node = el("span", { className: ("avatar grp " + cls).trim() });
  if (c && c.avatar_path) {
    const img = el("img", { alt: "" });
    signedUrl(c.avatar_path, "avatars").then((u) => { if (u) img.src = u; });
    node.append(img);
  } else node.innerHTML = SVG_USERS;
  return node;
}
const fmtSecs = (s) => Math.floor(s / 60) + ":" + String(s % 60).padStart(2, "0");
const segLabel = (g) => "\u2066" + fmtSecs(Math.max(0, Math.round(g.start / 1000))) + " - " + fmtSecs(Math.max(0, Math.round(g.end / 1000))) + "\u2069";   // isolate so the range never flips in RTL
let segPlayer = null;
async function playSegment(ref, seg, q) {
  const u = await signedUrl(ref.media_path, "media");
  if (!u) return;
  if (!segPlayer) { segPlayer = new Audio(); audios.add(segPlayer); }
  const a = segPlayer;
  try { a.pause(); } catch {}
  pauseAllMedia(a);
  a.src = u;
  if (q) {
    document.querySelectorAll(".quote.playing").forEach((x) => x !== q && x.classList.remove("playing"));
    q.classList.add("playing");
  }
  a.ontimeupdate = () => {
    if (a.currentTime * 1000 >= seg.end) {
      a.pause(); a.ontimeupdate = null;
      if (q) q.classList.remove("playing");
    }
  };
  const go = async () => { try { a.currentTime = seg.start / 1000; await a.play(); } catch {} };
  if (a.readyState >= 1) await go();
  else { a.addEventListener("loadedmetadata", go, { once: true }); a.addEventListener("error", () => { if (q) q.classList.remove("playing"); }, { once: true }); a.load(); }
}
function stickerImg(m) {
  const img = el("img", { alt: "ملصق" });
  signedUrl(m.sticker_path).then((u) => { img.src = u; });
  return img;
}
function picImg(m) {
  const img = el("img", { alt: "صورة", className: "pic" });
  signedUrl(m.media_path, "media").then((u) => { img.src = u; });
  img.onclick = (e) => { e.stopPropagation(); $("lightbox").querySelector("img").src = img.src; $("lightbox").classList.remove("hidden"); };
  return img;
}
const audios = new Set();
function pauseAllMedia(except) {
  audios.forEach((a) => { if (!a.isConnected) audios.delete(a); else if (a !== except && !a.paused) a.pause(); });
  document.querySelectorAll("#msgs video").forEach((v) => { if (v !== except && !v.paused) v.pause(); });
}
const VID_EXT = /\.(mp4|m4v|mov|webm|3gp|mkv|vid)$/i;   // uploads are stored as .vid so the storage mime check treats them as opaque bytes
const isVid = (p) => VID_EXT.test(p || "");
function videoNode(m) {
  const wrap = el("div", { className: "vwrap" });
  const v = el("video", { className: "pvid", preload: "metadata" });
  v.setAttribute("playsinline", "");
  v.setAttribute("webkit-playsinline", "");
  const loader = el("div", { className: "vload" },
    el("span", { className: "vring" }),
    el("span", { className: "vltxt", textContent: "جارٍ تحميل الفيديو…" }));
  const big = el("button", { className: "vbig", type: "button", title: "تشغيل" });
  big.innerHTML = ICONS.play;
  const playBtn = el("button", { className: "vbtn", type: "button", title: "تشغيل" });
  playBtn.innerHTML = ICONS.play;
  const muteBtn = el("button", { className: "vbtn", type: "button", title: "الصوت" });
  muteBtn.innerHTML = ICONS.vol;
  const time = el("span", { className: "vtime", textContent: "0:00 / 0:00" });
  const track = el("div", { className: "vtrack" }, el("i", { className: "vfill" }));
  const fill = track.firstChild;
  const bar = el("div", { className: "vbar" }, playBtn, track, time, muteBtn);
  let srcSet = false, wantPlay = false;
  const load = (full) => {
    if (!srcSet) {
      srcSet = true;
      v.preload = full ? "auto" : "metadata";
      signedUrl(m.media_path, "media").then((u) => { if (u) v.src = u + "#t=0.1"; });
    } else if (full) v.preload = "auto";
  };
  const paint = () => {
    const d = v.duration;
    const ok = d && isFinite(d) && d > 0;
    fill.style.width = ok ? Math.min(100, (v.currentTime / d) * 100) + "%" : "0%";
    time.textContent = fmtSecs(Math.floor(v.currentTime || 0)) + " / " + (ok ? fmtSecs(Math.floor(d)) : "0:00");
  };
  const icon = () => {
    const paused = v.paused || v.ended;
    playBtn.innerHTML = paused ? ICONS.play : ICONS.pause;
    wrap.classList.toggle("playing", !paused);
  };
  const start = () => {
    if (v.readyState >= 3) { v.play().catch(() => {}); return; }
    wantPlay = true;
    load(true);
    wrap.classList.remove("ready");
    loader.querySelector(".vltxt").textContent = "جارٍ تحميل الفيديو…";
  };
  const toggle = (e) => {
    if (e) { e.stopPropagation(); e.preventDefault(); }
    if (v.paused) start(); else v.pause();
  };
  big.onclick = toggle;
  playBtn.onclick = toggle;
  v.addEventListener("click", toggle);
  muteBtn.onclick = (e) => { e.stopPropagation(); v.muted = !v.muted; muteBtn.innerHTML = v.muted ? ICONS.muted : ICONS.vol; };
  const ready = () => {
    wrap.classList.add("ready");
    paint();
    if (wantPlay) { wantPlay = false; v.play().catch(() => {}); }
  };
  v.addEventListener("loadeddata", ready);
  v.addEventListener("canplay", ready);
  v.addEventListener("playing", () => { wrap.classList.add("ready"); icon(); });
  v.addEventListener("waiting", () => { if (!v.paused) { wrap.classList.remove("ready"); loader.querySelector(".vltxt").textContent = "جارٍ التحميل…"; } });
  v.addEventListener("timeupdate", paint);
  v.addEventListener("durationchange", paint);
  v.addEventListener("play", () => { pauseAllMedia(v); icon(); });
  v.addEventListener("pause", icon);
  v.addEventListener("ended", () => { icon(); paint(); });
  v.addEventListener("error", () => { loader.querySelector(".vltxt").textContent = "تعذّر تحميل الفيديو"; });
  const seek = (e) => {
    const d = v.duration;
    if (!d || !isFinite(d)) return;
    const r = track.getBoundingClientRect();
    v.currentTime = Math.max(0, Math.min(1, (e.clientX - r.left) / r.width)) * d;
    paint();
  };
  let drag = false;
  track.addEventListener("pointerdown", (e) => { e.stopPropagation(); drag = true; try { track.setPointerCapture(e.pointerId); } catch {} seek(e); });
  track.addEventListener("pointermove", (e) => { if (drag) seek(e); });
  track.addEventListener("pointerup", () => { drag = false; });
  track.addEventListener("pointercancel", () => { drag = false; });
  load(false);
  wrap.append(v, loader, big, bar);
  return wrap;
}
function voiceNode(m) {
  const secs = Math.max(0, parseInt(m.body) || 0);
  const a = el("audio", { preload: "none" });
  audios.add(a);
  const play = el("button", { className: "vplay", type: "button" }); play.innerHTML = ICONS.play;
  const bars = el("span", { className: "vbars" });
  const bi = [];
  let seed = ((Number(m.id) % 100000) * 2654435761) >>> 0;
  for (let i = 0; i < 26; i++) { seed = (seed * 1664525 + 1013904223) >>> 0; const b = el("i", { style: "height:" + (5 + (seed % 15)) + "px" }); bi.push(b); bars.append(b); }
  const dur = el("span", { className: "vdur", textContent: fmtSecs(secs) });
  const total = () => (isFinite(a.duration) && a.duration > 0 ? a.duration : secs);
  const paint = () => {
    const t = total();
    const n = t ? Math.round(Math.min(1, a.currentTime / t) * bi.length) : 0;
    bi.forEach((b, i) => b.classList.toggle("p", i < n));
    if (t && (a.currentTime > 0 || !a.paused)) dur.textContent = fmtSecs(Math.max(0, Math.round(t - a.currentTime)));
  };
  let ready = null;
  const ensure = () => ready || (ready = (async () => {
    const u = await signedUrl(m.media_path, "media");
    if (!u) { ready = null; return false; }
    a.preload = "metadata"; a.src = u;
    await new Promise((r) => { a.onloadedmetadata = r; a.onerror = r; setTimeout(r, 5000); });
    if (a.duration === Infinity) {   // MediaRecorder files have no duration until the end is probed
      await new Promise((r) => { a.ontimeupdate = () => { a.ontimeupdate = paint; a.currentTime = 0; r(); }; a.currentTime = 1e7; setTimeout(r, 1500); });
    }
    a.ontimeupdate = paint;
    return true;
  })());
  play.onclick = async (e) => {
    e.stopPropagation();
    if (!(await ensure())) return;
    if (a.paused) { pauseAllMedia(a); try { await a.play(); } catch {} } else a.pause();
  };
  a.onplay = () => { play.innerHTML = ICONS.pause; play.classList.add("on"); };
  a.onpause = () => { play.innerHTML = ICONS.play; play.classList.remove("on"); };
  a.onended = () => { play.innerHTML = ICONS.play; play.classList.remove("on"); a.currentTime = 0; paint(); dur.textContent = fmtSecs(secs); };
  a.ontimeupdate = paint;
  let drag = false;
  const seek = async (e) => {
    if (!(await ensure())) return;
    const r = bars.getBoundingClientRect();
    const f = Math.max(0, Math.min(1, (e.clientX - r.left) / r.width));
    const t = total();
    if (t) { a.currentTime = f * t; paint(); }
  };
  bars.addEventListener("pointerdown", (e) => { e.stopPropagation(); drag = true; try { bars.setPointerCapture(e.pointerId); } catch {} seek(e); });
  bars.addEventListener("pointermove", (e) => { if (drag) seek(e); });
  bars.addEventListener("pointerup", () => { drag = false; });
  bars.addEventListener("pointercancel", () => { drag = false; });
  return el("div", { className: "voiceb", onclick: (e) => e.stopPropagation() }, play, bars, dur, a);
}
function segPicker(m) {
  const bars = el("div", { className: "segtrack" });
  const bi = [];
  let seed = ((Number(m.id) % 100000) * 2654435761) >>> 0;
  for (let i = 0; i < 34; i++) { seed = (seed * 1664525 + 1013904223) >>> 0; const b = el("i", { style: "height:" + (6 + (seed % 26)) + "px" }); bi.push(b); bars.append(b); }
  const sel = el("div", { className: "segsel" });
  const hs = el("button", { className: "segh", type: "button", "aria-label": "بداية الجزء" });
  const he = el("button", { className: "segh", type: "button", "aria-label": "نهاية الجزء" });
  bars.append(sel, hs, he);
  const a = el("audio", { preload: "metadata" });
  let durMs = Math.max(1000, (parseInt(m.body) || 0) * 1000);
  let start = 0, end = durMs;
  const times = el("span", { className: "segtimes" });
  const paint = () => {
    const sp = (start / durMs) * 100, ep = (end / durMs) * 100;
    sel.style.left = sp + "%"; sel.style.width = Math.max(0, ep - sp) + "%";
    hs.style.left = sp + "%"; he.style.left = ep + "%";
    times.textContent = segLabel({ start, end });
  };
  const paintProgress = () => {
    const t = a.currentTime * 1000;
    bi.forEach((b, i) => b.classList.toggle("p", durMs ? (i / bi.length) * durMs <= t : false));
  };
  const drag = (which) => (e) => {
    const r = bars.getBoundingClientRect();
    const f = Math.max(0, Math.min(1, (e.clientX - r.left) / r.width));
    const ms = Math.round(f * durMs);
    if (which === "s") start = Math.max(0, Math.min(ms, end - 300));
    else end = Math.min(durMs, Math.max(ms, start + 300));
    paint();
  };
  const hook = (h, which) => {
    h.addEventListener("pointerdown", (e) => { e.preventDefault(); try { h.setPointerCapture(e.pointerId); } catch {} h.onpointermove = drag(which); });
    h.addEventListener("pointerup", () => { h.onpointermove = null; });
    h.addEventListener("pointercancel", () => { h.onpointermove = null; });
  };
  hook(hs, "s"); hook(he, "e");
  const playBtn = el("button", { className: "segplay", type: "button", "aria-label": "تشغيل الجزء المحدد" });
  playBtn.innerHTML = ICONS.play;
  playBtn.onclick = async () => {
    if (!a.paused) { a.pause(); return; }
    if (!a.src) return;
    pauseAllMedia(a);
    try { a.currentTime = start / 1000; } catch {}
    a.ontimeupdate = () => {
      paintProgress();
      if (a.currentTime * 1000 >= end) { a.pause(); a.ontimeupdate = null; try { a.currentTime = start / 1000; } catch {} }
    };
    try { await a.play(); } catch {}
  };
  a.onplay = () => (playBtn.innerHTML = ICONS.pause);
  a.onpause = () => (playBtn.innerHTML = ICONS.play);
  a.onended = () => (playBtn.innerHTML = ICONS.play);
  (async () => {
    const u = await signedUrl(m.media_path, "media");
    if (!u) return;
    a.src = u;
    await new Promise((r) => { a.onloadedmetadata = r; a.onerror = r; setTimeout(r, 6000); });
    if (a.duration === Infinity) {
      await new Promise((r) => { a.ontimeupdate = () => { a.ontimeupdate = paintProgress; a.currentTime = 0; r(); }; a.currentTime = 1e7; setTimeout(r, 1500); });
    }
    if (isFinite(a.duration) && a.duration > 0) { durMs = Math.round(a.duration * 1000); start = 0; end = durMs; paint(); }
  })();
  const ok = el("button", { className: "primary", type: "button", textContent: "متابعة" });
  ok.onclick = () => { try { a.pause(); } catch {} closeModal(); setReply(m, { start, end }); };
  const cancel = el("button", { type: "button", textContent: "إلغاء", onclick: () => { try { a.pause(); } catch {} closeModal(); } });
  paint();
  openModal(
    el("h3", { className: "segtitle", textContent: "رد على جزء مخصص" }),
    el("p", { className: "seghint", textContent: "اسحب المقبضين لتحديد البداية والنهاية" }),
    bars,
    el("div", { className: "segrow" }, playBtn, times),
    el("div", { className: "sheet" }, ok, cancel)
  );
}

function dlPlaceholder(label, make) {
  return el("button", { className: "dlph", type: "button", textContent: label, onclick: (e) => { e.stopPropagation(); e.currentTarget.replaceWith(make()); } });
}

function buildBubble(m) {
  const mine = m.sender_id === me.id;
  const c = curConv();
  const kind = m.deleted_at ? "deleted" : m.kind;
  const mentioned = (m.mentions || []).includes(me.id);
  const cls = "m" + (mine ? " mine" : "") + (mentioned ? " mentioned" : "") + (kind === "sticker" ? " stk" : (kind === "image" || (kind === "file" && isVid(m.media_path))) ? " img" : kind === "deleted" ? " deleted" : "");
  const bubble = el("div", { className: cls, id: "m-" + m.id });
  if (!mine && c && c.kind === "group") bubble.append(el("span", { className: "who" }, avatarNode(profiles[m.sender_id], "xs"), profiles[m.sender_id]?.display_name || "؟"));
  if (m.reply_to && kind !== "deleted") {
    const ref = msgCache.get(m.reply_to);
    const seg = (m.reply_start_ms != null && m.reply_end_ms != null) ? { start: m.reply_start_ms, end: m.reply_end_ms } : null;
    const q = el("div", { className: "quote" + (seg ? " segq" : "") }, el("b", { textContent: ref ? (ref.sender_id === me.id ? "أنت" : profiles[ref.sender_id]?.display_name || "؟") : "" }), el("span", { textContent: seg ? "رد على جزء مخصص " + segLabel(seg) : snippet(ref) }));
    q.onclick = (e) => {
      e.stopPropagation();
      if (seg && ref && ref.kind === "voice" && ref.media_path) { playSegment(ref, seg, q); return; }
      const t = $("m-" + m.reply_to);
      if (t) { t.scrollIntoView({ block: "center", behavior: "smooth" }); t.classList.add("flash"); setTimeout(() => t.classList.remove("flash"), 1200); }
    };
    bubble.append(q);
  }
  if (kind === "deleted") bubble.append(document.createTextNode("تم حذف هذه الرسالة"));
  else if (kind === "sticker") {
    bubble.append(dlOn("sticker") ? stickerImg(m) : dlPlaceholder("ملصق — اضغط للعرض", () => stickerImg(m)));
  } else if (kind === "image") {
    bubble.append(dlOn("image") ? picImg(m) : dlPlaceholder("صورة — اضغط للتحميل", () => picImg(m)));
    if (m.body) bubble.append(el("div", { textContent: m.body }));
  } else if (kind === "voice") {
    const secs = Math.max(0, parseInt(m.body) || 0);
    bubble.append(dlOn("voice") ? voiceNode(m) : dlPlaceholder("رسالة صوتية" + (secs ? ` (${fmtSecs(secs)})` : "") + " — اضغط للتحميل", () => voiceNode(m)));
  } else if (kind === "file" && isVid(m.media_path)) {
    bubble.append(dlOn("image") ? videoNode(m) : dlPlaceholder("فيديو — اضغط للتحميل", () => videoNode(m)));
  } else if (kind === "file") {
    const ico = el("i", { className: "fileico" }); ico.innerHTML = SVG_DOC;
    const card = el("button", { className: "filecard", type: "button" }, ico,
      el("span", { className: "grow" }, el("b", { textContent: (m.body || "").split(" · ")[0] || "ملف" }), el("small", { textContent: (m.body || "").split(" · ")[1] || "اضغط للفتح" })));
    card.onclick = async (e) => { e.stopPropagation(); const u = await signedUrl(m.media_path, "media"); if (u) window.open(u, "_blank"); };
    bubble.append(card);
  } else if (kind === "location") {
    const [lat, lon] = (m.body || "").split(",");
    const make = () => {
      const wrap = el("div", { className: "locwrap" });
      const ifr = el("iframe", { className: "locmap", loading: "lazy" });
      ifr.src = `https://www.openstreetmap.org/export/embed.html?bbox=${+lon - 0.005},${+lat - 0.003},${+lon + 0.005},${+lat + 0.003}&layer=mapnik&marker=${lat},${lon}`;
      const a = el("a", { className: "loclink", href: `https://www.openstreetmap.org/?mlat=${lat}&mlon=${lon}#map=16/${lat}/${lon}`, target: "_blank", rel: "noopener", textContent: "افتح بالخريطة" });
      a.onclick = (e) => e.stopPropagation();
      wrap.append(ifr, a);
      return wrap;
    };
    bubble.append(dlOn("location") ? make() : dlPlaceholder("موقع — اضغط للعرض", make));
  } else if (kind === "poll") {
    bubble.append(pollNode(m));
  } else {
    bubble.append(richText(m.body, c));
    if (m.link_preview) {
      const lp = m.link_preview;
      const card = el("a", { className: "lpcard", href: lp.url || "#", target: "_blank", rel: "noopener" },
        el("span", { className: "lpbody" }, el("b", { textContent: lp.title || lp.url || "" }), lp.desc ? el("small", { textContent: lp.desc }) : ""));
      if (lp.image) { const im = el("img", { className: "lpimg", alt: "" }); im.src = lp.image; card.prepend(im); }
      card.onclick = (e) => e.stopPropagation();
      bubble.append(card);
    }
  }
  const t = el("span", { className: "t", textContent: (m.edited_at ? "معدّلة · " : "") + fmt(m.created_at) });
  if (m.expires_at && kind !== "deleted") { const x = el("i", { className: "exp-ico" }); x.innerHTML = SVG_TIMER; t.prepend(x); }
  if (mine && c && c.kind !== "group" && kind !== "deleted") { const k = el("span", { className: "tick" }); k.innerHTML = ICONS.check; k.dataset.st = "1"; k.dataset.id = String(m.id); t.append(k); }
  if (stars.has(m.id) && kind !== "deleted") { const s = el("i", { className: "star-ico" }); s.innerHTML = SVG_STAR; t.prepend(s); }
  bubble.append(t);
  const rs = reacts[m.id];
  if (rs && kind !== "deleted") {
    const counts = {};
    Object.values(rs).forEach((e) => (counts[e] = (counts[e] || 0) + 1));
    bubble.classList.add("hasr");
    const row = el("div", { className: "reacts" });
    Object.entries(counts).forEach(([e, n]) => row.append(el("span", { className: "chip" + (rs[me.id] === e ? " mine" : ""), textContent: e + (n > 1 ? " " + n : "") })));
    bubble.append(row);
  }
  if (kind !== "deleted") attachGestures(bubble, m);
  return bubble;
}

async function addMsg(m, restoring) {
  if (m.id <= lastId) return;
  lastId = m.id;
  if (m.expires_at && new Date(m.expires_at).getTime() < Date.now()) return;   // expired disappearing message
  const box = $("msgs");
  const bubble = buildBubble(m);
  els.set(m.id, bubble);
  const near = box.scrollHeight - box.scrollTop - box.clientHeight < 160;
  box.append(bubble);
  if (sentSoundPending > 0 && m.sender_id === me.id) { sentSoundPending--; sendPop(); }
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
  if (m.kind === "voice" && m.media_path) btns.push(el("button", { textContent: "رد على جزء مخصص", onclick: () => { closeModal(); segPicker(m); } }));
  if (m.kind !== "poll") btns.push(el("button", { textContent: "إعادة توجيه", onclick: () => forwardPicker(m) }));
  btns.push(el("button", { textContent: stars.has(m.id) ? "إزالة النجمة" : "حفظ بنجمة", onclick: async () => {
    const on = !stars.has(m.id);
    closeModal();
    const { error } = await sb.rpc("star", { mid: m.id, on_flag: on });
    if (error) { alert("تعذّر الحفظ"); return; }
    if (on) stars.add(m.id); else stars.delete(m.id);
    const b = els.get(m.id), mm = msgCache.get(m.id);
    if (b && mm) { const nb = buildBubble(mm); b.replaceWith(nb); els.set(m.id, nb); }
  } }));
  if (m.kind === "image" || (m.kind === "file" && isVid(m.media_path))) btns.push(el("button", { textContent: "حفظ في الجهاز", onclick: async () => { closeModal(); await saveMedia(m); } }));
  if (m.kind === "text") btns.push(el("button", { textContent: "نسخ", onclick: async () => { try { await navigator.clipboard.writeText(m.body); } catch {} closeModal(); } }));
  if (mine && m.kind === "text") btns.push(el("button", { textContent: "تعديل", onclick: () => editMessage(m) }));
  if (mine) {
    const del = el("button", { className: "danger", textContent: "حذف للجميع" });
    let armed = false;
    del.onclick = async () => {
      if (!armed) { armed = true; del.textContent = "تأكيد الحذف؟ لا يمكن التراجع"; return; }
      del.disabled = true;
      const { data, error } = await sb.rpc("delete_message", { mid: m.id });
      if (error) { alert("تعذّر حذف الرسالة"); closeModal(); return; }
      if (data) await sb.storage.from("media").remove([data]);
      closeModal();
      await syncDeleted(current);
    };
    btns.push(del);
  }
  btns.push(el("button", { textContent: "إلغاء", onclick: closeModal }));
  openModal(emojiRow, el("div", { className: "quote" }, el("span", { textContent: snippet(m) })), el("div", { className: "sheet" }, ...btns));
}
function forwardPicker(m) {
  const ul = el("ul", { className: "list" });
  const targets = convs.filter((c) => c.id !== current);
  if (!targets.length) ul.append(el("li", { textContent: "لا توجد محادثة أخرى لإعادة التوجيه إليها" }));
  targets.forEach((c) => {
    const li = el("li", { className: "click" }, c.kind === "group" ? grpAvatarNode(c) : avatarNode(c.other), el("span", { className: "grow" }, el("b", { textContent: c.title })));
    li.onclick = async () => {
      li.style.opacity = ".5";
      const err = await forwardMsg(m, c.id);
      if (err) { alert("تعذّرت إعادة التوجيه"); li.style.opacity = ""; return; }
      closeModal();
      nav("chats");
      openConv(c.id);
    };
    ul.append(li);
  });
  openModal(el("h2", { className: "engrave", textContent: "إعادة توجيه إلى" }), ul, el("div", { className: "sheet" }, el("button", { textContent: "إلغاء", onclick: closeModal })));
}
async function forwardMsg(m, cid) {
  if (m.kind === "text") {
    const { error } = await sb.from("messages").insert({ conversation_id: cid, sender_id: me.id, body: m.body, kind: "text" });
    return error;
  }
  if (m.kind === "sticker") {
    const { error } = await sb.from("messages").insert({ conversation_id: cid, sender_id: me.id, body: "", kind: "sticker", sticker_path: m.sticker_path });
    return error;
  }
  if (m.kind === "location") {
    const { error } = await sb.from("messages").insert({ conversation_id: cid, sender_id: me.id, body: m.body, kind: "location" });
    return error;
  }
  if ((m.kind === "image" || m.kind === "voice" || m.kind === "file") && m.media_path) {
    const ext = m.media_path.split(".").pop();
    const np = `${cid}/${me.id}/${Date.now()}-${Math.random().toString(36).slice(2, 8)}.${ext}`;
    const cp = await sb.storage.from("media").copy(m.media_path, np);
    if (cp.error) return cp.error;
    const { error } = await sb.from("messages").insert({ conversation_id: cid, sender_id: me.id, body: m.kind === "voice" ? m.body : (m.body || ""), kind: m.kind, media_path: np });
    if (error) { await sb.storage.from("media").remove([np]); return error; }
    return null;
  }
  return new Error("unsupported");
}
const disLabel = (s) => s === 3600 ? "ساعة" : s === 86400 ? "24 ساعة" : s === 604800 ? "أسبوع" : "";
function showDisappear(c) {
  const mk = (label, secs) => el("button", { textContent: label, onclick: async () => {
    closeModal();
    const { error } = await sb.rpc("set_disappear", { cid: c.id, secs });
    if (!error) await loadConvs();
  } });
  openModal(el("h2", { className: "engrave", textContent: "رسائل مؤقتة" }),
    el("p", { className: "sub", textContent: "تُحذف الرسائل الجديدة للجميع بعد المدة التي تختارها." }),
    el("div", { className: "sheet" }, mk("متوقف", null), mk("بعد ساعة", 3600), mk("بعد 24 ساعة", 86400), mk("بعد أسبوع", 604800), el("button", { textContent: "إلغاء", onclick: closeModal })));
}
function showScheduler(c) {
  const ta = el("textarea", { rows: 3, maxLength: 4000, placeholder: "الرسالة التي تريد إرسالها" });
  const dt = el("input", { type: "datetime-local" });
  const err = el("p", { className: "err" });
  const list = el("ul", { className: "list" });
  const reload = async () => {
    list.replaceChildren();
    const { data } = await sb.from("scheduled_messages").select("*").eq("conversation_id", c.id).is("sent_at", null).order("send_at");
    if (!data || !data.length) { list.append(el("li", { textContent: "لا توجد رسائل مجدولة" })); return; }
    data.forEach((s) => {
      const del = el("button", { className: "danger", textContent: "إلغاء" });
      del.onclick = async () => { await sb.rpc("cancel_scheduled", { sid: s.id }); reload(); };
      list.append(el("li", {}, el("span", { className: "grow" }, el("span", { textContent: s.body.slice(0, 60) }), el("small", { textContent: new Date(s.send_at).toLocaleString("ar", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" }) })), del));
    });
  };
  const go = el("button", { className: "primary", textContent: "جدولة" });
  go.onclick = async () => {
    const body = ta.value.trim();
    const at = dt.value ? new Date(dt.value) : null;
    if (!body || !at) { err.textContent = "اكتب الرسالة وحدّد الوقت"; return; }
    if (at.getTime() < Date.now() + 60000) { err.textContent = "اختر وقتًا بعد دقيقة على الأقل"; return; }
    go.disabled = true;
    const { error } = await sb.rpc("schedule_message", { cid: c.id, body, at: at.toISOString() });
    if (error) { err.textContent = "تعذّر الحفظ"; go.disabled = false; return; }
    ta.value = ""; dt.value = ""; go.disabled = false;
    reload();
  };
  openModal(el("h2", { className: "engrave", textContent: "جدولة رسالة" }), ta, dt, err,
    el("div", { className: "row" }, el("button", { className: "ghost", textContent: "إغلاق", onclick: closeModal }), go),
    el("h3", { textContent: "المجدولة" }), list);
  reload();
}
async function showStarred() {
  const { data: st } = await sb.from("stars").select("*").order("created_at", { ascending: false }).limit(100);
  const ids = (st || []).map((r) => r.message_id);
  let msgs = [];
  if (ids.length) { const { data } = await sb.from("messages").select("*").in("id", ids); msgs = data || []; }
  const byId = {}; msgs.forEach((m) => (byId[m.id] = m));
  const ul = el("ul", { className: "list" });
  if (!st || !st.length) ul.append(el("li", { textContent: "لا توجد رسائل محفوظة. افتح أي رسالة واختر «حفظ بنجمة»." }));
  (st || []).forEach((r) => {
    const m = byId[r.message_id];
    if (!m) return;
    const c = convs.find((x) => x.id === r.conversation_id);
    const li = el("li", { className: "click" },
      el("span", { className: "grow" }, el("span", { textContent: snippet(m) }), el("small", { textContent: c ? c.title : "" })));
    li.onclick = () => { closeModal(); nav("chats"); openConv(r.conversation_id); };
    ul.append(li);
  });
  openModal(el("h2", { className: "engrave", textContent: "الرسائل المحفوظة" }), ul, el("div", { className: "sheet" }, el("button", { textContent: "إغلاق", onclick: closeModal })));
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
    if (error) { err.textContent = "تعذّر التعديل"; save.disabled = false; return; }
    closeModal();
    await syncEdits(current);
  };
  openModal(el("h2", { className: "engrave", textContent: "تعديل الرسالة" }), inp, err, el("div", { className: "row" }, el("button", { className: "ghost", textContent: "إلغاء", onclick: closeModal }), save));
  inp.focus();
}
function setReply(m, seg) {
  replyTo = m;
  replySeg = m && seg ? { start: seg.start, end: seg.end } : null;
  $("reply-bar").classList.toggle("hidden", !m);
  if (m) {
    $("reply-who").textContent = replySeg ? "رد على جزء مخصص" : "ردًا على " + (m.sender_id === me.id ? "نفسك" : profiles[m.sender_id]?.display_name || "");
    $("reply-text").textContent = replySeg ? segLabel(replySeg) : snippet(m);
    $("msg-input").focus();
  }
}
$("reply-cancel").onclick = () => setReply(null);
$("lightbox").onclick = () => { $("lightbox").classList.add("hidden"); $("lightbox").querySelector("img").src = ""; };

const OUTBOX_KEY = "chatra_outbox_v1";
const outbox = () => { try { return JSON.parse(localStorage.getItem(OUTBOX_KEY)) || []; } catch { return []; } };
const saveOutbox = (o) => { try { localStorage.setItem(OUTBOX_KEY, JSON.stringify(o)); } catch {} };
async function flushOutbox() {
  const o = outbox();
  if (!o.length || !me || !navigator.onLine) return;
  const left = [];
  let sent = 0;
  for (let i = 0; i < o.length; i++) {
    const it = o[i];
    const row = { conversation_id: it.cid, sender_id: me.id, reply_to: null, body: it.body, kind: "text" };
    if (it.mentions && it.mentions.length) row.mentions = it.mentions;
    const { error } = await sb.from("messages").insert(row);
    if (error) {
      it.n = (it.n || 0) + 1;
      if (it.n < 5) left.push(it);
      left.push(...o.slice(i + 1));
      break;
    }
    sent++;
  }
  saveOutbox(left);
  if (sent) { if (current) fetchMsgs(); refreshSummary(); }
}
window.addEventListener("online", () => { flushOutbox(); });
setInterval(flushOutbox, 25000);
async function insertMessage(fields) {
  const row = { conversation_id: current, sender_id: me.id, reply_to: replyTo ? replyTo.id : null, ...fields };
  if (replyTo && replySeg) { row.reply_start_ms = replySeg.start; row.reply_end_ms = replySeg.end; }
  sentSoundPending++;
  const { error } = await sb.from("messages").insert(row);
  if (error) {
    sentSoundPending = Math.max(0, sentSoundPending - 1);
    if (fields.kind === "text") {
      const o = outbox();
      o.push({ cid: row.conversation_id, body: fields.body, mentions: fields.mentions || null, t: Date.now() });
      saveOutbox(o);
      toast("تعذّر الإرسال. ستُعاد المحاولة تلقائيًا");
      return true;
    }
    alert("تعذّر إرسال الرسالة"); return false;
  }
  if (current) { delete drafts[current]; saveDrafts(); }
  setReply(null);
  await fetchMsgs(true);
  refreshSummary();
  return true;
}
// keep the newest message above the composer when the keyboard shows up
(function keyboardScroll() {
  const nearBottom = () => {
    const box = $("msgs");
    if (!box) return false;
    return box.scrollHeight - box.scrollTop - box.clientHeight < 220;
  };
  const settle = () => {
    const box = $("msgs");
    if (!box || !nearBottom()) return;
    requestAnimationFrame(() => { box.scrollTop = box.scrollHeight; });
    setTimeout(() => { box.scrollTop = box.scrollHeight; }, 180);
  };
  const inp = $("msg-input");
  if (inp) inp.addEventListener("focus", () => setTimeout(settle, 220));
  if (window.visualViewport) window.visualViewport.addEventListener("resize", settle);
  window.addEventListener("resize", settle);
  window.addEventListener("orientationchange", () => setTimeout(settle, 350));
})();
$("send-btn").addEventListener("pointerdown", (e) => e.preventDefault());   // keep the keyboard open
$("send-form").onsubmit = async (e) => {
  e.preventDefault();
  const body = $("msg-input").value.trim();
  if (!body || !current) return;
  $("msg-input").value = "";
  $("msg-input").focus();
  closeMention();
  const fields = { body, kind: "text" };
  const mts = mentionsIn(body, curConv());
  if (mts.length) fields.mentions = mts;
  if (!navigator.onLine) {
    const o = outbox();
    o.push({ cid: current, body, mentions: mts.length ? mts : null, t: Date.now() });
    saveOutbox(o);
    toast("لا يوجد اتصال. ستُرسل الرسالة عند عودة الاتصال");
    return;
  }
  const lp = await fetchPreview(body);
  if (lp) fields.link_preview = lp;
  if (!(await insertMessage(fields))) { $("msg-input").value = body; }
};
function mentionsIn(body, c) {
  if (!c || c.kind !== "group") return [];
  const ids = [];
  c.members.filter((id) => id !== me.id).forEach((id) => {
    const p = profiles[id];
    if (p && body.includes("@" + p.username)) ids.push(id);
  });
  return ids;
}
async function fetchPreview(body) {
  const m = body.match(/https?:\/\/[^\s<>"']+/);
  if (!m) return null;
  try {
    const ctl = new AbortController();
    const t = setTimeout(() => ctl.abort(), 3500);
    const r = await fetch("https://api.microlink.io?url=" + encodeURIComponent(m[0]), { signal: ctl.signal });
    clearTimeout(t);
    const j = await r.json();
    const d = j && j.data;
    if (!d || (!d.title && !d.description)) return null;
    return { url: m[0], title: (d.title || "").slice(0, 140), desc: (d.description || "").slice(0, 200), image: d.image && d.image.url ? d.image.url : "" };
  } catch { return null; }
}

// ---------- attach: image / file / location / poll ----------
$("attach-btn").onclick = () => {
  if (!current) return;
  openModal(el("h2", { className: "engrave", textContent: "إرفاق" }), el("div", { className: "sheet" },
    el("button", { textContent: "صورة أو فيديو", onclick: () => { closeModal(); $("img-file").click(); } }),
    el("button", { textContent: "ملف (PDF ومستندات)", onclick: () => { closeModal(); $("doc-file").click(); } }),
    el("button", { textContent: "موقعي الحالي", onclick: () => { closeModal(); sendLocation(); } }),
    el("button", { textContent: "استطلاع", onclick: () => { closeModal(); showPollMaker(); } }),
    el("button", { textContent: "إلغاء", onclick: closeModal })));
};
$("doc-file").onchange = async (e) => {
  const file = e.target.files[0];
  e.target.value = "";
  if (!file || !current) return;
  if (file.size > 20 * 1024 * 1024) { alert("الملف أكبر من 20 ميغابايت"); return; }
  const ext = ((file.name.split(".").pop() || "bin").toLowerCase()).replace(/[^a-z0-9]/g, "").slice(0, 10) || "bin";
  const path = mediaPath(ext);
  const up = await sb.storage.from("media").upload(path, file, { contentType: file.type || "application/octet-stream" });
  if (up.error) { alert("تعذّر رفع الملف"); return; }
  const ok = await insertMessage({ kind: "file", media_path: path, body: `${file.name} · ${fmtSize(file.size)}` });
  if (!ok) await sb.storage.from("media").remove([path]);
};
function sendLocation() {
  if (!navigator.geolocation) { alert("المتصفح لا يدعم تحديد الموقع"); return; }
  const note = el("p", { className: "sub", textContent: "جارٍ تحديد موقعك…" });
  openModal(el("h2", { className: "engrave", textContent: "مشاركة الموقع" }), note);
  navigator.geolocation.getCurrentPosition(async (pos) => {
    closeModal();
    await insertMessage({ kind: "location", body: pos.coords.latitude.toFixed(6) + "," + pos.coords.longitude.toFixed(6) });
  }, () => { note.textContent = "تعذّر تحديد الموقع. تأكد من منح الإذن."; }, { enableHighAccuracy: true, timeout: 15000 });
}
function showPollMaker() {
  const q = el("input", { placeholder: "السؤال", maxLength: 500 });
  const optsWrap = el("div", { className: "col" });
  const mkOpt = () => optsWrap.append(el("input", { placeholder: "خيار", maxLength: 100 }));
  mkOpt(); mkOpt();
  const err = el("p", { className: "err" });
  const create = el("button", { className: "primary", textContent: "إنشاء الاستطلاع" });
  create.onclick = async () => {
    const question = q.value.trim();
    const options = [...optsWrap.children].map((i) => i.value.trim()).filter(Boolean);
    if (!question || options.length < 2) { err.textContent = "اكتب سؤالًا وخيارين على الأقل"; return; }
    create.disabled = true;
    const { error } = await sb.rpc("create_poll", { cid: current, question, options });
    if (error) { err.textContent = "تعذّر إنشاء الاستطلاع"; create.disabled = false; return; }
    closeModal();
    await fetchMsgs();
  };
  openModal(el("h2", { className: "engrave", textContent: "استطلاع جديد" }), q, optsWrap,
    el("button", { textContent: "+ خيار", onclick: () => { if (optsWrap.children.length < 10) mkOpt(); } }), err,
    el("div", { className: "row" }, el("button", { className: "ghost", textContent: "إلغاء", onclick: closeModal }), create));
}

// ---------- @ mentions (groups) ----------
let mentionBox = null;
function closeMention() { if (mentionBox) { mentionBox.remove(); mentionBox = null; } }
function showMention(cand) {
  closeMention();
  mentionBox = el("div", { className: "mentionbox" });
  cand.forEach((p) => {
    const b = el("button", { type: "button" }, avatarNode(p, "xs"), el("span", { textContent: p.display_name }), el("small", { textContent: "@" + p.username }));
    b.onclick = () => {
      const inp = $("msg-input");
      inp.value = inp.value.replace(/@([a-z0-9_]*)$/i, "@" + p.username + " ");
      closeMention();
      inp.focus();
      inp.dispatchEvent(new Event("input"));
    };
    mentionBox.append(b);
  });
  $("send-form").append(mentionBox);
}
$("msg-input").addEventListener("input", () => {
  const c = curConv();
  if (!c || c.kind !== "group") return closeMention();
  const mtc = $("msg-input").value.match(/@([a-z0-9_]*)$/i);
  if (!mtc) return closeMention();
  const q = mtc[1].toLowerCase();
  const cand = c.members.filter((id) => id !== me.id).map((id) => profiles[id]).filter(Boolean)
    .filter((p) => p.username.toLowerCase().startsWith(q)).slice(0, 5);
  if (!cand.length) return closeMention();
  showMention(cand);
});

// ---------- native FCM push (Android APK; no-op on web) ----------
let fcmToken = null;
const DEV = () => (window.Capacitor && Capacitor.Plugins && Capacitor.Plugins.ChatraDevice) || null;
function replyKey() {
  let k = null;
  try { k = localStorage.getItem("reply_key"); } catch {}
  if (!k) {
    k = (self.crypto && crypto.randomUUID ? crypto.randomUUID().replace(/-/g, "") : String(Date.now())) + Math.random().toString(36).slice(2, 12);
    try { localStorage.setItem("reply_key", k); } catch {}
  }
  return k;
}
async function saveDevice(token) {
  if (!me || !token) return false;
  const key = replyKey();
  const row = { user_id: me.id, token, platform: "android", reply_key: key, updated_at: new Date().toISOString() };
  try {
    const r = await sb.from("push_tokens").upsert(row);
    if (r.error) {
      await sb.from("push_tokens").delete().eq("token", token);
      await sb.from("push_tokens").insert(row);
    }
  } catch (e) { return false; }
  fcmToken = token;
  const D = DEV();
  if (D) { try { await D.setDevice({ token, key }); } catch {} }
  return true;
}
async function syncToken() {
  const D = DEV();
  if (!D) return;
  try { const p = await D.getDevice(); if (p && p.token) fcmToken = p.token; } catch {}
  try { const t = await D.token(); if (t && t.token) await saveDevice(t.token); } catch {}
}
async function registerPush() {
  try {
    const D = DEV();
    if (!D) return;
    if (IN_APP) setTimeout(() => askBattery(), 6000);
    const L = LN();
    if (L) {
      try {
        let p = await L.checkPermissions();
        if (p.display !== "granted") await L.requestPermissions();
      } catch {}
    }
    const openPending = async () => { try { const r = await D.pendingCid(); if (r && r.cid) openConv(r.cid); } catch {} };
    const AP = window.Capacitor && Capacitor.Plugins && Capacitor.Plugins.App;
    if (AP && AP.addListener) AP.addListener("resume", async () => { await syncToken(); await openPending(); });
    await syncToken();
    await openPending();
  } catch (e) { /* web or plugin missing */ }
}


// ---------- keyboard: lighten the page while typing ----------
(function kbWatch() {
  let t = 0;
  const on = () => { clearTimeout(t); document.body.classList.add("kb"); };
  const off = () => { clearTimeout(t); t = setTimeout(() => document.body.classList.remove("kb"), 400); };
  document.addEventListener("focusin", (e) => { if (e.target && e.target.matches && e.target.matches("input,textarea")) on(); });
  document.addEventListener("focusout", off);
  setInterval(() => { const a = document.activeElement; if (document.body.classList.contains("kb") && !(a && a.matches && a.matches("input,textarea"))) document.body.classList.remove("kb"); }, 800);
})();

// ---------- Android back button ----------
(function backButton() {
  const AP = window.Capacitor && Capacitor.Plugins && Capacitor.Plugins.App;
  if (!AP || !AP.addListener) return;
  AP.addListener("backButton", () => {
    const sv = document.querySelector(".sv-overlay");
    if (sv) { sv.remove(); return; }
    const lb = $("lightbox");
    if (lb && !lb.classList.contains("hidden")) { lb.classList.add("hidden"); return; }
    if (!$("modal").classList.contains("hidden")) { closeModal(); return; }
    if (qrBox) { closeQR(); return; }
    const sp = $("sticker-panel");
    if (sp && !sp.classList.contains("hidden")) { sp.classList.add("hidden"); return; }
    if (current && searchOn) { $("search-btn").onclick(); return; }
    if ($("app").classList.contains("in-chat") && current) { $("back").onclick(); return; }
    const pc = $("pane-chats");
    if (pc && pc.classList.contains("hidden")) { nav("chats"); return; }
    if (AP.exitApp) AP.exitApp();
  });
})();

// ---------- background-work permission (battery optimisation) ----------
const BAT = () => (window.Capacitor && Capacitor.Plugins && Capacitor.Plugins.Battery) || null;
async function askBattery() {
  const B = BAT(); if (!B) return;
  try {
    const s = await B.status();
    if (s.ignoring || localStorage.getItem("bat_asked")) return;
    localStorage.setItem("bat_asked", "1");
    openModal(el("h2", { className: "engrave", textContent: "الإشعارات في الخلفية" }),
      el("p", { className: "sub", textContent: "كي تصلك الرسائل والتطبيق مغلق، اسمح للتطبيق بالعمل في الخلفية دون تقييد البطارية. ستظهر لك نافذة من النظام، اختر «السماح»." }),
      el("div", { className: "sheet" },
        el("button", { className: "primary", textContent: "متابعة", onclick: () => { closeModal(); B.request().catch(() => {}); } }),
        el("button", { textContent: "لاحقًا", onclick: closeModal })));
  } catch {}
}
function addBatteryControls(card) {
  const B = BAT(); if (!B) return;
  const msg = el("small", { className: "sub" });
  const b1 = el("button", { textContent: "السماح" });
  const b2 = el("button", { textContent: "إعدادات التطبيق" });
  const sync = async () => {
    try {
      const s = await B.status();
      b1.disabled = !!s.ignoring;
      b1.textContent = s.ignoring ? "مسموح" : "السماح";
      msg.textContent = s.ignoring ? "التطبيق مستثنى من تقييد البطارية، فتصلك الإشعارات في الخلفية." : "غير مسموح بعد. بدونه قد يوقف النظام التطبيق فلا تصلك الإشعارات.";
    } catch { msg.textContent = ""; }
  };
  b1.onclick = async () => { try { await B.request(); } catch {} setTimeout(sync, 1500); };
  b2.onclick = () => { B.appSettings().catch(() => {}); };
  document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible") sync(); });
  sync();
  card.append(el("div", { className: "srow" }, el("div", { className: "grow" }, el("b", { textContent: "العمل في الخلفية" }), msg), el("div", { className: "col" }, b1, b2)));
}

// ---------- toast ----------
let toastT = null;
function toast(msg) {
  let t = $("toast");
  if (!t) { t = el("div", { id: "toast" }); document.body.append(t); }
  t.textContent = msg; t.classList.add("show");
  clearTimeout(toastT); toastT = setTimeout(() => t.classList.remove("show"), 1900);
}
$("call-btn").onclick = () => toast("المكالمات الصوتية قريبًا");
$("video-btn").onclick = () => toast("مكالمات الفيديو قريبًا");

// ---------- gestures: tap = nothing special, swipe = reply, long-press = quick reactions ----------
let qrBox = null;
function closeQR() { if (qrBox) { qrBox.remove(); qrBox = null; } }
document.addEventListener("pointerdown", (e) => { if (qrBox && !qrBox.contains(e.target)) closeQR(); }, true);
function quickReact(bubble, m) {
  closeQR();
  const mm = msgCache.get(m.id) || m;
  const mineReact = reacts[mm.id]?.[me.id];
  qrBox = el("div", { className: "qr" });
  ["👍", "❤️", "😂", "😮", "😢", "🙏"].forEach((e) => qrBox.append(el("button", { className: "emo" + (mineReact === e ? " sel" : ""), type: "button", textContent: e, onclick: async () => {
    closeQR();
    await sb.rpc("react", { mid: mm.id, e: mineReact === e ? null : e });
    await syncReactions(current);
  } })));
  qrBox.append(el("button", { className: "more", type: "button", textContent: "⋯", title: "المزيد", onclick: () => { closeQR(); messageMenu(mm); } }));
  document.body.append(qrBox);
  const r = bubble.getBoundingClientRect();
  const w = qrBox.offsetWidth;
  qrBox.style.top = Math.max(8, r.top - 54) + "px";
  qrBox.style.left = Math.min(Math.max(8, r.left + r.width / 2 - w / 2), innerWidth - w - 8) + "px";
  if (navigator.vibrate) try { navigator.vibrate(15); } catch {}
}
function attachGestures(bubble, m) {
  let sx = 0, sy = 0, dx = 0, timer = null, down = false, moved = false, lp = false, hit = false, ico = null;
  const clear = () => { clearTimeout(timer); timer = null; };
  const reset = () => { bubble.style.transition = ""; bubble.style.transform = ""; if (ico) { const i = ico; ico = null; setTimeout(() => i.remove(), 180); i.style.opacity = "0"; } };
  bubble.addEventListener("pointerdown", (e) => {
    if (e.button > 0 || e.target.closest("a,button,audio,video,iframe,input,.vbars")) return;
    down = true; moved = false; lp = false; hit = false; sx = e.clientX; sy = e.clientY; dx = 0;
    clear(); timer = setTimeout(() => { if (!moved) { lp = true; quickReact(bubble, m); } }, 450);
  });
  bubble.addEventListener("pointermove", (e) => {
    if (!down) return;
    const ddx = e.clientX - sx, ddy = e.clientY - sy;
    if (!moved) {
      if (Math.abs(ddy) > 10 && Math.abs(ddy) >= Math.abs(ddx)) { clear(); down = false; return; }
      if (ddx < -8 && -ddx > Math.abs(ddy)) { moved = true; clear(); }       // one direction only: swipe toward the left
      else return;
    }
    dx = Math.max(-90, Math.min(0, ddx));
    bubble.style.transition = "none"; bubble.style.transform = `translate3d(${dx}px,0,0)`;
    if (!ico) { ico = el("span", { className: "swico" }); ico.innerHTML = ICONS.reply; bubble.append(ico); }
    const p = Math.min(1, -dx / 44);
    ico.style.opacity = String(p); ico.style.transform = `scale(${0.6 + 0.4 * p})`;
    const h = -dx >= 44;
    if (h !== hit) { hit = h; ico.classList.toggle("hit", h); if (h && navigator.vibrate) try { navigator.vibrate(12); } catch {} }
  });
  const end = () => {
    clear();
    if (!down) return; down = false;
    const fire = moved && hit;
    reset();
    if (fire) setReply(msgCache.get(m.id) || m);
  };
  bubble.addEventListener("pointerup", end);
  bubble.addEventListener("pointercancel", () => { clear(); down = false; reset(); });
  bubble.addEventListener("contextmenu", (e) => { e.preventDefault(); if (!lp) quickReact(bubble, m); });
  bubble.addEventListener("click", (e) => { if (e.detail === 2) messageMenu(msgCache.get(m.id) || m); });
}

// ---------- media archive ----------
async function showMedia(c) {
  const grid = el("div", { className: "mgrid" });
  const files = el("ul", { className: "list" });
  const tabs = el("div", { className: "seg" });
  const bI = el("button", { className: "active", textContent: "الصور", type: "button" });
  const bF = el("button", { textContent: "الملفات", type: "button" });
  tabs.append(bI, bF);
  bI.onclick = () => { bI.classList.add("active"); bF.classList.remove("active"); grid.classList.remove("hidden"); files.classList.add("hidden"); };
  bF.onclick = () => { bF.classList.add("active"); bI.classList.remove("active"); files.classList.remove("hidden"); grid.classList.add("hidden"); };
  files.classList.add("hidden");
  openModal(el("h2", { className: "engrave", textContent: "الوسائط والملفات" }), tabs, grid, files, el("button", { textContent: "إغلاق", onclick: closeModal }));
  const { data } = await sb.from("messages").select("id,kind,media_path,body").eq("conversation_id", c.id).in("kind", ["image", "file"]).is("deleted_at", null).order("id", { ascending: false }).limit(200);
  const imgs = (data || []).filter((m) => m.kind === "image" && m.media_path), docs = (data || []).filter((m) => m.kind === "file" && m.media_path);
  if (!imgs.length) grid.append(el("p", { className: "empty", textContent: "لا توجد صور" }));
  imgs.forEach((m) => { const img = el("img", { className: "mthumb", alt: "صورة", loading: "lazy" }); signedUrl(m.media_path, "media").then((u) => { img.src = u; }); img.onclick = () => { $("lightbox").querySelector("img").src = img.src; $("lightbox").classList.remove("hidden"); }; grid.append(img); });
  if (!docs.length) files.append(el("li", { textContent: "لا توجد ملفات" }));
  docs.forEach((m) => { const ico = el("i", { className: "fileico" }); ico.innerHTML = SVG_DOC; const li = el("li", { className: "click" }, ico, el("span", { className: "grow" }, el("span", { textContent: (m.body || "").split(" · ")[0] || "ملف" }), el("small", { textContent: (m.body || "").split(" · ")[1] || "" }))); li.onclick = async () => { const u = await signedUrl(m.media_path, "media"); if (u) window.open(u, "_blank"); }; files.append(li); });
}

// ---------- images ----------
function mediaPath(ext) { return `${current}/${me.id}/${Date.now()}-${Math.random().toString(36).slice(2, 8)}.${ext}`; }
function blobToB64(blob) {
  return new Promise((ok, no) => { const r = new FileReader(); r.onload = () => ok(String(r.result).split(",")[1] || ""); r.onerror = no; r.readAsDataURL(blob); });
}
function nativeVideoTool() {
  const C = window.Capacitor;
  if (!C || !C.isNativePlatform || !C.isNativePlatform()) return null;
  const FS = C.Plugins && C.Plugins.Filesystem, VC = C.Plugins && C.Plugins.VideoCompress;
  return FS && VC ? { FS, VC } : null;
}
async function nativeCompressVideo(file, onProgress) {
  const t = nativeVideoTool();
  if (!t) return null;
  const { FS, VC } = t;
  const tag = Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
  const ext = (file.name && file.name.includes(".")) ? file.name.split(".").pop() : "mp4";
  const inName = "vcin-" + tag + "." + ext, outName = "vcout-" + tag + ".mp4";
  let handle = null;
  try {
    await FS.writeFile({ path: inName, data: await blobToB64(file), directory: "CACHE", recursive: true });
    const inUri = (await FS.getUri({ path: inName, directory: "CACHE" })).uri;
    const outUri = (await FS.getUri({ path: outName, directory: "CACHE" })).uri.replace(/^file:\/\//, "");
    try { handle = await VC.addListener("progress", (e) => { if (onProgress) onProgress(Math.max(0, Math.min(1, (e && e.pct) || 0))); }); } catch {}
    const res = await VC.compress({ inputPath: inUri, outputPath: outUri, maxHeight: 720, bitrate: 1500000 });
    const out = await FS.readFile({ path: outName, directory: "CACHE" });
    const bin = atob(out.data || "");
    const buf = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) buf[i] = bin.charCodeAt(i);
    return { blob: new Blob([buf], { type: "video/mp4" }), ms: (res && res.ms) || 0 };
  } finally {
    if (handle) { try { handle.remove(); } catch {} }
    try { await FS.deleteFile({ path: inName, directory: "CACHE" }); } catch {}
    try { await FS.deleteFile({ path: outName, directory: "CACHE" }); } catch {}
  }
}
function pendingMsg(kind, url, onCancel) {
  const box = $("msgs");
  const wrap = el("div", { className: "m mine pending" + (kind === "video" ? " img" : "") });
  let media;
  if (kind === "video") {
    media = el("video", { className: "pvid", src: url, preload: "metadata" });
    media.setAttribute("playsinline", "");
    media.muted = true;
  } else media = el("img", { className: "pic", src: url, alt: "صورة" });
  const txt = el("span", { className: "ptxt", textContent: kind === "video" ? "جارٍ تجهيز الفيديو…" : "جارٍ تجهيز الصورة…" });
  const status = el("div", { className: "pstat" }, el("span", { className: "pspin" }), txt);
  const bar = el("div", { className: "pbar" }, el("i", { className: "pfill" }));
  const fill = bar.firstChild;
  const cancel = el("button", { className: "pcancel", type: "button", title: "إلغاء" });
  cancel.innerHTML = ICONS.x;
  cancel.onclick = (e) => { e.stopPropagation(); if (onCancel) onCancel(); };
  wrap.append(media, status, bar, cancel);
  box.append(wrap);
  box.scrollTop = box.scrollHeight;
  return {
    node: wrap,
    set(text, pct) {
      txt.textContent = text;
      if (typeof pct === "number" && isFinite(pct)) { wrap.classList.remove("indet"); fill.style.width = Math.round(Math.max(0, Math.min(1, pct)) * 100) + "%"; }
      else { wrap.classList.add("indet"); fill.style.width = "40%"; }
    },
    remove() { wrap.remove(); },
  };
}
async function sendVideo(file) {
  if (!current) return;
  const native = !!nativeVideoTool();
  if (!native && file.size > 20 * 1024 * 1024) { alert("الفيديو أكبر من 20 ميغابايت. اختر مقطعًا أقصر أو أقل حجمًا."); return; }
  if (native && file.size > 150 * 1024 * 1024) { alert("الفيديو أكبر من 150 ميغابايت. اختر مقطعًا أقصر."); return; }
  const cid = current;
  const rt = replyTo ? replyTo.id : null;
  const rseg = replyTo && replySeg ? { start: replySeg.start, end: replySeg.end } : null;
  const url = URL.createObjectURL(file);
  let cancelled = false;
  const pend = pendingMsg("video", url, () => {
    cancelled = true;
    const t = nativeVideoTool();
    if (t) { try { t.VC.cancel({}); } catch {} }
    pend.remove();
    URL.revokeObjectURL(url);
  });
  (async () => {
    let blob = file, name = file.name || "فيديو", note = "";
    if (native && file.size > 4 * 1024 * 1024) {
      pend.set("جارٍ ضغط الفيديو… 0%", 0);
      try {
        const r = await nativeCompressVideo(file, (p) => { if (!cancelled) pend.set("جارٍ ضغط الفيديو… " + Math.round(p * 100) + "%", p); });
        if (r && r.blob && r.blob.size > 0 && r.blob.size < file.size) {
          blob = r.blob;
          name = (file.name || "فيديو").replace(/\.[^.]+$/, "") + ".mp4";
        } else note = "تعذّر تصغير الحجم · رُفع الأصل";
      } catch { note = "تعذّر ضغط الفيديو · رُفع الأصل"; }
    }
    if (cancelled) return;
    if (blob.size > 20 * 1024 * 1024) {
      pend.remove(); URL.revokeObjectURL(url);
      toast("الفيديو أكبر من 20 ميغابايت" + (note ? " حتى بعد الضغط" : ""));
      return;
    }
    pend.set("جارٍ إرسال الفيديو…");
    const path = mediaPath("vid");
    const up = await sb.storage.from("media").upload(path, new Blob([blob], { type: "application/octet-stream" }), { contentType: "application/octet-stream" });
    if (up.error) { pend.remove(); URL.revokeObjectURL(url); toast("تعذّر رفع الفيديو"); return; }
    sentSoundPending++;
    const { error } = await sb.from("messages").insert({
      conversation_id: cid, sender_id: me.id, reply_to: rt, kind: "file", media_path: path,
      body: `${name} · ${fmtSize(blob.size)}${note ? " · " + note : ""}`,
      ...(rseg ? { reply_start_ms: rseg.start, reply_end_ms: rseg.end } : {}),
    });
    pend.remove();
    URL.revokeObjectURL(url);
    if (error) { sentSoundPending = Math.max(0, sentSoundPending - 1); await sb.storage.from("media").remove([path]); toast("تعذّر إرسال الفيديو"); return; }
    if (current === cid) await fetchMsgs(true); else sentSoundPending = Math.max(0, sentSoundPending - 1);
    if (current === cid) { setReply(null); await fetchMsgs(true); }
    refreshSummary();
  })();
}
$("img-file").onchange = async (e) => {
  const file = e.target.files[0];
  e.target.value = "";
  if (!file || !current) return;
  if ((file.type || "").startsWith("video/") || VID_EXT.test(file.name || "")) { sendVideo(file); return; }
  const cid = current;
  const rt = replyTo ? replyTo.id : null;
  const rseg = replyTo && replySeg ? { start: replySeg.start, end: replySeg.end } : null;
  const url = URL.createObjectURL(file);
  const preview = el("img", { src: url, className: "prev-img", alt: "صورة" });
  const cap = el("input", { placeholder: "تعليق (اختياري)", maxLength: 500 });
  const err = el("p", { className: "err" });
  const send = el("button", { className: "primary", textContent: "إرسال" });
  const cancel = el("button", { textContent: "إلغاء", onclick: () => { URL.revokeObjectURL(url); closeModal(); } });
  // the preview opens at once; compression happens in the background
  const ready = (async () => {
    try { return { blob: await compressImage(file) }; }
    catch (ex) { return { error: ex }; }
  })();
  openModal(preview, cap, err, el("div", { className: "sheet" }, send, cancel));
  send.onclick = async () => {
    send.disabled = true; err.textContent = "جارٍ الرفع…";
    const res = await ready;
    if (res.error) {
      err.textContent = res.error.message === "input_too_big" ? "الصورة كبيرة جدًا" : res.error.message === "too_big" ? "تعذّر تصغير الصورة" : "هذا ليس ملف صورة";
      send.disabled = false; return;
    }
    const blob = res.blob || file;
    const path = mediaPath("jpg");
    const up = await sb.storage.from("media").upload(path, blob, { contentType: "image/jpeg" });
    if (up.error) { err.textContent = "تعذّر رفع الصورة"; send.disabled = false; return; }
    sentSoundPending++;
    const { error } = await sb.from("messages").insert({
      conversation_id: cid, sender_id: me.id, reply_to: rt, kind: "image", media_path: path, body: cap.value.trim(),
      ...(rseg ? { reply_start_ms: rseg.start, reply_end_ms: rseg.end } : {}),
    });
    if (error) { sentSoundPending = Math.max(0, sentSoundPending - 1); await sb.storage.from("media").remove([path]); err.textContent = "تعذّر إرسال الصورة"; send.disabled = false; return; }
    if (current !== cid) sentSoundPending = Math.max(0, sentSoundPending - 1);
    if (current === cid) { setReply(null); await fetchMsgs(true); }
    refreshSummary();
    URL.revokeObjectURL(url); closeModal();
  };
};
// ---------- voice messages ----------
let recorder = null, voice = null;
function voiceUI(state) {   // idle | rec | prev
  $("rec-bar").classList.toggle("hidden", state !== "rec");
  $("voice-prev").classList.toggle("hidden", state !== "prev");
  $("send-form").classList.toggle("hidden", state !== "idle" || convBlocked());
  $("blocked-note").classList.toggle("hidden", state !== "idle" || !convBlocked());
  if (state === "prev") { try { $("vp-audio").currentTime = 0; } catch {} vpPaint(); }
}
function cancelVoice() {
  if (recorder) { recorder.cancel(); recorder = null; }
  try { $("vp-audio").pause(); } catch {}
  if (voice) { URL.revokeObjectURL(voice.url); voice = null; }
  voiceUI("idle");
}
function voiceFallback(reason) {
  $("voice-file-btn").classList.remove("hidden");
  alert(reason + "\n\nإن لم ينجح ذلك، استخدم زر الميكروفون الثاني الظاهر في الشريط: يسجّل من تطبيق الصوت في الجهاز.");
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
  if (f.size > 5 * 1024 * 1024) { alert("الملف أكبر من 5 ميغابايت. سجّل مقطعًا أقصر."); return; }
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
// custom player row over the hidden <audio id="vp-audio">
const vpAudio = $("vp-audio");
function vpPaint() {
  const d = isFinite(vpAudio.duration) && vpAudio.duration > 0 ? vpAudio.duration : (voice ? voice.secs : 0);
  const t = vpAudio.currentTime || 0;
  $("vp-fill").style.width = (d ? Math.min(100, (t / d) * 100) : 0) + "%";
  $("vp-time").textContent = fmtSecs(Math.round(t)) + " / " + fmtSecs(Math.round(d));
}
$("vp-play").onclick = (e) => {
  e.preventDefault();
  if (!vpAudio.src) return;
  if (vpAudio.paused) vpAudio.play().catch(() => {}); else vpAudio.pause();
};
vpAudio.addEventListener("play", () => { $("vp-play").innerHTML = ICONS.pause; });
vpAudio.addEventListener("pause", () => { $("vp-play").innerHTML = ICONS.play; });
vpAudio.addEventListener("timeupdate", vpPaint);
vpAudio.addEventListener("loadedmetadata", vpPaint);
vpAudio.addEventListener("ended", () => { try { vpAudio.currentTime = 0; } catch {} vpPaint(); });
$("vp-prog").addEventListener("click", (e) => {
  const d = isFinite(vpAudio.duration) && vpAudio.duration > 0 ? vpAudio.duration : 0;
  if (!d) return;
  const r = $("vp-prog").getBoundingClientRect();
  const f = (r.right - e.clientX) / r.width;   // RTL: time grows from the right
  vpAudio.currentTime = Math.min(1, Math.max(0, f)) * d;
  vpPaint();
});
$("vp-send").onclick = async () => {
  if (!voice || !current) return;
  const v = voice;
  $("vp-send").disabled = true;
  const type = baseMime(v.mime);
  const path = mediaPath(extOf(type));
  const up = await sb.storage.from("media").upload(path, v.blob, { contentType: type });
  if (up.error) { alert("تعذّر رفع التسجيل"); $("vp-send").disabled = false; return; }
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
      typingTick();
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
  const t = $("typing"); t.replaceChildren();
  if (!names.length) return;
  t.append(el("span", { className: "typingb" },
    el("span", { className: "tdots" }, el("i"), el("i"), el("i")),
    document.createTextNode(names.length === 1 ? ` ${names[0]} يكتب` : ` ${names.join("، ")} يكتبون`)));
}
$("msg-input").addEventListener("input", () => {
  if (current) { const v = $("msg-input").value; if (v) drafts[current] = v; else delete drafts[current]; saveDraftsSoon(); }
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
  if (!data || !data.length) grid.append(el("small", { className: "sub", textContent: "لا توجد ملصقات. أنشئ ملصقًا من صورة أو فيديو." }));
  for (const s of data || []) {
    const img = el("img", { alt: "" });
    signedUrl(s.path).then((u) => { img.src = u; });
    const x = el("button", { className: "x", title: "حذف" }); x.innerHTML = ICONS.x;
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
async function handleStickerFile(file, msg) {
  msg.textContent = "";
  if (!file) return;
  try {
    msg.textContent = "جارٍ التجهيز...";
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
    msg.textContent = m === "too_big" || m === "input_too_big" ? "الملف كبير، جرّب ملفًا أصغر أو أقصر" : m === "type" ? "اختر صورة أو فيديو" : "تعذّر إنشاء الملصق";
  }
}
$("sticker-file").onchange = (e) => { const f = e.target.files[0]; e.target.value = ""; handleStickerFile(f, $("sticker-msg")); };

// ---------- groups ----------
function openNewGroup() {
  const name = el("input", { placeholder: "اسم المجموعة" });
  const err = el("p", { className: "err" });
  const ul = el("ul", { className: "list" });
  if (!friends.length) ul.append(el("li", { textContent: "أضف أصدقاء أولًا" }));
  friends.forEach((p) => {
    const cb = el("input", { type: "checkbox", value: p.id });
    cb.style.width = "auto"; cb.style.margin = "0";
    ul.append(el("li", {}, el("label", { className: "row" }, cb, p.display_name)));
  });
  const create = el("button", { className: "primary", textContent: "إنشاء" });
  create.onclick = async () => {
    const ids = [...ul.querySelectorAll("input:checked")].map((i) => i.value);
    if (!name.value.trim()) { err.textContent = "اكتب اسمًا للمجموعة"; return; }
    if (!ids.length) { err.textContent = "اختر صديقًا واحدًا على الأقل"; return; }
    const { data, error } = await sb.rpc("create_group", { gname: name.value.trim(), member_ids: ids });
    if (error) { err.textContent = "حدث خطأ"; return; }
    closeModal();
    await loadConvs();
    nav("chats");
    openConv(data);
  };
  openModal(el("h2", { className: "engrave", textContent: "مجموعة جديدة" }), name, ul, err,
    el("div", { className: "row" }, el("button", { className: "ghost", textContent: "إلغاء", onclick: closeModal }), create));
}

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
    .on("postgres_changes", { event: "INSERT", schema: "public", table: "messages" }, (p) => { if (p.new.sender_id !== me.id) markDelivered(p.new.conversation_id, p.new.id); if (p.new.conversation_id === current) fetchMsgs(true); refreshSummary(); notifyMsg(p.new); })
    .on("postgres_changes", { event: "UPDATE", schema: "public", table: "messages" }, (p) => { if (p.new.conversation_id === current) { syncDeleted(current); syncEdits(current); } })
    .on("postgres_changes", { event: "*", schema: "public", table: "reactions" }, () => { if (current) syncReactions(current); })
    .on("postgres_changes", { event: "*", schema: "public", table: "poll_votes" }, () => { if (current) syncPolls(current); })
    .on("postgres_changes", { event: "*", schema: "public", table: "reads" }, (p) => { if (current && p.new && p.new.conversation_id === current) syncReads(current); })
    .on("postgres_changes", { event: "*", schema: "public", table: "deliveries" }, (p) => { if (current && p.new && p.new.conversation_id === current) syncDelivered(current); })
    .on("postgres_changes", { event: "*", schema: "public", table: "friendships" }, () => loadFriends())
    .on("postgres_changes", { event: "INSERT", schema: "public", table: "members" }, () => loadConvs())
    .on("postgres_changes", { event: "DELETE", schema: "public", table: "members" }, () => loadConvs())
    .subscribe();
  beat();
  timers.push(setInterval(beat, 25000));
  let pollN = 0; timers.push(setInterval(() => { if (!document.body.classList.contains("kb") || pollN % 3 === 0) fetchMsgs(++pollN % 5 !== 0); else pollN++; }, 3000));
  timers.push(setInterval(() => { if (document.body.classList.contains("kb")) return; refreshSummary(); }, 5000));
  timers.push(setInterval(() => { if (document.body.classList.contains("kb")) return; refreshProfiles(); }, 12000));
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

new MutationObserver(() => { const s = $("chat-status"); s.classList.toggle("online", s.textContent.includes("متصل الآن")); }).observe($("chat-status"), { childList: true, characterData: true, subtree: true });

// ================= device gallery save =================
async function saveMedia(m) {
  const u = await signedUrl(m.media_path, "media");
  if (!u) { toast("تعذّر الحفظ"); return; }
  const ext = (m.media_path.split(".").pop() || "bin").toLowerCase();
  const isVidFile = isVid(m.media_path) || ["mp4", "mov", "webm", "3gp", "mkv", "m4v"].includes(ext);
  const name = "chatra-" + m.id + (isVidFile ? ".mp4" : "." + ext);
  const mime = isVidFile ? "video/mp4" : (ext === "png" ? "image/png" : "image/jpeg");
  try {
    const res = await fetch(u);
    const blob = await res.blob();
    const SM = window.Capacitor && Capacitor.Plugins && Capacitor.Plugins.SaveMedia;
    if (SM) {
      await SM.save({ data: await blobToB64(blob), name, mime });
      toast(isVidFile ? "تم الحفظ في فيديوهات الجهاز" : "تم الحفظ في معرض الصور");
      return;
    }
    const FS = window.Capacitor && Capacitor.Plugins && Capacitor.Plugins.Filesystem;
    if (IN_APP && FS) {
      await FS.writeFile({ path: name, data: await blobToB64(blob), directory: "DOCUMENTS", recursive: true });
      toast("تم الحفظ في ملفات الجهاز");
      return;
    }
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = name;
    document.body.append(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 5000);
    toast("بدأ التنزيل");
  } catch { toast("تعذّر الحفظ"); }
}

// ================= statuses (حالات) =================
const STATUS_TTL_MS = 24 * 3600 * 1000;
let statuses = [];
const seenStatus = () => { try { return JSON.parse(localStorage.getItem("chatra_seen_status") || "{}"); } catch { return {}; } };
const markSeen = (uid, id) => { const s = seenStatus(); s[uid] = Math.max(Number(s[uid] || 0), Number(id)); try { localStorage.setItem("chatra_seen_status", JSON.stringify(s)); } catch {} };

async function loadStatuses() {
  const { data } = await sb.from("statuses").select("*").gt("expires_at", new Date().toISOString()).order("created_at");
  statuses = data || [];
  const ids = [...new Set(statuses.map((s) => s.user_id))].filter((id) => !profiles[id]);
  if (ids.length) await cacheProfiles(ids);
  paintStatusStrip();
}
function statusGroups() {
  const map = new Map();
  statuses.forEach((s) => { (map.get(s.user_id) || map.set(s.user_id, []).get(s.user_id)).push(s); });
  const seen = seenStatus();
  const arr = [...map.entries()].map(([uid, items]) => ({ uid, items, unseen: items.some((i) => Number(i.id) > Number(seen[uid] || 0)) }));
  arr.sort((a, b) => (b.unseen ? 1 : 0) - (a.unseen ? 1 : 0));
  return arr;
}
function paintStatusStrip() {
  let strip = $("status-strip");
  if (!strip) return;
  const groups = statusGroups();
  const mine = groups.find((g) => g.uid === me.id);
  strip.replaceChildren();
  const add = el("button", { className: "stitem mine", type: "button" });
  const av = el("span", { className: "sring" + (mine ? " has" : "") }, avatarNode(me, "sm"));
  add.append(av, el("span", { className: "sname", textContent: "حالتي" }));
  if (!mine) {
    const plus = el("i", { className: "splus" });
    plus.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"><path d="M12 5v14M5 12h14"/></svg>';
    av.append(plus);
  }
  add.onclick = () => (mine ? openStatusViewer([mine], 0) : statusComposer());
  strip.append(add);
  groups.filter((g) => g.uid !== me.id).forEach((g) => {
    const b = el("button", { className: "stitem" + (g.unseen ? " new" : ""), type: "button" });
    b.append(el("span", { className: "sring" + (g.unseen ? " new" : "") }, avatarNode(profiles[g.uid], "sm")), el("span", { className: "sname", textContent: (profiles[g.uid]?.display_name || "مستخدم").split(" ")[0] }));
    b.onclick = () => { const all = statusGroups(); openStatusViewer(all, all.findIndex((x) => x.uid === g.uid)); };
    strip.append(b);
  });
}
function openStatusViewer(groups, start) {
  let gi = Math.max(0, start || 0), si = 0;
  const ov = el("div", { className: "sv-overlay" });
  const bars = el("div", { className: "sv-bars" });
  const head = el("div", { className: "sv-head" });
  const body = el("div", { className: "sv-body" });
  const close = el("button", { className: "sv-close", type: "button", title: "رجوع" });
  close.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.3" stroke-linecap="round" stroke-linejoin="round"><path d="M9 5l7 7-7 7"/></svg>';
  close.onclick = () => ov.remove();
  head.append(el("span", { className: "sv-av" }), el("span", { className: "sv-who" }), close);
  const del = el("button", { className: "sv-del", type: "button", textContent: "حذف الحالة" });
  ov.append(bars, head, body, del);
  document.body.append(ov);
  let timer = null;
  const render = () => {
    const g = groups[gi];
    if (!g) { ov.remove(); return; }
    const item = g.items[si];
    if (!item) { ov.remove(); return; }
    head.querySelector(".sv-av").replaceChildren(avatarNode(profiles[g.uid], "sm"));
    head.querySelector(".sv-who").replaceChildren(
      el("b", { textContent: g.uid === me.id ? "أنت" : (profiles[g.uid]?.display_name || "مستخدم") }),
      el("small", { textContent: fmtList(item.created_at) }));
    bars.replaceChildren();
    g.items.forEach((_, i) => {
      const b = el("i", { className: "sv-bar" + (i < si ? " done" : i === si ? " on" : "") });
      if (i === si) b.style.setProperty("--dur", (item.kind === "text" ? 6000 : 15000) + "ms");
      bars.append(b);
    });
    body.replaceChildren();
    if (item.kind === "text") {
      body.append(el("div", { className: "sv-text", textContent: item.body }));
    } else if (item.kind === "image") {
      const img = el("img", { className: "sv-img", alt: "حالة" });
      signedUrl(item.media_path, "statuses").then((u) => { if (u) img.src = u; });
      body.append(img);
      if (item.body) body.append(el("div", { className: "sv-cap", textContent: item.body }));
    } else {
      const v = el("video", { className: "sv-vid", playsinline: true, autoplay: true, muted: false });
      v.setAttribute("playsinline", "");
      signedUrl(item.media_path, "statuses").then((u) => { if (u) { v.src = u; v.play().catch(() => {}); } });
      body.append(v);
      if (item.body) body.append(el("div", { className: "sv-cap", textContent: item.body }));
    }
    del.style.display = g.uid === me.id ? "" : "none";
    markSeen(g.uid, item.id);
    clearTimeout(timer);
    timer = setTimeout(() => { next(); }, item.kind === "text" ? 6000 : 15000);
  };
  const next = () => {
    const g = groups[gi];
    if (!g) { ov.remove(); return; }
    si++;
    if (si >= g.items.length) { gi++; si = 0; if (gi >= groups.length) { ov.remove(); return; } }
    render();
  };
  const prev = () => {
    si--;
    if (si < 0) { gi--; if (gi < 0) { gi = 0; si = 0; } else si = groups[gi].items.length - 1; }
    render();
  };
  body.addEventListener("click", (e) => {
    const r = body.getBoundingClientRect();
    if ((e.clientX - r.left) / r.width > 0.5) prev(); else next();
  });
  del.onclick = async (e) => {
    e.stopPropagation();
    const item = groups[gi].items[si];
    del.disabled = true;
    await sb.from("statuses").delete().eq("id", item.id);
    del.disabled = false;
    groups[gi].items = groups[gi].items.filter((x) => x.id !== item.id);
    if (!groups[gi].items.length) { groups.splice(gi, 1); si = 0; if (gi >= groups.length) gi = Math.max(0, groups.length - 1); }
    loadStatuses();
    render();
  };
  render();
}
function statusComposer() {
  const ta = el("textarea", { rows: 3, maxLength: 300, placeholder: "ماذا يدور في بالك؟" });
  const err = el("p", { className: "err" });
  const pick = (accept, kind) => {
    const inp = el("input", { type: "file", accept, className: "hidden" });
    document.body.append(inp);
    inp.onchange = async () => {
      const f = inp.files[0];
      inp.remove();
      if (!f) return;
      err.textContent = "جارٍ الرفع…";
      try {
        let blob = f;
        if (kind === "image") { try { blob = await compressImage(f); } catch { blob = f; } }
        const ext = kind === "video" ? "vid" : "jpg";
        const path = `${me.id}/st-${Date.now()}.${ext}`;
        const up = await sb.storage.from("statuses").upload(path, new Blob([blob], { type: "application/octet-stream" }), { contentType: "application/octet-stream", upsert: true });
        if (up.error) { err.textContent = "تعذّر رفع الوسائط"; return; }
        const { error } = await sb.from("statuses").insert({ user_id: me.id, kind, body: ta.value.trim(), media_path: path, expires_at: new Date(Date.now() + STATUS_TTL_MS).toISOString() });
        if (error) { err.textContent = "تعذّر نشر الحالة"; return; }
        closeModal();
        loadStatuses();
        toast("نُشرت الحالة · تنتهي بعد ٢٤ ساعة");
      } catch { err.textContent = "تعذّر نشر الحالة"; }
    };
    inp.click();
  };
  const text = el("button", { className: "primary", textContent: "نشر الحالة" });
  text.onclick = async () => {
    const b = ta.value.trim();
    if (!b) { err.textContent = "اكتب شيئًا أولًا"; return; }
    text.disabled = true;
    const { error } = await sb.from("statuses").insert({ user_id: me.id, kind: "text", body: b, expires_at: new Date(Date.now() + STATUS_TTL_MS).toISOString() });
    text.disabled = false;
    if (error) { err.textContent = "تعذّر نشر الحالة"; return; }
    closeModal();
    loadStatuses();
    toast("نُشرت الحالة · تنتهي بعد ٢٤ ساعة");
  };
  openModal(
    el("h2", { className: "engrave", textContent: "حالة جديدة" }), ta, err,
    el("div", { className: "row" },
      el("button", { textContent: "صورة", onclick: () => pick("image/*", "image") }),
      el("button", { textContent: "فيديو", onclick: () => pick("video/*", "video") })),
    text,
    el("p", { className: "sub", textContent: "تظهر حالتك لمن تحادثهم، وتُحذف تلقائيًا بعد ٢٤ ساعة." }),
    el("button", { textContent: "إلغاء", onclick: closeModal }));
}

// ================= support tickets (البلاغات) =================
const TICKET_KEY = "chatra_ticket_token";
const ticketToken = () => { try { return localStorage.getItem(TICKET_KEY); } catch { return null; } };
const setTicketToken = (t) => { try { t ? localStorage.setItem(TICKET_KEY, t) : localStorage.removeItem(TICKET_KEY); } catch {} };
let myTicket = null;

async function ticketSend(body) {
  const { data, error } = await sb.rpc("ticket_open", { p_body: body, p_token: ticketToken() });
  if (error) return { error };
  if (data && data.token) setTicketToken(data.token);
  return { data };
}
async function ticketFetch() {
  const { data, error } = await sb.rpc("ticket_get", { p_token: ticketToken() });
  if (error) return { error };
  return { data };
}
function ticketRow() {
  const li = el("li", { className: "crow ticket" });
  const av = el("span", { className: "avwrap" }, el("span", { className: "savatar" }, "د"));
  const body = el("span", { className: "cbody" },
    el("b", { textContent: "دعم CHAT.RA" }),
    el("small", { className: "snippet", textContent: (myTicket && myTicket.lastBody) || "تذكرة دعم مفتوحة" }));
  li.append(av, body, el("span", { className: "cmeta" }, el("small", { className: "ctime", textContent: myTicket && myTicket.lastAt ? fmtList(myTicket.lastAt) : "" })));
  li.onclick = () => openTicketView();
  return li;
}
async function refreshTicket() {
  if (!me) return;
  const { data } = await ticketFetch();
  const expired = data && data.ticket && data.ticket.expires_at && new Date(data.ticket.expires_at).getTime() < Date.now();
  if (data && data.ticket && !expired) {
    const msgs = data.messages || [];
    const last = msgs[msgs.length - 1];
    myTicket = { ...data.ticket, lastBody: last ? last.body : "", lastAt: last ? last.created_at : data.ticket.created_at, count: msgs.length };
  } else myTicket = null;
  if (typeof convSig !== "undefined") convSig = "";
  if (typeof renderConvs === "function" && $("chat-list")) renderConvs();
  paintTicketBubble();
}
function ticketBubbles(msgs) {
  return msgs.map((m) => {
    const mine = m.author === "user";
    return el("div", { className: "m" + (mine ? " mine" : "") },
      !mine ? el("span", { className: "who" }, el("span", { className: "savatar xs" }, "د"), "دعم CHAT.RA") : "",
      el("div", { textContent: m.body }),
      el("span", { className: "t", textContent: fmt(m.created_at) }));
  });
}
async function openTicketView(ticketId) {
  const admin = !!me?.is_admin && !!ticketId;
  const box = el("div", { className: "tk-msgs" });
  const err = el("p", { className: "err" });
  const ta = el("textarea", { rows: 1, maxLength: 2000, placeholder: "اكتب رسالتك…" });
  const send = el("button", { className: "primary", textContent: "إرسال" });
  const panel = el("div", { className: "tk-panel" });
  const head = el("div", { className: "tk-head" },
    el("span", { className: "savatar" }, "د"),
    el("span", { className: "tk-title" }, el("b", { textContent: "دعم CHAT.RA" }), el("small", { textContent: admin ? "قسم البلاغات" : "سنرد عليك في أقرب وقت" })));
  const close = el("button", { className: "tk-close", type: "button" });
  close.innerHTML = ICONS.x;
  head.append(close);
  panel.append(head, box, err, el("div", { className: "tk-compose" }, ta, send));
  document.body.append(panel);
  close.onclick = () => { clearInterval(poll); panel.remove(); };
  let poll = null;
  const load = async () => {
    const { data, error } = admin ? await sb.rpc("admin_ticket_get", { p_ticket: ticketId }) : await ticketFetch();
    if (error) { err.textContent = "تعذّر تحميل التذكرة"; return; }
    const msgs = (data && data.messages) || [];
    if (!msgs.length && !admin) {
      box.replaceChildren(el("p", { className: "empty", textContent: "لا توجد تذكرة بعد. اكتب رسالتك وسنرد عليك." }));
    } else {
      box.replaceChildren(...ticketBubbles(msgs));
      box.scrollTop = box.scrollHeight;
    }
    if (data && data.ticket) {
      const exp = data.ticket.expires_at;
      err.textContent = exp ? "تُحذف التذكرة تلقائيًا بعد انتهاء المدة إن لم يصلنا رد منك." : "";
    }
  };
  send.onclick = async () => {
    const b = ta.value.trim();
    if (!b) return;
    send.disabled = true;
    const r = admin ? await sb.rpc("admin_ticket_reply", { p_ticket: ticketId, p_body: b }) : await ticketSend(b);
    send.disabled = false;
    if (r.error) { err.textContent = "تعذّر الإرسال"; return; }
    ta.value = "";
    await load();
    if (!admin) refreshTicket();
  };
  await load();
  poll = setInterval(load, 8000);
}
async function showReportEntry() {
  // used from the settings card and from the login screen
  if (me && me.is_admin) return showAdminTickets();
  if (me) {
    const { data } = await ticketFetch();
    if (data && data.ticket) return openTicketView();
  }
  const ta = el("textarea", { rows: 4, maxLength: 2000, placeholder: "اشرح مشكلتك بالتفصيل" });
  const err = el("p", { className: "err" });
  const send = el("button", { className: "primary", textContent: "إرسال البلاغ" });
  send.onclick = async () => {
    const b = ta.value.trim();
    if (!b) { err.textContent = "اكتب رسالتك أولًا"; return; }
    send.disabled = true;
    const r = await ticketSend(b);
    send.disabled = false;
    if (r.error) { err.textContent = "تعذّر إرسال البلاغ"; return; }
    closeModal();
    paintTicketBubble();
    openTicketView();
  };
  openModal(el("h2", { className: "engrave", textContent: "الإبلاغ عن مشكلة" }), ta, err,
    el("p", { className: "sub", textContent: "سيفتح لك هذا محادثة مع دعم CHAT.RA، وستصلك رسالة تأكيد فورًا." }),
    el("div", { className: "sheet" }, send, el("button", { textContent: "إلغاء", onclick: closeModal })));
}
async function showAdminTickets() {
  const list = el("div", { className: "tk-list" });
  const err = el("p", { className: "err" });
  const reload = async () => {
    list.replaceChildren();
    const { data, error } = await sb.rpc("admin_ticket_list");
    if (error) { err.textContent = "تعذّر تحميل البلاغات"; return; }
    if (!data || !data.length) { list.append(el("p", { className: "empty", textContent: "لا توجد بلاغات مفتوحة" })); return; }
    data.forEach((t) => {
      const row = el("button", { className: "tk-row", type: "button" },
        el("span", { className: "savatar" }, "د"),
        el("span", { className: "grow" },
          el("b", { textContent: (t.reporter_name || "مستخدم") + (t.origin === "login" ? " · شاشة الدخول" : "") }),
          el("small", { textContent: (t.last_body || "").slice(0, 70) })),
        el("small", { className: "ctime", textContent: fmtList(t.last_user_at) }));
      row.onclick = () => openTicketView(t.ticket_id);
      list.append(row);
    });
  };
  openModal(el("h2", { className: "engrave", textContent: "قسم البلاغات" }), err, list,
    el("button", { textContent: "إغلاق", onclick: () => { closeModal(); reload(); } }));
  reload();
}
function paintTicketBubble() {
  let b = $("ticket-bubble");
  const authVisible = !$("auth").classList.contains("hidden");
  const hasTicket = !!ticketToken();
  if (!authVisible) { if (b) b.remove(); return; }
  if (!b) {
    b = el("button", { id: "ticket-bubble", className: "tk-bubble", type: "button" },
      el("span", { className: "savatar" }, "د"), el("span", { textContent: hasTicket ? "دعم CHAT.RA · بلاغك" : "الدعم" }));
    b.onclick = () => showReportEntry();
    document.body.append(b);
  }
  b.lastChild.textContent = hasTicket ? "دعم CHAT.RA · بلاغك" : "الدعم";
               }import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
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
let otherDelivered = 0;          // last message id the other person's device received
const lastMarked = {};
const lastDlv = {};              // conversation id -> last delivery marker sent
let iBlocked = new Set(), blockedMe = new Set();
let stars = new Set();           // message ids I starred
let pollsCache = {}, votesCache = {}; // message id -> poll options / {userId: optionIdx}
let drafts = {};
try { drafts = JSON.parse(localStorage.getItem("chatra_drafts") || "{}") || {}; } catch { drafts = {}; }
function saveDrafts() { try { localStorage.setItem("chatra_drafts", JSON.stringify(drafts)); } catch {} }
let sdT = 0; function saveDraftsSoon() { clearTimeout(sdT); sdT = setTimeout(saveDrafts, 600); }
let presenceBound = false, lastBeat = 0;

let me = null, mode = "login";
let convs = [], profiles = {}, friends = [], rels = [];
let current = null, lastId = 0, replyTo = null, replySeg = null;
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


// ---------- v6: clean SVG icons, splash ----------
const ICONS = {
  play: '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M8 5.5v13a1 1 0 0 0 1.5.86l10.5-6.5a1 1 0 0 0 0-1.72L9.5 4.64A1 1 0 0 0 8 5.5z"/></svg>',
  pause: '<svg viewBox="0 0 24 24" fill="currentColor"><rect x="6.5" y="5" width="4" height="14" rx="1.4"/><rect x="13.5" y="5" width="4" height="14" rx="1.4"/></svg>',
  check: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg>',
  check2: '<svg viewBox="0 0 28 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"><path d="M2.5 12.5L7 17l9-9.5"/><path d="M11.5 15.5l1.5 1.5 9.5-9.5"/></svg>',
  x: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"><path d="M6 6l12 12M18 6L6 18"/></svg>',
  vol: '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M4 9.5h3.2L12 5.6v12.8L7.2 14.5H4z"/><path d="M15.2 8.6a4.6 4.6 0 0 1 0 6.8" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round"/><path d="M17.6 6.2a8 8 0 0 1 0 11.6" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round"/></svg>',
  muted: '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M4 9.5h3.2L12 5.6v12.8L7.2 14.5H4z"/><path d="M15.4 9.6l4.8 4.8M20.2 9.6l-4.8 4.8" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round"/></svg>',
};
ICONS.reply = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M9 7L4 12l5 5"/><path d="M4 12h9a7 7 0 0 1 7 7"/></svg>';
const REDUCED = window.matchMedia && matchMedia("(prefers-reduced-motion: reduce)").matches;
(function splash() {
  const sp = document.getElementById("splash");
  if (!sp) return;
  let seen = false; try { seen = !!sessionStorage.getItem("sp6"); sessionStorage.setItem("sp6", "1"); } catch {}
  if (seen || REDUCED) { sp.remove(); return; }
  setTimeout(() => sp.classList.add("out"), 2500);
  setTimeout(() => sp.remove(), 3050);
})();

function el(tag, props = {}, ...kids) {
  const e = document.createElement(tag);
  Object.assign(e, props);
  kids.forEach((k) => e.append(k));
  return e;
}
const fmt = (d) => new Date(d).toLocaleTimeString("ar", { hour: "2-digit", minute: "2-digit" });
const nowMs = () => Date.now() + skew;
const isOnline = (p) => p && p.show_online !== false && p.last_seen && nowMs() - new Date(p.last_seen).getTime() < ONLINE_MS;
function statusText(p) {
  if (!p || p.show_online === false || !p.last_seen) return "";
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
  if (!/^[a-z0-9_]{3,20}$/.test(username)) { err.textContent = "اسم المستخدم: من ٣ إلى ٢٠ حرفًا إنجليزيًا أو أرقامًا أو _"; return; }
  if (password.length < 6) { err.textContent = "كلمة السر قصيرة (٦ أحرف على الأقل)"; return; }
  $("auth-submit").disabled = true;
  try {
    if (mode === "signup") {
      const display_name = $("f-name").value.trim() || username;
      const invite = $("f-invite").value.trim().toUpperCase();
      if (!invite) { err.textContent = "التسجيل بدعوة فقط. اكتب كود الدعوة."; return; }
      const chk = await sb.rpc("signup_check", { uname: username, code: invite });
      if (chk.error) throw chk.error;
      if (chk.data === "bad_invite") { err.textContent = "كود الدعوة غير صحيح أو منتهٍ"; return; }
      if (chk.data === "taken") { err.textContent = "اسم المستخدم مستخدم مسبقًا"; return; }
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
    err.textContent = m.includes("already") || m.includes("database error") ? "اسم المستخدم مستخدم مسبقًا" :
      m.includes("invalid login") ? "اسم المستخدم أو كلمة السر غير صحيحة" : "حدث خطأ: " + ex.message;
  } finally {
    $("auth-submit").disabled = false;
  }
};
sb.auth.onAuthStateChange((_ev, session) => {
  setTimeout(() => (session ? boot(session.user) : showAuth()), 0);
});

function showAuth() {
  setTimeout(() => { try { paintTicketBubble(); } catch {} }, 60);
  me = null; current = null; summary = {}; prefs = {}; reacts = {}; els.clear();
  Object.keys(lastMarked).forEach((k) => delete lastMarked[k]);
  Object.keys(lastDlv).forEach((k) => delete lastDlv[k]);
  otherDelivered = 0; iBlocked = new Set(); blockedMe = new Set(); stars = new Set();
  stopLive();
  $("app").classList.add("hidden");
  $("auth").classList.remove("hidden");
  $("f-pass").value = "";
}

async function boot(user) {
  if (me && me.id === user.id) return;
  const { data, error } = await sb.from("profiles").select("*").eq("id", user.id).single();
  if (error || !data) { await sb.auth.signOut(); showAuth(); $("auth-err").textContent = "انتهت الجلسة. سجّل الدخول من جديد."; return; }
  me = data;
  profiles[me.id] = me;
  $("auth").classList.add("hidden");
  $("app").classList.remove("hidden", "in-chat");
  $("chat").classList.add("hidden");
  $("placeholder").classList.remove("hidden");
  await Promise.all([loadFriends(), loadConvs(), loadBlocks(), loadStars()]);
  try { sb.rpc("tickets_cleanup"); } catch {}
  loadStatuses();
  refreshTicket();
  startLive();
  resyncPush();
  registerPush();
  lnInit();
  if (lnPendingOpen) { const id = lnPendingOpen; lnPendingOpen = null; openConv(id); }
  if (lnPendingReply) { const r = lnPendingReply; lnPendingReply = null; quickReply(r.cid, r.t); }
  if (pendingRecovery) { pendingRecovery = false; showNewRecovery(true); }
}


// ---------- settings (local, per device) ----------
function loadSettings() {
  const def = { autodl: true, dl: { image: true, sticker: true, voice: true, location: true }, sound: true, theme: "auto", font: "m" };
  let s = {};
  try { s = JSON.parse(localStorage.getItem("settings") || "{}") || {}; } catch {}
  try { const old = localStorage.getItem("theme"); if (old && !s.theme) s.theme = old === "dark" ? "dark" : "light"; } catch {}
  return { ...def, ...s, dl: { ...def.dl, ...(s.dl || {}) } };
}
const settings = loadSettings();
function saveSettings() { try { localStorage.setItem("settings", JSON.stringify(settings)); } catch {} }
const dlOn = (k) => settings.autodl && settings.dl[k];

// ---------- theme ----------
const mqDark = window.matchMedia ? window.matchMedia("(prefers-color-scheme: dark)") : { matches: false };
function applyTheme() {
  const t = settings.theme === "auto" ? (mqDark.matches ? "dark" : "light") : settings.theme;
  document.documentElement.dataset.theme = t;
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.content = t === "dark" ? "#0A1120" : "#2B53C5";
}
function applyFont() { document.documentElement.dataset.font = settings.font; }
if (mqDark.addEventListener) mqDark.addEventListener("change", () => { if (settings.theme === "auto") applyTheme(); });
applyTheme();
applyFont();

// in-app sounds (WebAudio, no asset files)
let actx = null;
function tone(freq, dur, vol, type, delay) {
  if (!settings.sound) return;
  try {
    actx = actx || new (window.AudioContext || window.webkitAudioContext)();
    if (actx.state === "suspended") actx.resume();
    const t0 = actx.currentTime + (delay || 0);
    const o = actx.createOscillator(), g = actx.createGain();
    o.type = type || "sine"; o.frequency.value = freq;
    g.gain.setValueAtTime(0.0001, t0);
    g.gain.exponentialRampToValueAtTime(vol, t0 + 0.012);
    g.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
    o.connect(g); g.connect(actx.destination);
    o.start(t0); o.stop(t0 + dur + 0.02);
  } catch {}
}
function blip() { tone(740, 0.15, 0.06); }                                    // incoming message while in the chat
let sentSoundPending = 0;   // armed on send, played when my bubble actually lands in the list
function sendPop() { tone(520, 0.09, 0.05); tone(780, 0.12, 0.05, "sine", 0.07); }   // my message sent
let lastTypingTick = 0;
function typingTick() { const n = Date.now(); if (n - lastTypingTick < 2500) return; lastTypingTick = n; tone(1150, 0.05, 0.018, "triangle"); }

// ---------- recovery code ----------
async function showNewRecovery(first) {
  const { data, error } = await sb.rpc("new_recovery_code");
  if (error || !data) { alert("تعذّر توليد كود الاسترجاع"); return; }
  const box = el("div", { className: "code-box", textContent: data });
  box.setAttribute("dir", "ltr");
  const cp = el("button", { textContent: "نسخ الكود", onclick: async () => { try { await navigator.clipboard.writeText(data); cp.textContent = "تم النسخ"; } catch {} } });
  openModal(el("h2", { className: "engrave", textContent: "كود استرجاع الحساب" }),
    el("p", { className: "sub", textContent: (first ? "حسابك جاهز. " : "") + "احفظ هذا الكود في مكان آمن (صوّره أو اكتبه). يظهر مرة واحدة فقط، وهو الطريقة الوحيدة لاسترجاع الحساب إذا نسيت كلمة السر." + (first ? "" : " هذا الكود يلغي أي كود قديم.") }),
    box, el("div", { className: "sheet" }, cp, el("button", { className: "primary", textContent: "حفظته", onclick: closeModal })));
}
$("forgot").onclick = () => {
  const u = el("input", { placeholder: "اسم المستخدم", autocapitalize: "none" }); u.setAttribute("dir", "ltr");
  const c = el("input", { placeholder: "الكود (XXXX-XXXX)" }); c.setAttribute("dir", "ltr");
  const p = el("input", { type: "password", placeholder: "كلمة السر الجديدة (٦ أحرف على الأقل)" }); p.setAttribute("dir", "ltr");
  const err = el("p", { className: "err" });
  const go = el("button", { className: "primary", textContent: "تغيير كلمة السر" });
  go.onclick = async () => {
    err.textContent = ""; go.disabled = true;
    const uname = u.value.trim().toLowerCase().replace(/^@/, "");
    // 1) a code issued by support (single use, expires)
    const adm = await sb.rpc("admin_code_reset", { p_uname: uname, p_code: c.value, p_newpass: p.value });
    if (!adm.error && adm.data === "ok") {
      const { error: e3 } = await sb.auth.signInWithPassword({ email: uname + DOMAIN, password: p.value });
      openModal(el("h2", { className: "engrave", textContent: "تم تغيير كلمة السر" }),
        el("p", { className: "sub", textContent: "تم تعيين كلمة السر الجديدة، وانقطعت الجلسات الثانية على هذا الحساب." + (e3 ? " سجّل الدخول بكلمة السر الجديدة." : "") }),
        el("div", { className: "sheet" }, el("button", { className: "primary", textContent: "تم", onclick: closeModal })));
      return;
    }
    if (!adm.error && adm.data === "weak") { go.disabled = false; err.textContent = "يجب ألا تقل كلمة السر عن ٦ أحرف"; return; }
    if (!adm.error && adm.data === "locked") { go.disabled = false; err.textContent = "محاولات كثيرة غلط. انتظر ساعة وجرب."; return; }
    // 2) the account's own recovery code
    const { data, error } = await sb.rpc("reset_password", { uname, code: c.value, newpass: p.value });
    go.disabled = false;
    if (error) { err.textContent = "حدث خطأ، حاول لاحقًا"; return; }
    if (data === "weak") { err.textContent = "يجب ألا تقل كلمة السر عن ٦ أحرف"; return; }
    if (data === "locked") { err.textContent = "محاولات كثيرة غلط. انتظر ساعة وجرب."; return; }
    if (typeof data !== "string" || !data.startsWith("ok:")) { err.textContent = "اسم المستخدم أو الكود غير صحيح"; return; }
    const fresh = data.slice(3);
    const { error: e2 } = await sb.auth.signInWithPassword({ email: uname + DOMAIN, password: p.value });
    const box = el("div", { className: "code-box", textContent: fresh }); box.setAttribute("dir", "ltr");
    openModal(el("h2", { className: "engrave", textContent: "تم تغيير كلمة السر" }),
      el("p", { className: "sub", textContent: (e2 ? "سجّل الدخول بكلمة السر الجديدة. " : "") + "هذا كود الاسترجاع الجديد، احفظه. الكود القديم لم يعد يعمل." }),
      box, el("div", { className: "sheet" }, el("button", { className: "primary", textContent: "حفظته", onclick: closeModal })));
  };
  openModal(el("h2", { className: "engrave", textContent: "استرجاع الحساب" }), el("p", { className: "sub", textContent: "اكتب اسمك والكود: كود الاسترجاع الذي حصلت عليه عند التسجيل، أو الكود الذي يعطيك إياه الدعم." }), u, c, p, err,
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

// ---------- Android local notifications (Capacitor; no Firebase needed while the app is alive in background) ----------
const LN = () => (window.Capacitor && Capacitor.Plugins && Capacitor.Plugins.LocalNotifications) || null;
let lnBound = false, lnPendingOpen = null, lnPendingReply = null;
async function lnInit() {
  const L = LN();
  if (!L || lnBound) return;
  lnBound = true;
  try {
    if (L.createChannel) await L.createChannel({ id: "chatra_msgs", name: "رسائل Chat.ra", description: "تنبيهات الرسائل", importance: 5, visibility: 1, vibration: true, lights: true });
    await L.registerActionTypes({ types: [{ id: "CHATRA_MSG", actions: [{ id: "reply", title: "رد", input: true }] }] });
    await L.addListener("localNotificationActionPerformed", (ev) => {
      const x = (ev.notification && ev.notification.extra) || {};
      if (!x.cid) return;
      if (ev.actionId === "reply") {
        const t = (ev.inputValue || "").trim();
        if (t) { if (me) quickReply(x.cid, t); else lnPendingReply = { cid: x.cid, t }; }
        else lnOpen(x.cid);
      } else lnOpen(x.cid);
    });
  } catch {}
}
function lnOpen(cid) { if (me) openConv(cid); else lnPendingOpen = cid; }
async function lnAllowed() {
  const L = LN(); if (!L) return false;
  try {
    const p = await L.checkPermissions();
    if (p.display === "granted") return true;
    return (await L.requestPermissions()).display === "granted";
  } catch { return false; }
}
const lnId = (cid) => { let h = 7; for (let i = 0; i < cid.length; i++) h = (h * 31 + cid.charCodeAt(i)) | 0; return 2000000 + Math.abs(h % 1000000); };
async function quickReply(cid, body) {
  const { error } = await sb.from("messages").insert({ conversation_id: cid, sender_id: me.id, reply_to: null, body, kind: "text" });
  if (error) return;
  const L = LN();
  if (L) try { await L.cancel({ notifications: [{ id: lnId(cid) }] }); } catch {}
  if (current === cid) fetchMsgs();
  refreshSummary();
}
function kindLabel(k) { return k === "image" ? "صورة" : k === "video" ? "فيديو" : k === "voice" ? "رسالة صوتية" : k === "sticker" ? "ملصق" : k === "file" ? "ملف" : k === "location" ? "موقع" : k === "poll" ? "استطلاع" : "رسالة جديدة"; }
function mentionsMe(body) {
  const un = me && profiles[me.id] && profiles[me.id].username;
  if (!un || !body) return false;
  try { return new RegExp("(^|[^a-z0-9_])@" + un.toLowerCase() + "([^a-z0-9_]|$)", "i").test(body); } catch { return false; }
}
async function notifyMsg(m) {
  const L = LN();
  if (!L || !me || m.sender_id === me.id) return;
  if (fcmToken) return;   // FCM delivers this one through the native service
  if (prefs[m.conversation_id] && prefs[m.conversation_id].muted) return;
  if (m.conversation_id === current && !document.hidden) return;
  if (!(await lnAllowed())) return;
  await cacheProfiles([m.sender_id].filter((id) => !profiles[id]));
  const who = (profiles[m.sender_id] && profiles[m.sender_id].display_name) || "رسالة";
  const c = convs.find((x) => x.id === m.conversation_id);
  const title = c && c.kind === "group" ? c.title + " · " + who : who;
  let body = m.kind === "text" ? (m.body || "").slice(0, 120) : kindLabel(m.kind);
  if (c && c.kind === "group" && m.kind === "text" && mentionsMe(m.body)) body = "تم ذكرك: " + body;
  try { await L.schedule({ notifications: [{ id: lnId(m.conversation_id), title, body, channelId: "chatra_msgs", extra: { cid: m.conversation_id }, actionTypeId: "CHATRA_MSG" }] }); } catch {}
}
function addLocalNotifControls(card) {
  const nmsg = el("small", { className: "sub" });
  const nb = el("button");
  const sync = async () => {
    const L = LN();
    const p = L ? await L.checkPermissions() : null;
    const on = !!(p && p.display === "granted");
    nb.textContent = on ? "الإشعارات مفعّلة" : "تفعيل الإشعارات";
    nb.disabled = on;
    nmsg.textContent = on
      ? (fcmToken
        ? "مفعّلة ومسجّلة على الخادم: يصلك التنبيه وشاشة القفل مع الرد المباشر حتى لو كان التطبيق مغلقًا تمامًا."
        : "مفعّلة محليًا فقط. لم تُسجَّل بعد على الخادم، فالتنبيهات قد لا تصلك والتطبيق مغلق.")
      : "تنبيه على الشاشة وشاشة القفل مع رد مباشر من الإشعار ما دام التطبيق في الخلفية.";
  };
  nb.onclick = async () => { await lnAllowed(); sync(); };
  card.append(el("div", { className: "srow" }, el("div", { className: "grow" }, el("b", { textContent: "التنبيهات" }), nmsg), nb));
  sync();
}
lnInit();

// ---------- settings page ----------
function refreshSettings() { if (me && $("pane-settings") && !$("pane-settings").classList.contains("hidden")) renderSettings(); }
function swtch(on, onchg, disabled) {
  const b = el("button", { className: "sw" + (on ? " on" : ""), type: "button" });
  b.setAttribute("role", "switch");
  b.append(el("i"));
  if (disabled) b.disabled = true;
  b.onclick = () => { if (b.disabled) return; const v = !b.classList.contains("on"); b.classList.toggle("on", v); onchg(v); };
  return b;
}
function srow(title, sub, ctrl) {
  return el("div", { className: "srow" }, el("div", { className: "grow" }, el("b", { textContent: title }), sub ? el("small", { className: "sub", textContent: sub }) : ""), ctrl || "");
}
function scard(title, ...kids) { return el("section", { className: "scard" }, title ? el("h3", { textContent: title }) : "", ...kids); }
function seg(opts, cur, onchg) {
  const w = el("div", { className: "seg" });
  opts.forEach(([v, label]) => {
    const b = el("button", { className: v === cur ? "active" : "", textContent: label, type: "button" });
    b.onclick = () => { [...w.children].forEach((x) => x.classList.remove("active")); b.classList.add("active"); onchg(v); };
    w.append(b);
  });
  return w;
}
function renderSettings() {
  const pg = $("settings-page");
  if (!me) return;
  pg.replaceChildren();

  // الحساب
  const avRow = el("div", { className: "avatar-row" }, avatarNode(me, "big"),
    el("div", { className: "grow" }, el("b", { className: "sname", textContent: me.display_name }), el("small", { className: "sub", textContent: "@" + me.username })));
  const accBtns = el("div", { className: "row" }, el("button", { textContent: "تغيير الصورة", onclick: pickAvatar }));
  if (me.avatar_path) {
    const db = el("button", { className: "danger", textContent: "إزالة الصورة" });
    db.onclick = async () => {
      db.disabled = true;
      const old = me.avatar_path;
      const { error } = await sb.rpc("set_my_avatar", { path: null });
      if (error) { db.disabled = false; return; }
      me.avatar_path = null; if (profiles[me.id]) profiles[me.id].avatar_path = null;
      if (old) { try { await sb.storage.from("avatars").remove([old]); } catch {} }
      renderSettings(); renderConvs(); renderFriendList();
    };
    accBtns.append(db);
  }
  const bioIn = el("input", { value: me.bio || "", placeholder: "نبذة قصيرة عنك", maxlength: "140" });
  const bioBtn = el("button", { textContent: "حفظ النبذة" });
  bioBtn.onclick = async () => {
    bioBtn.disabled = true;
    const v = bioIn.value.trim();
    const { error } = await sb.rpc("set_my_bio", { p: v });
    if (!error) { me.bio = v; if (profiles[me.id]) profiles[me.id].bio = v; }
    bioBtn.disabled = false;
  };
  pg.append(scard("الحساب", avRow, accBtns, el("div", { className: "row" }, bioIn, bioBtn)));
  pg.append(scard("الدعم", el("div", { className: "row" }, el("button", { textContent: "البلاغات والدعم", onclick: showReportEntry }))));

  // المظهر
  pg.append(scard("المظهر",
    srow("الوضع", "فاتح أو داكن، أو حسب إعدادات الجهاز", seg([["light", "فاتح"], ["dark", "داكن"], ["auto", "تلقائي"]], settings.theme, (v) => { settings.theme = v; saveSettings(); applyTheme(); })),
    srow("حجم الخط", "", seg([["s", "صغير"], ["m", "وسط"], ["l", "كبير"]], settings.font, (v) => { settings.font = v; saveSettings(); applyFont(); }))));

  // الوسائط: قفل/فتح التنزيل التلقائي + خيارات كل نوع
  const mediaCard = scard("الوسائط والتنزيل التلقائي");
  const master = swtch(settings.autodl, (v) => { settings.autodl = v; saveSettings(); renderSettings(); });
  mediaCard.append(srow("تنزيل الوسائط تلقائيًا", settings.autodl ? "مفتوح — تُنزَّل تلقائيًا" : "مقفول — لا تُنزَّل إلا عند الضغط عليها", master),
    el("small", { className: "sub", textContent: "عند فتح القفل، اختر الأنواع التي تُنزَّل تلقائيًا:" }));
  const mkType = (key, label) => mediaCard.append(srow(label, "", swtch(settings.autodl && settings.dl[key], (v) => { settings.dl[key] = v; saveSettings(); }, !settings.autodl)));
  mkType("image", "الصور");
  mkType("sticker", "الملصقات");
  mkType("voice", "الرسائل الصوتية");
  pg.append(mediaCard);

  // الإشعارات
  const notif = scard("الإشعارات",
    srow("صوت التنبيه داخل التطبيق", "نغمة خفيفة عند وصول رسالة والتطبيق مفتوح", swtch(settings.sound, (v) => { settings.sound = v; saveSettings(); })));
  if (IN_APP && BAT()) addBatteryControls(notif);
  if (IN_APP && LN()) addLocalNotifControls(notif);
  else if (PUSH) addPushControls(notif);
  else notif.append(el("small", { className: "sub", textContent: "إشعارات الخلفية (عند إغلاق التطبيق) غير مفعّلة هنا بعد." }));
  pg.append(notif);

  // الرسائل المحفوظة
  pg.append(scard("الرسائل المحفوظة",
    srow("المحفوظة بنجمة", "رسائل حفظتها من أي محادثة، تصل إليها من هنا", el("button", { textContent: "فتح", onclick: showStarred }))));

  // الخصوصية
  const onlineT = swtch(me.show_online !== false, async (v) => {
    const { error } = await sb.from("profiles").update({ show_online: v }).eq("id", me.id);
    if (error) return;
    me.show_online = v; if (profiles[me.id]) profiles[me.id].show_online = v;
  });
  pg.append(scard("الخصوصية",
    srow("إظهار حالة الاتصال", "إذا أوقفتها فلن يرى أصدقاؤك «متصل الآن» ولا آخر ظهور", onlineT)));

  // التخزين والكاش
  const stMsg = el("small", { className: "sub", textContent: "" });
  if (navigator.storage && navigator.storage.estimate) navigator.storage.estimate().then((e) => { if (e && e.usage != null) stMsg.textContent = `التطبيق مستخدم حوالي ${(e.usage / 1048576).toFixed(1)} ميغابايت على هذا الجهاز`; }).catch(() => {});
  const clr = el("button", { textContent: "مسح الكاش" });
  clr.onclick = async () => {
    urlCache.clear();
    try { if (window.caches) { const ks = await caches.keys(); await Promise.all(ks.map((k) => caches.delete(k))); } } catch {}
    clr.textContent = "تم المسح"; setTimeout(() => (clr.textContent = "مسح الكاش"), 1500);
  };
  pg.append(scard("التخزين والكاش", srow("مسح ذاكرة التخزين المؤقت", "يمسح الصور والملفات المحمّلة مؤقتًا — رسائلك لا تُحذف", clr), stMsg));

  // الأمان
  pg.append(scard("الأمان", srow("كود الاسترجاع", "تحتاجه إذا نسيت كلمة السر. ولّد كودًا جديدًا واحفظه.", el("button", { textContent: "كود جديد", onclick: () => showNewRecovery(false) }))));

  // الأدمن
  if (me.is_admin) pg.append(scard("الأدمن",
    srow("أكواد الدعوة", "ولّد أكواد تسجيل جديدة وتابعها", el("button", { className: "primary", textContent: "فتح الأكواد", onclick: showInvites })),
    srow("إعادة تعيين كلمة السر", "ابحث باسم المستخدم، راجع أجهزته، وأصدر كودًا للدعم", el("button", { className: "primary", textContent: "فتح", onclick: showAdminReset }))));

  // حذف الحساب
  if (me) {
    const del = el("button", { className: "danger wide", textContent: "حذف حسابي نهائيًا" });
    del.onclick = () => {
      const warn = el("p", { className: "sub", textContent: "سيُحذف حسابك ورسائلك وحالاتك وبلاغاتك نهائيًا. لا يمكن الرجوع بعد هذا." });
      const inp = el("input", { placeholder: 'اكتب اسم المستخدم للتأكيد' });
      inp.setAttribute("dir", "ltr");
      const err = el("p", { className: "err" });
      const go = el("button", { className: "danger", textContent: "حذف نهائي" });
      go.onclick = async () => {
        if (inp.value.trim().toLowerCase().replace(/^@/, "") !== me.username) { err.textContent = "الاسم غير مطابق"; return; }
        go.disabled = true;
        const { error } = await sb.rpc("delete_my_account");
        if (error) { go.disabled = false; err.textContent = "تعذّر حذف الحساب، حاول لاحقًا"; return; }
        try { await sb.auth.signOut(); } catch {}
      };
      openModal(el("h2", { className: "engrave", textContent: "حذف الحساب" }), warn, inp, err,
        el("div", { className: "row" }, el("button", { textContent: "إلغاء", onclick: closeModal }), go));
    };
    pg.append(scard("منطقة الخطر", srow("حذف الحساب", "يحذف حسابك وبياناتك نهائيًا", del)));
  }

  // خروج
  const lo = el("button", { className: "danger wide", textContent: "تسجيل الخروج" });
  lo.onclick = async () => { try { if (fcmToken) await sb.from("push_tokens").delete().eq("token", fcmToken); } catch {} await sb.auth.signOut(); };
  pg.append(scard("", lo));
  const ORDER = ["الحساب", "المظهر", "الإشعارات", "الخصوصية", "الأمان", "الوسائط والتنزيل التلقائي", "الرسائل المحفوظة", "التخزين والكاش", "الأدمن", ""];
  const rank = (n) => { const t = n.querySelector("h3"), i = ORDER.indexOf(t ? t.textContent : ""); return i < 0 ? 50 : i; };
  [...pg.children].map((n, i) => [n, rank(n), i]).sort((a, b) => a[1] - b[1] || a[2] - b[2]).forEach(([n]) => pg.append(n));
}
function addPushControls(card) {
  const nb = el("button", { textContent: "إشعارات الخلفية" });
  const nmsg = el("p", { className: "sub" });
  if (!pushOK()) { nb.disabled = true; nmsg.textContent = IN_APP ? "إشعارات تطبيق أندرويد تحتاج إلى إعداد Firebase (غير مفعّلة بعد)." : "هذا المتصفح لا يدعم الإشعارات. افتح الموقع في كروم (أندرويد) أو Safari بعد «إضافة إلى الشاشة الرئيسية» (آيفون) وفعّلها من هناك."; }
  else pushSub().then((s) => { nb.textContent = s && Notification.permission === "granted" ? "إيقاف إشعارات الخلفية على هذا الجهاز" : "تفعيل إشعارات الخلفية على هذا الجهاز"; nb.dataset.on = s && Notification.permission === "granted" ? "1" : ""; });
  nb.onclick = async () => {
    nb.disabled = true;
    if (nb.dataset.on) { await disablePush(); nb.dataset.on = ""; nb.textContent = "تفعيل إشعارات الخلفية على هذا الجهاز"; nmsg.textContent = "تم الإيقاف"; }
    else {
      const r = await enablePush();
      if (r === "ok") { nb.dataset.on = "1"; nb.textContent = "إيقاف إشعارات الخلفية على هذا الجهاز"; nmsg.textContent = "تم التفعيل. ستصلك الإشعارات عند إغلاق التطبيق."; }
      else nmsg.textContent = r === "denied" ? "تم رفض الإذن. فعّله من إعدادات المتصفح." : "لم تنجح العملية، حاول لاحقًا.";
    }
    nb.disabled = false;
  };
  card.append(el("div", { className: "srow" }, el("div", { className: "grow" }, el("b", { textContent: "إشعارات الخلفية" }), nmsg), nb));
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
      acts.append(el("button", { textContent: IN_APP ? "نسخ الكود" : "رابط", onclick: async (e) => { try { await navigator.clipboard.writeText(link); e.target.textContent = "تم النسخ"; } catch { prompt("انسخ الرابط", link); } } }), " ",
        el("button", { className: "danger", textContent: "إلغاء", onclick: async () => { await sb.rpc("revoke_invite", { icode: i.code }); showInvites(); } }));
    }
    row.append(acts); ul.append(row);
  });
  if (!data || !data.length) ul.append(el("li", { textContent: "لا توجد أكواد" }));
  const n = el("input", { type: "number", min: 1, max: 100, value: 1, placeholder: "عدد الاستخدامات" });
  const note = el("input", { placeholder: "ملاحظة (مثلاً: لمن الكود)", maxLength: 60 });
  const add = el("button", { className: "primary", textContent: "ولّد كودًا جديدًا" });
  add.onclick = async () => { add.disabled = true; await sb.rpc("create_invite", { uses_allowed: Number(n.value) || 1, memo: note.value }); showInvites(); };
  openModal(el("h2", { className: "engrave", textContent: "أكواد الدعوة" }), error ? el("p", { className: "err", textContent: "تعذّر تحميل الأكواد" }) : "", ul,
    el("small", { className: "sub", textContent: "عدد الاستخدامات" }), n, note, add, el("div", { className: "sheet" }, el("button", { textContent: "إغلاق", onclick: closeModal })));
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
  if (file.size > 8 * 1024 * 1024) { alert("الصورة كبيرة جدًا، جرّب صورة أصغر"); return; }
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
        const u2 = await sb.rpc("set_my_avatar", { path });
        if (u2.error) throw u2.error;
        me.avatar_path = path; if (profiles[me.id]) profiles[me.id].avatar_path = path;
        if (old) { try { await sb.storage.from("avatars").remove([old]); } catch {} }
        URL.revokeObjectURL(url);
        refreshSettings(); renderConvs(); renderFriendList(); if (current) updateHeader(false);
        closeModal();
      } catch (ex) { msg.textContent = "تعذّر رفع الصورة، حاول مرة أخرى"; save.disabled = false; }
    };
    openModal(el("h2", { className: "engrave", textContent: "قصّ الصورة" }), stage,
      el("small", { className: "sub", textContent: "اسحب الصورة وكبّرها أو صغّرها حتى تضبطها" }), zoom, msg,
      el("div", { className: "sheet" }, save, el("button", { textContent: "إلغاء", onclick: () => { URL.revokeObjectURL(url); closeModal(); } })));
  };
  img.onerror = () => { URL.revokeObjectURL(url); alert("هذا الملف ليس صورة صالحة"); };
  img.src = url;
}

(function () {
  const m = /invite=([A-Za-z0-9-]+)/.exec(location.hash || "");
  if (m) { setMode("signup"); $("f-invite").value = m[1].toUpperCase(); }
})();

// ---------- nav (bottom glass bar) ----------
function nav(tab) {
  if (tab === "calls") { toast("المكالمات قريبًا"); return; }
  ["chats", "friends", "settings"].forEach((t) => {
    const p = $("pane-" + t);
    const show = t === tab;
    p.classList.toggle("hidden", !show);
    if (show) { p.classList.remove("pane-in"); void p.offsetWidth; p.classList.add("pane-in"); clearTimeout(p._pt); p._pt = setTimeout(() => p.classList.remove("pane-in"), 700); }
  });
  document.querySelectorAll("#bbar button").forEach((b) => b.classList.toggle("active", b.dataset.tab === tab));
  $("fab").classList.toggle("hidden", tab !== "chats");
  if (tab === "friends") { renderFriendList(); loadFriends(); }
  if (tab === "settings") renderSettings();
}
document.querySelectorAll("#bbar button").forEach((b) => (b.onclick = () => nav(b.dataset.tab)));
$("fab").onclick = () => {
  openModal(el("h2", { className: "engrave", textContent: "جديد" }),
    el("div", { className: "sheet" },
      el("button", { className: "primary", textContent: "محادثة جديدة", onclick: () => { closeModal(); nav("friends"); } }),
      el("button", { textContent: "مجموعة جديدة", onclick: () => { closeModal(); openNewGroup(); } }),
      el("button", { textContent: "إلغاء", onclick: closeModal })));
};
let chatQuery = "", chipFilter = "all", gsTimer = null;
$("chat-filter").addEventListener("input", () => {
  chatQuery = $("chat-filter").value.trim();
  renderConvs();
  clearTimeout(gsTimer); gsTimer = setTimeout(globalSearch, 400);
});
async function globalSearch() {
  const q = chatQuery, ul = $("global-results");
  if (!ul) return;
  ul.replaceChildren();
  if (!me || q.length < 2) { ul.classList.add("hidden"); return; }
  const esc = q.replace(/[\\%_]/g, (ch) => "\\" + ch);
  const { data } = await sb.from("messages").select("id,conversation_id,sender_id,body").eq("kind", "text").is("deleted_at", null).ilike("body", `%${esc}%`).order("id", { ascending: false }).limit(15);
  if (q !== chatQuery) return;
  if (!data || !data.length) { ul.classList.add("hidden"); return; }
  await cacheProfiles(data.map((m) => m.sender_id).filter((id) => !profiles[id]));
  ul.append(el("li", { className: "gs-head", textContent: "في الرسائل:" }));
  data.forEach((m) => {
    const c = convs.find((x) => x.id === m.conversation_id);
    const li = el("li", { className: "click" }, el("span", { className: "grow" },
      el("span", { textContent: m.body.slice(0, 80) }),
      el("small", { textContent: (c ? c.title : "") + " · " + (m.sender_id === me.id ? "أنت" : profiles[m.sender_id]?.display_name || "") })));
    li.onclick = async () => {
      ul.classList.add("hidden");
      openConv(m.conversation_id);
      let t = null;
      for (let i = 0; i < 25 && !t; i++) { await fetchMsgs(); t = $("m-" + m.id); if (!t) await new Promise((r) => setTimeout(r, 150)); }
      if (t) { t.scrollIntoView({ block: "center", behavior: "smooth" }); t.classList.add("flash"); setTimeout(() => t.classList.remove("flash"), 1500); }
    };
    ul.append(li);
  });
  ul.classList.remove("hidden");
}
document.querySelectorAll(".chip-f").forEach((b) => (b.onclick = () => {
  chipFilter = b.dataset.f;
  document.querySelectorAll(".chip-f").forEach((x) => x.classList.toggle("active", x === b));
  renderConvs();
}));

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
    else return "الطلب موجود مسبقًا";
    await loadFriends();
    return "أصبحتما صديقين";
  }
  await loadFriends();
  return "تم إرسال الطلب";
}

$("add-form").onsubmit = async (e) => {
  e.preventDefault();
  const u = $("add-user").value.trim().toLowerCase().replace(/^@/, "");
  const msg = $("add-msg"); msg.textContent = "";
  if (!u) return;
  const { data: p } = await sb.from("profiles").select("*").eq("username", u).maybeSingle();
  if (!p) { msg.textContent = "لا يوجد مستخدم بهذا الاسم"; return; }
  if (p.id === me.id) { msg.textContent = "هذا أنت"; return; }
  profiles[p.id] = p;
  msg.textContent = await sendRequest(p.id);
  $("add-user").value = "";
};

// profile card (used from group info, friends list and the chat header)
async function loadSharedMedia(uid, box) {
  const c = convs.find((x) => x.kind !== "group" && x.other && x.other.id === uid);
  if (!c) return;
  const { data } = await sb.from("messages").select("id,kind,media_path").eq("conversation_id", c.id).in("kind", ["image", "video"]).is("deleted_at", null).order("id", { ascending: false }).limit(24);
  const items = (data || []).filter((m) => m.media_path);
  if (!items.length) return;
  box.append(el("h3", { className: "ptitle", textContent: "الوسائط المرسلة" }));
  const grid = el("div", { className: "mgrid" });
  items.forEach((m) => {
    if (m.kind === "image") {
      const img = el("img", { className: "mthumb", alt: "صورة", loading: "lazy" });
      signedUrl(m.media_path, "media").then((u) => { img.src = u; });
      img.onclick = () => { $("lightbox").querySelector("img").src = img.src; $("lightbox").classList.remove("hidden"); };
      grid.append(img);
    } else {
      const v = el("video", { className: "mthumb", muted: true, preload: "metadata" });
      signedUrl(m.media_path, "media").then((u) => { v.src = u; });
      v.onclick = () => { closeModal(); openConv(c.id); };
      grid.append(v);
    }
  });
  box.append(grid);
}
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
      actions.append(el("button", { className: "primary", textContent: "قبول طلب الصداقة", onclick: async () => { await sb.from("friendships").update({ status: "accepted" }).eq("id", rel.id); await loadFriends(); msg.textContent = "أصبحتما صديقين"; actions.replaceChildren(); } }));
    } else {
      actions.append(el("p", { className: "sub", textContent: "طلب الصداقة بانتظار القبول" }));
    }
  }
  let blk = null;
  if (uid !== me.id) {
    blk = el("button", { className: iBlocked.has(uid) ? "" : "danger", textContent: iBlocked.has(uid) ? "إلغاء الحظر" : "حظر المستخدم" });
    blk.onclick = async () => {
      blk.disabled = true;
      if (iBlocked.has(uid)) await sb.from("blocks").delete().eq("blocker", me.id).eq("blocked", uid);
      else await sb.from("blocks").insert({ blocker: me.id, blocked: uid });
      await loadBlocks();
      if (current) { updateHeader(false); voiceUI("idle"); }
      closeModal();
      renderConvs();
    };
  }
  if (me.is_admin && uid !== me.id) actions.append(el("button", { textContent: "الأجهزة والجلسات", onclick: () => adminDevices(uid) }));
  actions.append(el("button", { textContent: "إغلاق", onclick: closeModal }));
  if (blk) actions.append(blk);
  const avBig = el("div", { className: "center" }, avatarNode(p, "big"));
  avBig.style.cursor = "zoom-in";
  avBig.onclick = () => { const im = avBig.querySelector("img"); if (im && im.src) { $("lightbox").querySelector("img").src = im.src; $("lightbox").classList.remove("hidden"); } };
  const mediaBox = el("div", { className: "pmedia" });
  if (uid !== me.id) loadSharedMedia(uid, mediaBox);
  openModal(
    avBig,
    el("h2", { className: "engrave", textContent: p.display_name }),
    el("p", { className: "sub", textContent: "@" + p.username }), ...(p.bio ? [el("p", { className: "sub bio", textContent: p.bio })] : []), mediaBox,
    el("p", {}, el("span", { className: "dot" + (isOnline(profiles[uid]) ? " on" : "") }), statusText(profiles[uid])),
    msg, actions);
}

// ---------- reports ----------
async function showReports() {
  const admin = !!me.is_admin;
  const list = el("div");
  const err = el("p", { className: "err" });
  const reload = async () => {
    list.replaceChildren();
    const { data, error } = await sb.from("reports").select("*").order("id", { ascending: false }).limit(50);
    if (error) { err.textContent = "تعذّر تحميل البلاغات: " + (error.message || error.code || ""); return; }
    err.textContent = "";
    if (!data || !data.length) { list.append(el("p", { className: "empty", textContent: "لا توجد بلاغات" })); return; }
    data.forEach((r) => {
      const card = el("div", { className: "repcard" }, el("p", { textContent: r.body }), el("small", { className: "sub", textContent: fmtList(r.created_at) }));
      if (admin) {
        const rta = el("textarea", { rows: 2, maxLength: 1000, placeholder: "الرد — يظهر للمستخدم باسم «دعم البلاغات»" });
        rta.value = r.reply || "";
        const rb = el("button", { textContent: r.reply ? "تحديث الرد" : "رد" });
        rb.onclick = async () => {
          rb.disabled = true;
          await sb.from("reports").update({ reply: rta.value.trim(), replied_at: new Date().toISOString() }).eq("id", r.id);
          rb.disabled = false; reload();
        };
        card.append(rta, rb);
      } else if (r.reply) {
        card.append(el("div", { className: "reprep" }, el("b", { textContent: "دعم البلاغات" }), el("p", { textContent: r.reply })));
      }
      list.append(card);
    });
  };
  const kids = [el("h2", { className: "engrave", textContent: "البلاغات" }), err];
  if (!admin) {
    const ta = el("textarea", { rows: 5, maxLength: 1000, placeholder: "اكتب بلاغك هنا" });
    const send = el("button", { className: "primary", textContent: "إرسال البلاغ" });
    send.onclick = async () => {
      const b = ta.value.trim(); if (!b) return;
      send.disabled = true;
      const { error } = await sb.from("reports").insert({ reporter: me.id, body: b });
      send.disabled = false;
      if (error) { err.textContent = "تعذّر إرسال البلاغ"; return; }
      ta.value = ""; reload();
    };
    kids.push(ta, send);
  }
  kids.push(list, el("button", { textContent: "إغلاق", onclick: closeModal }));
  openModal(...kids);
  reload();
}
$("report-link").onclick = () => showReportEntry();

// ---------- admin: user devices ----------
// ---------- admin-issued password reset ----------
function arDevRow(d) {
  const ua = deviceLabel(d.device);
  const last = d.last_seen ? "آخر نشاط: " + fmtList(d.last_seen) : "لا نشاط مسجّل";
  return el("li", {}, el("span", { className: "grow" }, el("b", { textContent: ua }), el("small", { textContent: last })));
}
function arStatus(t) {
  return t === "used" ? "استُخدم" : (t === "expired" ? "انتهى بلا استخدام" : "لم يُستخدم بعد");
}
async function showAdminReset() {
  const q = el("input", { placeholder: "اسم المستخدم", autocapitalize: "none" });
  q.setAttribute("dir", "ltr");
  const err = el("p", { className: "err" });
  const res = el("div", { className: "col" });
  const log = el("div", { className: "col" });
  const search = el("button", { className: "primary", textContent: "بحث" });

  const loadLog = async () => {
    log.replaceChildren();
    const { data, error } = await sb.rpc("admin_reset_log");
    if (error) { log.append(el("p", { className: "empty", textContent: "تعذّر تحميل السجل" })); return; }
    if (!data || !data.length) { log.append(el("p", { className: "empty", textContent: "لا أكواد صادرة بعد" })); return; }
    const ul = el("ul", { className: "list" });
    data.forEach((r) => {
      ul.append(el("li", {}, el("span", { className: "grow" },
        el("b", { textContent: "@" + (r.target_username || "—") }),
        el("small", { textContent: fmtList(r.created_at) + " · أصدره @" + (r.admin_username || "—") + " · " + arStatus(r.status) }))));
    });
    log.append(ul);
  };

  const issue = (username) => {
    const btn = el("button", { className: "primary", textContent: "إصدار كود إعادة تعيين" });
    btn.onclick = async () => {
      btn.disabled = true;
      const { data, error } = await sb.rpc("admin_issue_reset", { p_username: username });
      btn.disabled = false;
      if (error || !data) { err.textContent = "تعذّر إصدار الكود"; return; }
      err.textContent = "";
      const box = el("div", { className: "code-box", textContent: data.code });
      box.setAttribute("dir", "ltr");
      const cp = el("button", { textContent: "نسخ الكود" });
      cp.onclick = async () => { try { await navigator.clipboard.writeText(data.code); cp.textContent = "تم النسخ"; } catch { cp.textContent = "انسخه يدويًا"; } };
      openModal(el("h2", { className: "engrave", textContent: "كود إعادة التعيين" }),
        el("p", { className: "sub", textContent: "أعطِ هذا الكود للشخص عبر واتساب أو مكالمة. يظهر مرة واحدة فقط، يُستخدم مرة واحدة، وينتهي بعد ٢٤ ساعة." }),
        box,
        el("p", { className: "sub", textContent: "لما يدخله في «نسيت كلمة السر» بيُطلب منه كلمة سر جديدة، وبتنقطع كل جلساته الثانية على الحساب." }),
        el("div", { className: "sheet" }, cp, el("button", { className: "primary", textContent: "تم", onclick: () => { closeModal(); loadLog(); } })));
      loadLog();
    };
    return btn;
  };

  const showAccount = (u) => {
    res.replaceChildren();
    const card = el("section", { className: "scard" },
      el("h3", { textContent: u.display_name || u.username }),
      el("p", { className: "sub", textContent: "@" + u.username + (u.is_admin ? " · أدمن" : "") + (u.last_sign_in ? " · آخر دخول: " + fmtList(u.last_sign_in) : "") }));
    const devs = el("ul", { className: "list" });
    if (!u.devices || !u.devices.length) devs.append(el("p", { className: "empty", textContent: "لا جلسات نشطة" }));
    else u.devices.forEach((d) => devs.append(arDevRow(d)));
    if (u.registered && u.registered.length) {
      u.registered.forEach((r) => {
        const nm = r.platform === "android" ? "تطبيق Chat.ra على أندرويد" : r.platform;
        devs.append(el("li", {}, el("span", { className: "grow" }, el("b", { textContent: nm }),
          el("small", { textContent: "آخر تسجيل للجهاز: " + (r.last_seen ? fmtList(r.last_seen) : "—") }))));
      });
    }
    card.append(el("h3", { textContent: "الأجهزة" }), devs, issue(u.username));
    res.append(card);
  };

  const run = async () => {
    const name = q.value.trim().replace(/^@/, "");
    err.textContent = "";
    res.replaceChildren();
    if (!name) { err.textContent = "اكتب اسم المستخدم"; return; }
    search.disabled = true;
    const { data, error } = await sb.rpc("admin_user_lookup", { p_q: name });
    search.disabled = false;
    if (error || !data) { err.textContent = "تعذّر البحث"; return; }
    if (!data.found) {
      err.textContent = "لا يوجد حساب بهذا الاسم";
      if (data.suggestions && data.suggestions.length) {
        const ul = el("ul", { className: "list" });
        data.suggestions.forEach((s) => {
          const b = el("button", { textContent: "@" + s.username + (s.display_name ? " · " + s.display_name : "") });
          b.onclick = () => { q.value = s.username; run(); };
          ul.append(el("li", {}, b));
        });
        res.append(ul);
      }
      return;
    }
    showAccount(data);
  };
  search.onclick = run;
  q.onkeydown = (e) => { if (e.key === "Enter") run(); };

  openModal(el("h2", { className: "engrave", textContent: "إعادة تعيين كلمة السر" }),
    el("p", { className: "sub", textContent: "ابحث باسم المستخدم، تحقق من أجهزته مع الشخص نفسه، وبعدها أصدر كودًا." }),
    el("div", { className: "row" }, q, search),
    err, res,
    el("h3", { textContent: "سجل الأكواد" }), log,
    el("div", { className: "sheet" }, el("button", { textContent: "إغلاق", onclick: closeModal })));
  loadLog();
}

function deviceLabel(ua) {
  if (!ua) return "جهاز غير معروف";
  const os = /android/i.test(ua) ? "أندرويد" : (/iphone|ipad/i.test(ua) ? "آيفون" : (/windows/i.test(ua) ? "ويندوز" : (/mac os x|macintosh/i.test(ua) ? "ماك" : (/linux/i.test(ua) ? "لينكس" : "نظام غير معروف"))));
  const br = /wv\)|capacitor/i.test(ua) ? "تطبيق Chat.ra" : (/edg\//i.test(ua) ? "متصفح Edge" : (/chrome\//i.test(ua) ? "متصفح Chrome" : (/firefox\//i.test(ua) ? "متصفح Firefox" : (/safari\//i.test(ua) ? "متصفح Safari" : ""))));
  return br ? br + " على " + os : os;
}
async function adminDevices(uid) {
  const list = el("ul", { className: "list" });
  openModal(el("h2", { className: "engrave", textContent: "الأجهزة والجلسات" }), list, el("button", { textContent: "إغلاق", onclick: closeModal }));
  const { data, error } = await sb.rpc("admin_list_devices", { uid });
  list.replaceChildren();
  if (error || !data || !data.length) { list.append(el("p", { className: "empty", textContent: "لا توجد جلسات نشطة" })); return; }
  data.forEach((d) => {
    const kick = el("button", { className: "danger", textContent: "طرد" });
    kick.onclick = async () => {
      kick.disabled = true;
      await sb.rpc("admin_kick_device", { p_session: d.session_id });
      adminDevices(uid);
    };
    const ua = deviceLabel(d.user_agent);
    list.append(el("li", {}, el("span", { className: "grow" }, el("b", { textContent: ua }), el("small", { textContent: "آخر نشاط: " + fmtList(d.updated_at) })), kick));
  });
}

// ---------- conversations ----------
async function loadSummary() {
  const { data } = await sb.rpc("unread_summary");
  summary = {};
  (data || []).forEach((r) => (summary[r.conversation_id] = { unread: Number(r.unread) || 0, last_at: r.last_at, last_id: r.last_id, last_kind: r.last_kind, last_body: r.last_body, last_sender: r.last_sender, last_deleted: r.last_deleted, mentions: Number(r.mentions) || 0 }));
  // delivery catch-up: messages that arrived while the app was closed count as delivered once the device sees them
  (data || []).forEach((r) => { if (r.last_id) markDelivered(r.conversation_id, r.last_id); });
}
function sortConvs() {
  const t = (c) => new Date((summary[c.id] && summary[c.id].last_at) || c.created_at).getTime();
  const pin = (c) => (prefs[c.id]?.pinned ? 1 : 0);
  convs.sort((x, y) => pin(y) - pin(x) || t(y) - t(x));
}
async function loadPrefs() {
  const { data } = await sb.from("conv_prefs").select("*");
  prefs = {};
  (data || []).forEach((r) => (prefs[r.conversation_id] = { pinned: r.pinned, muted: r.muted, archived: r.archived, hidden_at: r.hidden_at }));
}
async function loadBlocks() {
  const { data } = await sb.from("blocks").select("*");
  iBlocked = new Set(); blockedMe = new Set();
  (data || []).forEach((b) => { if (b.blocker === me.id) iBlocked.add(b.blocked); else if (b.blocked === me.id) blockedMe.add(b.blocker); });
}
async function loadStars() {
  const { data } = await sb.from("stars").select("message_id");
  stars = new Set((data || []).map((r) => r.message_id));
}
function convBlocked() {
  const c = curConv();
  if (!c || c.kind === "group") return false;
  const o = c.members.find((x) => x !== me.id);
  return !!(o && (iBlocked.has(o) || blockedMe.has(o)));
}
async function loadConvs() {
  if (!me) return;
  const [{ data: cs }, { data: ms }] = await Promise.all([sb.from("conversations").select("*"), sb.from("members").select("*")]);
  await Promise.all([loadSummary(), loadPrefs()]);
  const byConv = {}, rolesByConv = {};
  (ms || []).forEach((m) => { (byConv[m.conversation_id] ||= []).push(m.user_id); (rolesByConv[m.conversation_id] ||= {})[m.user_id] = m.role; });
  await cacheProfiles(Object.values(byConv).flat().filter((id) => !profiles[id]));
  convs = (cs || []).map((c) => {
    const others = (byConv[c.id] || []).filter((id) => id !== me.id).map((id) => profiles[id]).filter(Boolean);
    return { ...c, members: byConv[c.id] || [], roles: rolesByConv[c.id] || {}, other: others[0], title: c.kind === "group" ? c.name : (others[0]?.display_name || "محادثة") };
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
const mentionsOf = (c) => (c.id === current ? 0 : (summary[c.id]?.mentions || 0));
const isConvHidden = (c) => { const h = prefs[c.id]?.hidden_at; if (!h) return false; const la = summary[c.id]?.last_at; return !la || !(new Date(la).getTime() > new Date(h).getTime()); };
function syncAppBadge(total) {
  try {
    const B = window.Capacitor && Capacitor.Plugins && Capacitor.Plugins.Badge;
    if (!B) return;
    if (total > 0) B.set({ count: total }); else B.clear();
  } catch {}
}
function updateTitleBadge() {
  const n = convs.reduce((a, c) => a + ((prefs[c.id]?.muted || isConvHidden(c)) ? 0 : unreadOf(c)), 0);
  document.title = (n ? `(${n}) ` : "") + "Chat.ra";
  if (typeof syncAppBadge === "function") syncAppBadge(n);
}
function listSnippet(s) {
  if (!s || !s.last_id) return "";
  let txt;
  if (s.last_deleted) txt = "رسالة محذوفة";
  else if (s.last_kind === "sticker") txt = "ملصق";
  else if (s.last_kind === "image") txt = "صورة";
  else if (s.last_kind === "voice") txt = "رسالة صوتية";
  else if (s.last_kind === "file") txt = "ملف";
  else if (s.last_kind === "location") txt = "موقع";
  else if (s.last_kind === "poll") txt = "استطلاع";
  else txt = s.last_body || "";
  if (txt.length > 60) txt = txt.slice(0, 60) + "…";
  return txt;
}
function fmtList(d) {
  if (!d) return "";
  const dt = new Date(d), now = new Date(nowMs());
  if (dt.toDateString() === now.toDateString()) return fmt(dt);
  if (new Date(now.getTime() - 864e5).toDateString() === dt.toDateString()) return "أمس";
  return dt.toLocaleDateString("ar", { day: "numeric", month: "short" });
}
function convVisible(c) {
  if (isConvHidden(c)) return false;
  const arch = !!prefs[c.id]?.archived;
  if (chipFilter === "archived") { if (!arch) return false; }
  else if (arch) return false;
  if (chipFilter === "unread" && !unreadOf(c)) return false;
  if (chipFilter === "groups" && c.kind !== "group") return false;
  if (chipFilter === "pinned" && !prefs[c.id]?.pinned) return false;
  if (chatQuery && !c.title.includes(chatQuery)) return false;
  return true;
}
let convSig = "";
function renderConvs() {
  const ul = $("chat-list");
  if (typeof paintStatusStrip === "function") paintStatusStrip();
  const hasTk = typeof myTicket !== "undefined" && myTicket && typeof ticketRow === "function";
  if (hasTk) ul.dataset.ticket = "1";
  const tkTime = hasTk ? new Date(myTicket.lastAt || myTicket.created_at || 0).getTime() : 0;
  let tkPlaced = !hasTk;
  const vis = convs.filter(convVisible);
  const sig = JSON.stringify([chipFilter, current, hasTk ? tkTime : 0, vis.map((c) => { const s = summary[c.id] || {}; const pr = prefs[c.id] || {}; return [c.id, c.title, c.other && c.other.avatar_path, c.avatar_path, s.last_id, s.last_at, s.last_kind, s.last_deleted, s.last_sender, unreadOf(c), mentionsOf(c), pr.pinned, pr.muted, c.kind !== "group" && isOnline(c.other) ? 1 : 0]; })]);
  if (sig === convSig && ul.children.length === vis.length + (hasTk ? 1 : 0)) { updateTitleBadge(); return; }
  convSig = sig;
  const sc = ul.closest("section") || ul.parentElement;
  const st = sc ? sc.scrollTop : 0;
  ul.replaceChildren();
  vis.forEach((c) => {
    if (!tkPlaced) {
      const cTime = new Date((summary[c.id] && summary[c.id].last_at) || 0).getTime();
      if (!(cTime > tkTime)) { ul.append(ticketRow()); tkPlaced = true; }
    }
    const u = unreadOf(c);
    const s = summary[c.id];
    const pr = prefs[c.id] || {};
    const av = c.kind === "group" ? grpAvatarNode(c) : avatarNode(c.other);
    const avw = el("span", { className: "avwrap" }, av);
    if (c.kind !== "group" && isOnline(c.other)) avw.append(el("i", { className: "onl" }));
    let prev = listSnippet(s);
    if (prev && s.last_sender === me.id) prev = "أنت: " + prev;
    else if (prev && c.kind === "group" && s.last_sender) { const n = profiles[s.last_sender]?.display_name; if (n) prev = n.split(" ")[0] + ": " + prev; }
    const meta = el("span", { className: "cmeta" }, el("small", { className: "ctime", textContent: fmtList(s && s.last_at) }));
    if (mentionsOf(c)) meta.append(el("span", { className: "mnt" + (pr.muted ? " muted" : ""), textContent: "@" }));
    if (u) meta.append(el("span", { className: "unread" + (pr.muted ? " muted" : ""), textContent: u > 99 ? "99+" : String(u) }));
    const ico = el("i", { className: "cico" });
    ico.innerHTML = (pr.pinned ? SVG_PIN : "") + (pr.muted ? SVG_MUTE : "");
    const li = el("li", { className: "click crow" + (c.id === current ? " sel" : "") + (u ? " has-unread" : "") },
      avw,
      el("span", { className: "grow ctext" },
        el("span", { className: "cname" }, el("b", { textContent: c.title }), ico),
        el("small", { className: "csnip", textContent: prev })),
      meta);
    li.onclick = () => openConv(c.id);
    ul.append(li);
  });
  if (!tkPlaced) ul.append(ticketRow());
  const emp = $("chats-empty");
  emp.classList.toggle("hidden", vis.length > 0);
  if (sc) sc.scrollTop = st;
  emp.textContent = convs.length ? (chipFilter === "archived" ? "لا توجد محادثات مؤرشفة" : "لا شيء ضمن هذا التصنيف") : "لا توجد محادثات. أضف صديقًا من «الأشخاص» وابدأ.";
  updateTitleBadge();
}
async function openDirect(uid) {
  const { data, error } = await sb.rpc("start_direct", { other: uid });
  if (error) { alert("تعذّر فتح المحادثة"); return; }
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
    $("chat-avatar").replaceChildren(grpAvatarNode(c));
  } else {
    const oid = ids[0];
    const blk = oid && (iBlocked.has(oid) || blockedMe.has(oid));
    $("chat-status").textContent = blk ? "محظور" : statusText(profiles[oid]);
    $("chat-avatar").replaceChildren(avatarNode(profiles[oid]));
  }
}
$("conv-menu").onclick = () => {
  const c = curConv(); if (!c) return;
  const pr = prefs[c.id] || {};
  const pin = el("button", { textContent: pr.pinned ? "إلغاء التثبيت" : "تثبيت المحادثة" });
  pin.onclick = async () => { closeModal(); await sb.rpc("set_pref", { cid: c.id, p_pinned: !pr.pinned }); await loadPrefs(); sortConvs(); renderConvs(); };
  const mute = el("button", { textContent: pr.muted ? "إلغاء الكتم" : "كتم الإشعارات" });
  mute.onclick = async () => { closeModal(); await sb.rpc("set_pref", { cid: c.id, p_muted: !pr.muted }); await loadPrefs(); renderConvs(); };
  const arch = el("button", { textContent: pr.archived ? "إلغاء الأرشفة" : "أرشفة المحادثة" });
  arch.onclick = async () => { closeModal(); await sb.rpc("set_pref", { cid: c.id, p_archived: !pr.archived }); await loadPrefs(); sortConvs(); renderConvs(); };
  const dis = el("button", { textContent: "رسائل مؤقتة" + (c.disappear_seconds ? " (" + disLabel(c.disappear_seconds) + ")" : "") });
  dis.onclick = () => showDisappear(c);
  const med = el("button", { textContent: "الوسائط والملفات" });
  med.onclick = () => showMedia(c);
  const sch = el("button", { textContent: "جدولة رسالة" });
  sch.onclick = () => showScheduler(c);
  const del = el("button", { className: "danger", textContent: "حذف المحادثة" });
  del.onclick = async () => {
    if (!del.dataset.armed) { del.dataset.armed = "1"; del.textContent = "تأكيد الحذف"; return; }
    del.disabled = true;
    await sb.rpc("hide_conversation", { cid: c.id });
    await loadPrefs(); closeModal();
    if (current === c.id) $("back").click();
    renderConvs();
  };
  openModal(el("h2", { className: "engrave", textContent: c.title }), el("div", { className: "sheet" }, med, pin, mute, arch, dis, sch, del, el("button", { textContent: "إغلاق", onclick: closeModal })));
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
  if (!data || !data.length) { ul.append(el("li", { textContent: "لا نتائج" })); return; }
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
  const isAdmin = c.created_by === me.id || (c.roles && c.roles[me.id] === "admin");
  const msg = el("p", { className: "err" });
  const ul = el("ul", { className: "list" });
  c.members.map((id) => profiles[id]).filter(Boolean).forEach((p) => {
    const isAdm = (c.roles && c.roles[p.id] === "admin") || c.created_by === p.id;
    const li = el("li", { className: "click" },
      avatarNode(p),
      el("span", { className: "grow" }, el("span", { className: "dot" + (isOnline(p) ? " on" : "") }), p.display_name + (p.id === me.id ? " (أنت)" : ""),
        el("small", { textContent: "@" + p.username + (isAdm ? " · أدمن" : "") + " · " + statusText(p) })));
    li.onclick = () => showProfile(p.id);
    if (isAdmin && p.id !== me.id && c.created_by !== p.id) {
      const rm = el("button", { className: "danger", textContent: "إزالة" });
      rm.onclick = async (e) => {
        e.stopPropagation();
        rm.disabled = true;
        const { error } = await sb.rpc("remove_from_group", { cid: c.id, uid: p.id });
        if (error) { msg.textContent = "تعذّرت الإزالة"; rm.disabled = false; return; }
        await loadConvs();
        const nc = convs.find((x) => x.id === c.id);
        if (nc) showGroupInfo(nc);
      };
      li.append(rm);
    }
    ul.append(li);
  });
  const parts = [
    el("div", { className: "center" }, grpAvatarNode(c, "big")),
    el("h2", { className: "engrave", textContent: c.name }),
    el("p", { className: "sub", textContent: c.about ? `${c.about} · ${c.members.length} أعضاء` : `${c.members.length} أعضاء` }), ul];
  if (isAdmin) {
    parts.push(el("div", { className: "row" },
      el("button", { textContent: "تعديل الاسم والوصف", onclick: () => showGroupEdit(c) }),
      el("button", { textContent: "تغيير صورة المجموعة", onclick: () => pickGroupAvatar(c) })));
    const cand = friends.filter((p) => !c.members.includes(p.id));
    parts.push(el("h3", { textContent: "إضافة أعضاء" }));
    const al = el("ul", { className: "list" });
    if (!cand.length) al.append(el("li", { textContent: "جميع أصدقائك موجودون في المجموعة" }));
    cand.forEach((p) => {
      const b = el("button", { className: "primary", textContent: "إضافة" });
      b.onclick = async () => {
        b.disabled = true;
        const { error } = await sb.rpc("add_to_group", { cid: c.id, uid: p.id });
        if (error) { msg.textContent = "تعذّرت إضافته"; b.disabled = false; return; }
        await loadConvs();
        const nc = convs.find((x) => x.id === c.id);
        if (nc) showGroupInfo(nc);
      };
      al.append(el("li", {}, el("span", {}, p.display_name, el("small", { textContent: "@" + p.username })), b));
    });
    parts.push(al);
  }
  parts.push(msg);
  const leave = el("button", { className: "danger", textContent: "مغادرة المجموعة" });
  let larm = false;
  leave.onclick = async () => {
    if (!larm) { larm = true; leave.textContent = "هل أنت متأكد؟ ستغادر المجموعة"; return; }
    leave.disabled = true;
    const { error } = await sb.from("members").delete().eq("conversation_id", c.id).eq("user_id", me.id);
    if (error) { msg.textContent = "لم تنجح العملية"; leave.disabled = false; return; }
    closeModal();
    if (current === c.id) $("back").onclick();
    await loadConvs();
  };
  parts.push(el("div", { className: "sheet" }, leave, el("button", { textContent: "إغلاق", onclick: closeModal })));
  openModal(...parts);
}
function showGroupEdit(c) {
  const name = el("input", { value: c.name || "", maxLength: 60, placeholder: "اسم المجموعة" });
  const about = el("textarea", { maxLength: 200, placeholder: "وصف المجموعة (اختياري)", rows: 3 });
  about.value = c.about || "";
  const err = el("p", { className: "err" });
  const save = el("button", { className: "primary", textContent: "حفظ" });
  save.onclick = async () => {
    save.disabled = true;
    const { error } = await sb.rpc("update_group", { cid: c.id, gname: name.value.trim(), gabout: about.value.trim() });
    if (error) { err.textContent = "تعذّر الحفظ"; save.disabled = false; return; }
    closeModal();
    await loadConvs();
    if (current === c.id) updateHeader(false);
  };
  openModal(el("h2", { className: "engrave", textContent: "تعديل المجموعة" }), name, about, err,
    el("div", { className: "row" }, el("button", { className: "ghost", textContent: "إلغاء", onclick: closeModal }), save));
}
function pickGroupAvatar(c) {
  const inp = el("input", { type: "file", accept: "image/jpeg,image/png,image/webp" });
  inp.style.display = "none";
  inp.onchange = async () => {
    const f = inp.files && inp.files[0]; inp.remove();
    if (!f) return;
    let blob;
    try { blob = await compressImage(f); }
    catch (ex) { alert(ex.message === "input_too_big" ? "الصورة كبيرة جدًا" : ex.message === "too_big" ? "تعذّر تصغير الصورة" : "هذا ليس ملف صورة"); return; }
    const path = `${me.id}/grp-${c.id}-${Date.now()}.jpg`;
    const up = await sb.storage.from("avatars").upload(path, blob, { contentType: "image/jpeg", upsert: true });
    if (up.error) { alert("تعذّر رفع الصورة"); return; }
    const { error } = await sb.rpc("set_group_avatar", { cid: c.id, path });
    if (error) { alert("تعذّر حفظ الصورة"); return; }
    closeModal();
    await loadConvs();
    if (current === c.id) updateHeader(false);
  };
  document.body.append(inp);
  inp.click();
}

async function openConv(id) {
  current = id;
  $("placeholder").classList.add("hidden");
  $("chat").classList.remove("hidden");
  $("app").classList.add("in-chat");
  const mn = $("main");
  mn.classList.remove("chat-flip"); void mn.offsetWidth; mn.classList.add("chat-flip");
  $("msgs").replaceChildren();
  $("typing").textContent = "";
  $("sticker-panel").classList.add("hidden");
  if (searchOn) $("search-btn").onclick();
  pauseAllMedia();
  cancelVoice();
  setReply(null);
  reacts = {};
  pollsCache = {}; votesCache = {};
  msgCache.clear();
  lastId = 0;
  otherRead = 0;
  otherDelivered = 0;
  const cached = rowsCache.get(id);
  if (cached && cached.length) {
    const box = $("msgs"); box.classList.add("restoring");
    cached.forEach((m) => msgCache.set(m.id, m));
    for (const m of cached) await addMsg(m, true);
    box.scrollTop = box.scrollHeight;
    requestAnimationFrame(() => box.classList.remove("restoring"));
  } else {
    $("msgs").append(skeleton());
  }
  renderConvs();
  updateHeader();
  joinTyping(id);
  await fetchMsgs();
  $("msg-input").value = drafts[id] || "";
}
$("back").onclick = () => {
  try { if (document.activeElement && document.activeElement.blur) document.activeElement.blur(); } catch {}
  pauseAllMedia();
  cancelVoice();
  const app = $("app");
  app.classList.add("chat-exit");
  setTimeout(() => app.classList.remove("in-chat", "chat-exit"), 200);
  current = null; leaveTyping(); renderConvs();
};

// ---------- messages ----------
const els = new Map();           // message id -> bubble element
const rowsCache = new Map();     // conversation id -> last fetched rows (instant reopen)
function skeleton() {
  const w = el("div", { className: "skelwrap" });
  [["l", 58], ["r", 40], ["l", 72], ["r", 52], ["l", 34]].forEach(([s, wd]) => w.append(el("i", { className: "sk " + s, style: "width:" + wd + "%" })));
  return w;
}
function pushRows(cid, rows) {
  const arr = rowsCache.get(cid) || [];
  rows.forEach((m) => { if (!arr.length || m.id > arr[arr.length - 1].id) arr.push(m); });
  while (arr.length > 80) arr.shift();
  rowsCache.set(cid, arr);
}
async function fetchMsgs(light) {
  if (!current) return;
  const cid = current;
  const { data } = await sb.from("messages").select("*").eq("conversation_id", cid).gt("id", lastId).order("id").limit(200);
  const sk = $("msgs").querySelector(".skelwrap"); if (sk && cid === current) sk.remove();
  if (cid !== current || !data) return;
  if (light === true && !data.length) return;
  pushRows(cid, data);
  await cacheProfiles(data.map((m) => m.sender_id).filter((id) => !profiles[id]));
  data.forEach((m) => msgCache.set(m.id, m));
  const missing = data.map((m) => m.reply_to).filter((id) => id && !msgCache.has(id));
  if (missing.length) {
    const { data: refs } = await sb.from("messages").select("*").in("id", missing);
    (refs || []).forEach((m) => msgCache.set(m.id, m));
  }
  const had = lastId > 0;
  for (const m of data) {
    await addMsg(m); clearTyping(m.sender_id);
    if (had && m.sender_id !== me.id && !(prefs[m.conversation_id] && prefs[m.conversation_id].muted)) blip();
  }
  if (light !== true) { await syncDeleted(cid); await syncEdits(cid); await syncReactions(cid); await syncPolls(cid); }
  await syncReads(cid);
  await syncDelivered(cid);
  markRead(cid);
  if (lastId) markDelivered(cid, lastId);
}
async function syncPolls(cid) {
  const { data: ps } = await sb.from("polls").select("*").eq("conversation_id", cid);
  const pm = {}; (ps || []).forEach((p) => (pm[p.message_id] = p.options));
  const { data: vs } = await sb.from("poll_votes").select("*");
  const vm = {}; (vs || []).forEach((v) => { if (pm[v.message_id]) (vm[v.message_id] ||= {})[v.user_id] = v.option_idx; });
  if (JSON.stringify(pm) === JSON.stringify(pollsCache) && JSON.stringify(vm) === JSON.stringify(votesCache)) return;
  pollsCache = pm; votesCache = vm;
  Object.keys(pm).forEach((id) => { const m = msgCache.get(Number(id)), old = els.get(Number(id)); if (m && old) { const nb = buildBubble(m); old.replaceWith(nb); els.set(m.id, nb); } });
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
async function syncDelivered(cid) {
  const c = curConv();
  if (!c || c.kind === "group") return;
  const { data } = await sb.from("deliveries").select("user_id,last_delivered_id").eq("conversation_id", cid);
  const o = (data || []).find((r) => r.user_id !== me.id);
  if (o) { otherDelivered = Number(o.last_delivered_id); updateTicks(); }
}
function updateTicks() {
  document.querySelectorAll("#msgs .tick").forEach((t) => {
    const id = Number(t.dataset.id);
    const seen = id <= otherRead;
    const dlv = !seen && id <= otherDelivered;
    const st = seen || dlv ? "2" : "1";
    if (t.dataset.st !== st) { t.dataset.st = st; t.innerHTML = st === "2" ? ICONS.check2 : ICONS.check; }
    t.classList.toggle("seen", seen);
    t.classList.toggle("dlv", dlv);
  });
}
async function markDelivered(cid, mid) {
  if (!mid || (lastDlv[cid] || 0) >= mid) return;
  lastDlv[cid] = mid;
  try { await sb.rpc("mark_delivered", { cid, mid }); } catch {}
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
// settings page re-renders itself on open; avatar changes trigger a refresh if it is visible

const snippet = (m) => (!m || m.deleted_at) ? "رسالة محذوفة" : m.kind === "sticker" ? "ملصق" : m.kind === "image" ? "صورة" + (m.body ? " " + m.body : "") : m.kind === "voice" ? "رسالة صوتية" : m.kind === "file" ? "ملف: " + (m.body || "").split(" · ")[0] : m.kind === "location" ? "موقع" : m.kind === "poll" ? "استطلاع: " + m.body : m.body;
const fmtSize = (b) => b > 1048576 ? (b / 1048576).toFixed(1) + " ميغابايت" : Math.max(1, Math.round(b / 1024)) + " كيلو";
const SVG_USERS = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="9" cy="8" r="3.5"/><path d="M2.5 20c0-3.6 2.9-6 6.5-6s6.5 2.4 6.5 6"/><path d="M16 5.2a3.5 3.5 0 0 1 0 5.6"/><path d="M18.5 14.6c1.9.8 3 2.4 3 4.4"/></svg>';
const SVG_PIN = '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M9 3h6v2l-1 1v4l3 3v1H7v-1l3-3V6L9 5V3z"/><rect x="11" y="14" width="2" height="7" rx="1"/></svg>';
const SVG_MUTE = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5" fill="currentColor" stroke="none"/><line x1="23" y1="9" x2="17" y2="15"/><line x1="17" y1="9" x2="23" y2="15"/></svg>';
const SVG_STAR = '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M12 3.6l2.5 5.2 5.7.8-4.1 4 1 5.7-5.1-2.7-5.1 2.7 1-5.7-4.1-4 5.7-.8z"/></svg>';
const SVG_DOC = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M14 2.5H6.5a2 2 0 0 0-2 2v15a2 2 0 0 0 2 2h11a2 2 0 0 0 2-2V7.5z"/><path d="M14 2.5v5h5.5"/><line x1="8.5" y1="12.5" x2="15.5" y2="12.5"/><line x1="8.5" y1="16" x2="13" y2="16"/></svg>';
const SVG_TIMER = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/></svg>';
const URL_SPLIT = /(https?:\/\/[^\s<>"']+)/g;
const URL_ONE = /^https?:\/\/[^\s<>"']+$/;
function richText(body, c) {
  const frag = document.createDocumentFragment();
  (body || "").split(URL_SPLIT).forEach((part) => {
    if (URL_ONE.test(part)) {
      const a = el("a", { className: "lnk", href: part, target: "_blank", rel: "noopener", textContent: part.length > 45 ? part.slice(0, 45) + "…" : part });
      a.onclick = (e) => e.stopPropagation();
      frag.append(a);
    } else if (part) {
      part.split(/(@[a-z0-9_]{2,})/gi).forEach((w) => {
        if (/^@[a-z0-9_]{2,}$/i.test(w) && c && c.kind === "group") frag.append(el("span", { className: "mention", textContent: w }));
        else if (w) frag.append(document.createTextNode(w));
      });
    }
  });
  return frag;
}
function pollNode(m) {
  const opts = pollsCache[m.id] || [];
  const votes = votesCache[m.id] || {};
  const counts = opts.map((_, i) => Object.values(votes).filter((v) => v === i).length);
  const total = Object.keys(votes).length;
  const box = el("div", { className: "poll", onclick: (e) => e.stopPropagation() }, el("b", { textContent: m.body }));
  opts.forEach((o, i) => {
    const my = votes[me.id] === i;
    const pct = total ? Math.round((counts[i] / total) * 100) : 0;
    const row = el("button", { className: "pollopt" + (my ? " my" : ""), type: "button" },
      el("span", { className: "pollbar", style: `width:${pct}%` }),
      el("span", { className: "polltxt", textContent: o }),
      el("span", { className: "pollnum", textContent: counts[i] ? String(counts[i]) : "" }));
    row.onclick = async () => { await sb.rpc("vote_poll", { mid: m.id, idx: i }); await syncPolls(current); };
    box.append(row);
  });
  box.append(el("small", { className: "pollmeta", textContent: total ? `${total} صوت` : "اضغط عالخيار للتصويت" }));
  return box;
}
function grpAvatar() { const s = el("span", { className: "avatar grp" }); s.innerHTML = SVG_USERS; return s; }
function grpAvatarNode(c, cls = "") {
  const node = el("span", { className: ("avatar grp " + cls).trim() });
  if (c && c.avatar_path) {
    const img = el("img", { alt: "" });
    signedUrl(c.avatar_path, "avatars").then((u) => { if (u) img.src = u; });
    node.append(img);
  } else node.innerHTML = SVG_USERS;
  return node;
}
const fmtSecs = (s) => Math.floor(s / 60) + ":" + String(s % 60).padStart(2, "0");
const segLabel = (g) => "\u2066" + fmtSecs(Math.max(0, Math.round(g.start / 1000))) + " - " + fmtSecs(Math.max(0, Math.round(g.end / 1000))) + "\u2069";   // isolate so the range never flips in RTL
let segPlayer = null;
async function playSegment(ref, seg, q) {
  const u = await signedUrl(ref.media_path, "media");
  if (!u) return;
  if (!segPlayer) { segPlayer = new Audio(); audios.add(segPlayer); }
  const a = segPlayer;
  try { a.pause(); } catch {}
  pauseAllMedia(a);
  a.src = u;
  if (q) {
    document.querySelectorAll(".quote.playing").forEach((x) => x !== q && x.classList.remove("playing"));
    q.classList.add("playing");
  }
  a.ontimeupdate = () => {
    if (a.currentTime * 1000 >= seg.end) {
      a.pause(); a.ontimeupdate = null;
      if (q) q.classList.remove("playing");
    }
  };
  const go = async () => { try { a.currentTime = seg.start / 1000; await a.play(); } catch {} };
  if (a.readyState >= 1) await go();
  else { a.addEventListener("loadedmetadata", go, { once: true }); a.addEventListener("error", () => { if (q) q.classList.remove("playing"); }, { once: true }); a.load(); }
}
function stickerImg(m) {
  const img = el("img", { alt: "ملصق" });
  signedUrl(m.sticker_path).then((u) => { img.src = u; });
  return img;
}
function picImg(m) {
  const img = el("img", { alt: "صورة", className: "pic" });
  signedUrl(m.media_path, "media").then((u) => { img.src = u; });
  img.onclick = (e) => { e.stopPropagation(); $("lightbox").querySelector("img").src = img.src; $("lightbox").classList.remove("hidden"); };
  return img;
}
const audios = new Set();
function pauseAllMedia(except) {
  audios.forEach((a) => { if (!a.isConnected) audios.delete(a); else if (a !== except && !a.paused) a.pause(); });
  document.querySelectorAll("#msgs video").forEach((v) => { if (v !== except && !v.paused) v.pause(); });
}
const VID_EXT = /\.(mp4|m4v|mov|webm|3gp|mkv|vid)$/i;   // uploads are stored as .vid so the storage mime check treats them as opaque bytes
const isVid = (p) => VID_EXT.test(p || "");
function videoNode(m) {
  const wrap = el("div", { className: "vwrap" });
  const v = el("video", { className: "pvid", preload: "metadata" });
  v.setAttribute("playsinline", "");
  v.setAttribute("webkit-playsinline", "");
  const loader = el("div", { className: "vload" },
    el("span", { className: "vring" }),
    el("span", { className: "vltxt", textContent: "جارٍ تحميل الفيديو…" }));
  const big = el("button", { className: "vbig", type: "button", title: "تشغيل" });
  big.innerHTML = ICONS.play;
  const playBtn = el("button", { className: "vbtn", type: "button", title: "تشغيل" });
  playBtn.innerHTML = ICONS.play;
  const muteBtn = el("button", { className: "vbtn", type: "button", title: "الصوت" });
  muteBtn.innerHTML = ICONS.vol;
  const time = el("span", { className: "vtime", textContent: "0:00 / 0:00" });
  const track = el("div", { className: "vtrack" }, el("i", { className: "vfill" }));
  const fill = track.firstChild;
  const bar = el("div", { className: "vbar" }, playBtn, track, time, muteBtn);
  let srcSet = false, wantPlay = false;
  const load = (full) => {
    if (!srcSet) {
      srcSet = true;
      v.preload = full ? "auto" : "metadata";
      signedUrl(m.media_path, "media").then((u) => { if (u) v.src = u + "#t=0.1"; });
    } else if (full) v.preload = "auto";
  };
  const paint = () => {
    const d = v.duration;
    const ok = d && isFinite(d) && d > 0;
    fill.style.width = ok ? Math.min(100, (v.currentTime / d) * 100) + "%" : "0%";
    time.textContent = fmtSecs(Math.floor(v.currentTime || 0)) + " / " + (ok ? fmtSecs(Math.floor(d)) : "0:00");
  };
  const icon = () => {
    const paused = v.paused || v.ended;
    playBtn.innerHTML = paused ? ICONS.play : ICONS.pause;
    wrap.classList.toggle("playing", !paused);
  };
  const start = () => {
    if (v.readyState >= 3) { v.play().catch(() => {}); return; }
    wantPlay = true;
    load(true);
    wrap.classList.remove("ready");
    loader.querySelector(".vltxt").textContent = "جارٍ تحميل الفيديو…";
  };
  const toggle = (e) => {
    if (e) { e.stopPropagation(); e.preventDefault(); }
    if (v.paused) start(); else v.pause();
  };
  big.onclick = toggle;
  playBtn.onclick = toggle;
  v.addEventListener("click", toggle);
  muteBtn.onclick = (e) => { e.stopPropagation(); v.muted = !v.muted; muteBtn.innerHTML = v.muted ? ICONS.muted : ICONS.vol; };
  const ready = () => {
    wrap.classList.add("ready");
    paint();
    if (wantPlay) { wantPlay = false; v.play().catch(() => {}); }
  };
  v.addEventListener("loadeddata", ready);
  v.addEventListener("canplay", ready);
  v.addEventListener("playing", () => { wrap.classList.add("ready"); icon(); });
  v.addEventListener("waiting", () => { if (!v.paused) { wrap.classList.remove("ready"); loader.querySelector(".vltxt").textContent = "جارٍ التحميل…"; } });
  v.addEventListener("timeupdate", paint);
  v.addEventListener("durationchange", paint);
  v.addEventListener("play", () => { pauseAllMedia(v); icon(); });
  v.addEventListener("pause", icon);
  v.addEventListener("ended", () => { icon(); paint(); });
  v.addEventListener("error", () => { loader.querySelector(".vltxt").textContent = "تعذّر تحميل الفيديو"; });
  const seek = (e) => {
    const d = v.duration;
    if (!d || !isFinite(d)) return;
    const r = track.getBoundingClientRect();
    v.currentTime = Math.max(0, Math.min(1, (e.clientX - r.left) / r.width)) * d;
    paint();
  };
  let drag = false;
  track.addEventListener("pointerdown", (e) => { e.stopPropagation(); drag = true; try { track.setPointerCapture(e.pointerId); } catch {} seek(e); });
  track.addEventListener("pointermove", (e) => { if (drag) seek(e); });
  track.addEventListener("pointerup", () => { drag = false; });
  track.addEventListener("pointercancel", () => { drag = false; });
  load(false);
  wrap.append(v, loader, big, bar);
  return wrap;
}
function voiceNode(m) {
  const secs = Math.max(0, parseInt(m.body) || 0);
  const a = el("audio", { preload: "none" });
  audios.add(a);
  const play = el("button", { className: "vplay", type: "button" }); play.innerHTML = ICONS.play;
  const bars = el("span", { className: "vbars" });
  const bi = [];
  let seed = ((Number(m.id) % 100000) * 2654435761) >>> 0;
  for (let i = 0; i < 26; i++) { seed = (seed * 1664525 + 1013904223) >>> 0; const b = el("i", { style: "height:" + (5 + (seed % 15)) + "px" }); bi.push(b); bars.append(b); }
  const dur = el("span", { className: "vdur", textContent: fmtSecs(secs) });
  const total = () => (isFinite(a.duration) && a.duration > 0 ? a.duration : secs);
  const paint = () => {
    const t = total();
    const n = t ? Math.round(Math.min(1, a.currentTime / t) * bi.length) : 0;
    bi.forEach((b, i) => b.classList.toggle("p", i < n));
    if (t && (a.currentTime > 0 || !a.paused)) dur.textContent = fmtSecs(Math.max(0, Math.round(t - a.currentTime)));
  };
  let ready = null;
  const ensure = () => ready || (ready = (async () => {
    const u = await signedUrl(m.media_path, "media");
    if (!u) { ready = null; return false; }
    a.preload = "metadata"; a.src = u;
    await new Promise((r) => { a.onloadedmetadata = r; a.onerror = r; setTimeout(r, 5000); });
    if (a.duration === Infinity) {   // MediaRecorder files have no duration until the end is probed
      await new Promise((r) => { a.ontimeupdate = () => { a.ontimeupdate = paint; a.currentTime = 0; r(); }; a.currentTime = 1e7; setTimeout(r, 1500); });
    }
    a.ontimeupdate = paint;
    return true;
  })());
  play.onclick = async (e) => {
    e.stopPropagation();
    if (!(await ensure())) return;
    if (a.paused) { pauseAllMedia(a); try { await a.play(); } catch {} } else a.pause();
  };
  a.onplay = () => { play.innerHTML = ICONS.pause; play.classList.add("on"); };
  a.onpause = () => { play.innerHTML = ICONS.play; play.classList.remove("on"); };
  a.onended = () => { play.innerHTML = ICONS.play; play.classList.remove("on"); a.currentTime = 0; paint(); dur.textContent = fmtSecs(secs); };
  a.ontimeupdate = paint;
  let drag = false;
  const seek = async (e) => {
    if (!(await ensure())) return;
    const r = bars.getBoundingClientRect();
    const f = Math.max(0, Math.min(1, (e.clientX - r.left) / r.width));
    const t = total();
    if (t) { a.currentTime = f * t; paint(); }
  };
  bars.addEventListener("pointerdown", (e) => { e.stopPropagation(); drag = true; try { bars.setPointerCapture(e.pointerId); } catch {} seek(e); });
  bars.addEventListener("pointermove", (e) => { if (drag) seek(e); });
  bars.addEventListener("pointerup", () => { drag = false; });
  bars.addEventListener("pointercancel", () => { drag = false; });
  return el("div", { className: "voiceb", onclick: (e) => e.stopPropagation() }, play, bars, dur, a);
}
function segPicker(m) {
  const bars = el("div", { className: "segtrack" });
  const bi = [];
  let seed = ((Number(m.id) % 100000) * 2654435761) >>> 0;
  for (let i = 0; i < 34; i++) { seed = (seed * 1664525 + 1013904223) >>> 0; const b = el("i", { style: "height:" + (6 + (seed % 26)) + "px" }); bi.push(b); bars.append(b); }
  const sel = el("div", { className: "segsel" });
  const hs = el("button", { className: "segh", type: "button", "aria-label": "بداية الجزء" });
  const he = el("button", { className: "segh", type: "button", "aria-label": "نهاية الجزء" });
  bars.append(sel, hs, he);
  const a = el("audio", { preload: "metadata" });
  let durMs = Math.max(1000, (parseInt(m.body) || 0) * 1000);
  let start = 0, end = durMs;
  const times = el("span", { className: "segtimes" });
  const paint = () => {
    const sp = (start / durMs) * 100, ep = (end / durMs) * 100;
    sel.style.left = sp + "%"; sel.style.width = Math.max(0, ep - sp) + "%";
    hs.style.left = sp + "%"; he.style.left = ep + "%";
    times.textContent = segLabel({ start, end });
  };
  const paintProgress = () => {
    const t = a.currentTime * 1000;
    bi.forEach((b, i) => b.classList.toggle("p", durMs ? (i / bi.length) * durMs <= t : false));
  };
  const drag = (which) => (e) => {
    const r = bars.getBoundingClientRect();
    const f = Math.max(0, Math.min(1, (e.clientX - r.left) / r.width));
    const ms = Math.round(f * durMs);
    if (which === "s") start = Math.max(0, Math.min(ms, end - 300));
    else end = Math.min(durMs, Math.max(ms, start + 300));
    paint();
  };
  const hook = (h, which) => {
    h.addEventListener("pointerdown", (e) => { e.preventDefault(); try { h.setPointerCapture(e.pointerId); } catch {} h.onpointermove = drag(which); });
    h.addEventListener("pointerup", () => { h.onpointermove = null; });
    h.addEventListener("pointercancel", () => { h.onpointermove = null; });
  };
  hook(hs, "s"); hook(he, "e");
  const playBtn = el("button", { className: "segplay", type: "button", "aria-label": "تشغيل الجزء المحدد" });
  playBtn.innerHTML = ICONS.play;
  playBtn.onclick = async () => {
    if (!a.paused) { a.pause(); return; }
    if (!a.src) return;
    pauseAllMedia(a);
    try { a.currentTime = start / 1000; } catch {}
    a.ontimeupdate = () => {
      paintProgress();
      if (a.currentTime * 1000 >= end) { a.pause(); a.ontimeupdate = null; try { a.currentTime = start / 1000; } catch {} }
    };
    try { await a.play(); } catch {}
  };
  a.onplay = () => (playBtn.innerHTML = ICONS.pause);
  a.onpause = () => (playBtn.innerHTML = ICONS.play);
  a.onended = () => (playBtn.innerHTML = ICONS.play);
  (async () => {
    const u = await signedUrl(m.media_path, "media");
    if (!u) return;
    a.src = u;
    await new Promise((r) => { a.onloadedmetadata = r; a.onerror = r; setTimeout(r, 6000); });
    if (a.duration === Infinity) {
      await new Promise((r) => { a.ontimeupdate = () => { a.ontimeupdate = paintProgress; a.currentTime = 0; r(); }; a.currentTime = 1e7; setTimeout(r, 1500); });
    }
    if (isFinite(a.duration) && a.duration > 0) { durMs = Math.round(a.duration * 1000); start = 0; end = durMs; paint(); }
  })();
  const ok = el("button", { className: "primary", type: "button", textContent: "متابعة" });
  ok.onclick = () => { try { a.pause(); } catch {} closeModal(); setReply(m, { start, end }); };
  const cancel = el("button", { type: "button", textContent: "إلغاء", onclick: () => { try { a.pause(); } catch {} closeModal(); } });
  paint();
  openModal(
    el("h3", { className: "segtitle", textContent: "رد على جزء مخصص" }),
    el("p", { className: "seghint", textContent: "اسحب المقبضين لتحديد البداية والنهاية" }),
    bars,
    el("div", { className: "segrow" }, playBtn, times),
    el("div", { className: "sheet" }, ok, cancel)
  );
}

function dlPlaceholder(label, make) {
  return el("button", { className: "dlph", type: "button", textContent: label, onclick: (e) => { e.stopPropagation(); e.currentTarget.replaceWith(make()); } });
}

function buildBubble(m) {
  const mine = m.sender_id === me.id;
  const c = curConv();
  const kind = m.deleted_at ? "deleted" : m.kind;
  const mentioned = (m.mentions || []).includes(me.id);
  const cls = "m" + (mine ? " mine" : "") + (mentioned ? " mentioned" : "") + (kind === "sticker" ? " stk" : (kind === "image" || (kind === "file" && isVid(m.media_path))) ? " img" : kind === "deleted" ? " deleted" : "");
  const bubble = el("div", { className: cls, id: "m-" + m.id });
  if (!mine && c && c.kind === "group") bubble.append(el("span", { className: "who" }, avatarNode(profiles[m.sender_id], "xs"), profiles[m.sender_id]?.display_name || "؟"));
  if (m.reply_to && kind !== "deleted") {
    const ref = msgCache.get(m.reply_to);
    const seg = (m.reply_start_ms != null && m.reply_end_ms != null) ? { start: m.reply_start_ms, end: m.reply_end_ms } : null;
    const q = el("div", { className: "quote" + (seg ? " segq" : "") }, el("b", { textContent: ref ? (ref.sender_id === me.id ? "أنت" : profiles[ref.sender_id]?.display_name || "؟") : "" }), el("span", { textContent: seg ? "رد على جزء مخصص " + segLabel(seg) : snippet(ref) }));
    q.onclick = (e) => {
      e.stopPropagation();
      if (seg && ref && ref.kind === "voice" && ref.media_path) { playSegment(ref, seg, q); return; }
      const t = $("m-" + m.reply_to);
      if (t) { t.scrollIntoView({ block: "center", behavior: "smooth" }); t.classList.add("flash"); setTimeout(() => t.classList.remove("flash"), 1200); }
    };
    bubble.append(q);
  }
  if (kind === "deleted") bubble.append(document.createTextNode("تم حذف هذه الرسالة"));
  else if (kind === "sticker") {
    bubble.append(dlOn("sticker") ? stickerImg(m) : dlPlaceholder("ملصق — اضغط للعرض", () => stickerImg(m)));
  } else if (kind === "image") {
    bubble.append(dlOn("image") ? picImg(m) : dlPlaceholder("صورة — اضغط للتحميل", () => picImg(m)));
    if (m.body) bubble.append(el("div", { textContent: m.body }));
  } else if (kind === "voice") {
    const secs = Math.max(0, parseInt(m.body) || 0);
    bubble.append(dlOn("voice") ? voiceNode(m) : dlPlaceholder("رسالة صوتية" + (secs ? ` (${fmtSecs(secs)})` : "") + " — اضغط للتحميل", () => voiceNode(m)));
  } else if (kind === "file" && isVid(m.media_path)) {
    bubble.append(dlOn("image") ? videoNode(m) : dlPlaceholder("فيديو — اضغط للتحميل", () => videoNode(m)));
  } else if (kind === "file") {
    const ico = el("i", { className: "fileico" }); ico.innerHTML = SVG_DOC;
    const card = el("button", { className: "filecard", type: "button" }, ico,
      el("span", { className: "grow" }, el("b", { textContent: (m.body || "").split(" · ")[0] || "ملف" }), el("small", { textContent: (m.body || "").split(" · ")[1] || "اضغط للفتح" })));
    card.onclick = async (e) => { e.stopPropagation(); const u = await signedUrl(m.media_path, "media"); if (u) window.open(u, "_blank"); };
    bubble.append(card);
  } else if (kind === "location") {
    const [lat, lon] = (m.body || "").split(",");
    const make = () => {
      const wrap = el("div", { className: "locwrap" });
      const ifr = el("iframe", { className: "locmap", loading: "lazy" });
      ifr.src = `https://www.openstreetmap.org/export/embed.html?bbox=${+lon - 0.005},${+lat - 0.003},${+lon + 0.005},${+lat + 0.003}&layer=mapnik&marker=${lat},${lon}`;
      const a = el("a", { className: "loclink", href: `https://www.openstreetmap.org/?mlat=${lat}&mlon=${lon}#map=16/${lat}/${lon}`, target: "_blank", rel: "noopener", textContent: "افتح بالخريطة" });
      a.onclick = (e) => e.stopPropagation();
      wrap.append(ifr, a);
      return wrap;
    };
    bubble.append(dlOn("location") ? make() : dlPlaceholder("موقع — اضغط للعرض", make));
  } else if (kind === "poll") {
    bubble.append(pollNode(m));
  } else {
    bubble.append(richText(m.body, c));
    if (m.link_preview) {
      const lp = m.link_preview;
      const card = el("a", { className: "lpcard", href: lp.url || "#", target: "_blank", rel: "noopener" },
        el("span", { className: "lpbody" }, el("b", { textContent: lp.title || lp.url || "" }), lp.desc ? el("small", { textContent: lp.desc }) : ""));
      if (lp.image) { const im = el("img", { className: "lpimg", alt: "" }); im.src = lp.image; card.prepend(im); }
      card.onclick = (e) => e.stopPropagation();
      bubble.append(card);
    }
  }
  const t = el("span", { className: "t", textContent: (m.edited_at ? "معدّلة · " : "") + fmt(m.created_at) });
  if (m.expires_at && kind !== "deleted") { const x = el("i", { className: "exp-ico" }); x.innerHTML = SVG_TIMER; t.prepend(x); }
  if (mine && c && c.kind !== "group" && kind !== "deleted") { const k = el("span", { className: "tick" }); k.innerHTML = ICONS.check; k.dataset.st = "1"; k.dataset.id = String(m.id); t.append(k); }
  if (stars.has(m.id) && kind !== "deleted") { const s = el("i", { className: "star-ico" }); s.innerHTML = SVG_STAR; t.prepend(s); }
  bubble.append(t);
  const rs = reacts[m.id];
  if (rs && kind !== "deleted") {
    const counts = {};
    Object.values(rs).forEach((e) => (counts[e] = (counts[e] || 0) + 1));
    bubble.classList.add("hasr");
    const row = el("div", { className: "reacts" });
    Object.entries(counts).forEach(([e, n]) => row.append(el("span", { className: "chip" + (rs[me.id] === e ? " mine" : ""), textContent: e + (n > 1 ? " " + n : "") })));
    bubble.append(row);
  }
  if (kind !== "deleted") attachGestures(bubble, m);
  return bubble;
}

async function addMsg(m, restoring) {
  if (m.id <= lastId) return;
  lastId = m.id;
  if (m.expires_at && new Date(m.expires_at).getTime() < Date.now()) return;   // expired disappearing message
  const box = $("msgs");
  const bubble = buildBubble(m);
  els.set(m.id, bubble);
  const near = box.scrollHeight - box.scrollTop - box.clientHeight < 160;
  box.append(bubble);
  if (sentSoundPending > 0 && m.sender_id === me.id) { sentSoundPending--; sendPop(); }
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
  if (m.kind === "voice" && m.media_path) btns.push(el("button", { textContent: "رد على جزء مخصص", onclick: () => { closeModal(); segPicker(m); } }));
  if (m.kind !== "poll") btns.push(el("button", { textContent: "إعادة توجيه", onclick: () => forwardPicker(m) }));
  btns.push(el("button", { textContent: stars.has(m.id) ? "إزالة النجمة" : "حفظ بنجمة", onclick: async () => {
    const on = !stars.has(m.id);
    closeModal();
    const { error } = await sb.rpc("star", { mid: m.id, on_flag: on });
    if (error) { alert("تعذّر الحفظ"); return; }
    if (on) stars.add(m.id); else stars.delete(m.id);
    const b = els.get(m.id), mm = msgCache.get(m.id);
    if (b && mm) { const nb = buildBubble(mm); b.replaceWith(nb); els.set(m.id, nb); }
  } }));
  if (m.kind === "image" || (m.kind === "file" && isVid(m.media_path))) btns.push(el("button", { textContent: "حفظ في الجهاز", onclick: async () => { closeModal(); await saveMedia(m); } }));
  if (m.kind === "text") btns.push(el("button", { textContent: "نسخ", onclick: async () => { try { await navigator.clipboard.writeText(m.body); } catch {} closeModal(); } }));
  if (mine && m.kind === "text") btns.push(el("button", { textContent: "تعديل", onclick: () => editMessage(m) }));
  if (mine) {
    const del = el("button", { className: "danger", textContent: "حذف للجميع" });
    let armed = false;
    del.onclick = async () => {
      if (!armed) { armed = true; del.textContent = "تأكيد الحذف؟ لا يمكن التراجع"; return; }
      del.disabled = true;
      const { data, error } = await sb.rpc("delete_message", { mid: m.id });
      if (error) { alert("تعذّر حذف الرسالة"); closeModal(); return; }
      if (data) await sb.storage.from("media").remove([data]);
      closeModal();
      await syncDeleted(current);
    };
    btns.push(del);
  }
  btns.push(el("button", { textContent: "إلغاء", onclick: closeModal }));
  openModal(emojiRow, el("div", { className: "quote" }, el("span", { textContent: snippet(m) })), el("div", { className: "sheet" }, ...btns));
}
function forwardPicker(m) {
  const ul = el("ul", { className: "list" });
  const targets = convs.filter((c) => c.id !== current);
  if (!targets.length) ul.append(el("li", { textContent: "لا توجد محادثة أخرى لإعادة التوجيه إليها" }));
  targets.forEach((c) => {
    const li = el("li", { className: "click" }, c.kind === "group" ? grpAvatarNode(c) : avatarNode(c.other), el("span", { className: "grow" }, el("b", { textContent: c.title })));
    li.onclick = async () => {
      li.style.opacity = ".5";
      const err = await forwardMsg(m, c.id);
      if (err) { alert("تعذّرت إعادة التوجيه"); li.style.opacity = ""; return; }
      closeModal();
      nav("chats");
      openConv(c.id);
    };
    ul.append(li);
  });
  openModal(el("h2", { className: "engrave", textContent: "إعادة توجيه إلى" }), ul, el("div", { className: "sheet" }, el("button", { textContent: "إلغاء", onclick: closeModal })));
}
async function forwardMsg(m, cid) {
  if (m.kind === "text") {
    const { error } = await sb.from("messages").insert({ conversation_id: cid, sender_id: me.id, body: m.body, kind: "text" });
    return error;
  }
  if (m.kind === "sticker") {
    const { error } = await sb.from("messages").insert({ conversation_id: cid, sender_id: me.id, body: "", kind: "sticker", sticker_path: m.sticker_path });
    return error;
  }
  if (m.kind === "location") {
    const { error } = await sb.from("messages").insert({ conversation_id: cid, sender_id: me.id, body: m.body, kind: "location" });
    return error;
  }
  if ((m.kind === "image" || m.kind === "voice" || m.kind === "file") && m.media_path) {
    const ext = m.media_path.split(".").pop();
    const np = `${cid}/${me.id}/${Date.now()}-${Math.random().toString(36).slice(2, 8)}.${ext}`;
    const cp = await sb.storage.from("media").copy(m.media_path, np);
    if (cp.error) return cp.error;
    const { error } = await sb.from("messages").insert({ conversation_id: cid, sender_id: me.id, body: m.kind === "voice" ? m.body : (m.body || ""), kind: m.kind, media_path: np });
    if (error) { await sb.storage.from("media").remove([np]); return error; }
    return null;
  }
  return new Error("unsupported");
}
const disLabel = (s) => s === 3600 ? "ساعة" : s === 86400 ? "24 ساعة" : s === 604800 ? "أسبوع" : "";
function showDisappear(c) {
  const mk = (label, secs) => el("button", { textContent: label, onclick: async () => {
    closeModal();
    const { error } = await sb.rpc("set_disappear", { cid: c.id, secs });
    if (!error) await loadConvs();
  } });
  openModal(el("h2", { className: "engrave", textContent: "رسائل مؤقتة" }),
    el("p", { className: "sub", textContent: "تُحذف الرسائل الجديدة للجميع بعد المدة التي تختارها." }),
    el("div", { className: "sheet" }, mk("متوقف", null), mk("بعد ساعة", 3600), mk("بعد 24 ساعة", 86400), mk("بعد أسبوع", 604800), el("button", { textContent: "إلغاء", onclick: closeModal })));
}
function showScheduler(c) {
  const ta = el("textarea", { rows: 3, maxLength: 4000, placeholder: "الرسالة التي تريد إرسالها" });
  const dt = el("input", { type: "datetime-local" });
  const err = el("p", { className: "err" });
  const list = el("ul", { className: "list" });
  const reload = async () => {
    list.replaceChildren();
    const { data } = await sb.from("scheduled_messages").select("*").eq("conversation_id", c.id).is("sent_at", null).order("send_at");
    if (!data || !data.length) { list.append(el("li", { textContent: "لا توجد رسائل مجدولة" })); return; }
    data.forEach((s) => {
      const del = el("button", { className: "danger", textContent: "إلغاء" });
      del.onclick = async () => { await sb.rpc("cancel_scheduled", { sid: s.id }); reload(); };
      list.append(el("li", {}, el("span", { className: "grow" }, el("span", { textContent: s.body.slice(0, 60) }), el("small", { textContent: new Date(s.send_at).toLocaleString("ar", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" }) })), del));
    });
  };
  const go = el("button", { className: "primary", textContent: "جدولة" });
  go.onclick = async () => {
    const body = ta.value.trim();
    const at = dt.value ? new Date(dt.value) : null;
    if (!body || !at) { err.textContent = "اكتب الرسالة وحدّد الوقت"; return; }
    if (at.getTime() < Date.now() + 60000) { err.textContent = "اختر وقتًا بعد دقيقة على الأقل"; return; }
    go.disabled = true;
    const { error } = await sb.rpc("schedule_message", { cid: c.id, body, at: at.toISOString() });
    if (error) { err.textContent = "تعذّر الحفظ"; go.disabled = false; return; }
    ta.value = ""; dt.value = ""; go.disabled = false;
    reload();
  };
  openModal(el("h2", { className: "engrave", textContent: "جدولة رسالة" }), ta, dt, err,
    el("div", { className: "row" }, el("button", { className: "ghost", textContent: "إغلاق", onclick: closeModal }), go),
    el("h3", { textContent: "المجدولة" }), list);
  reload();
}
async function showStarred() {
  const { data: st } = await sb.from("stars").select("*").order("created_at", { ascending: false }).limit(100);
  const ids = (st || []).map((r) => r.message_id);
  let msgs = [];
  if (ids.length) { const { data } = await sb.from("messages").select("*").in("id", ids); msgs = data || []; }
  const byId = {}; msgs.forEach((m) => (byId[m.id] = m));
  const ul = el("ul", { className: "list" });
  if (!st || !st.length) ul.append(el("li", { textContent: "لا توجد رسائل محفوظة. افتح أي رسالة واختر «حفظ بنجمة»." }));
  (st || []).forEach((r) => {
    const m = byId[r.message_id];
    if (!m) return;
    const c = convs.find((x) => x.id === r.conversation_id);
    const li = el("li", { className: "click" },
      el("span", { className: "grow" }, el("span", { textContent: snippet(m) }), el("small", { textContent: c ? c.title : "" })));
    li.onclick = () => { closeModal(); nav("chats"); openConv(r.conversation_id); };
    ul.append(li);
  });
  openModal(el("h2", { className: "engrave", textContent: "الرسائل المحفوظة" }), ul, el("div", { className: "sheet" }, el("button", { textContent: "إغلاق", onclick: closeModal })));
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
    if (error) { err.textContent = "تعذّر التعديل"; save.disabled = false; return; }
    closeModal();
    await syncEdits(current);
  };
  openModal(el("h2", { className: "engrave", textContent: "تعديل الرسالة" }), inp, err, el("div", { className: "row" }, el("button", { className: "ghost", textContent: "إلغاء", onclick: closeModal }), save));
  inp.focus();
}
function setReply(m, seg) {
  replyTo = m;
  replySeg = m && seg ? { start: seg.start, end: seg.end } : null;
  $("reply-bar").classList.toggle("hidden", !m);
  if (m) {
    $("reply-who").textContent = replySeg ? "رد على جزء مخصص" : "ردًا على " + (m.sender_id === me.id ? "نفسك" : profiles[m.sender_id]?.display_name || "");
    $("reply-text").textContent = replySeg ? segLabel(replySeg) : snippet(m);
    $("msg-input").focus();
  }
}
$("reply-cancel").onclick = () => setReply(null);
$("lightbox").onclick = () => { $("lightbox").classList.add("hidden"); $("lightbox").querySelector("img").src = ""; };

const OUTBOX_KEY = "chatra_outbox_v1";
const outbox = () => { try { return JSON.parse(localStorage.getItem(OUTBOX_KEY)) || []; } catch { return []; } };
const saveOutbox = (o) => { try { localStorage.setItem(OUTBOX_KEY, JSON.stringify(o)); } catch {} };
async function flushOutbox() {
  const o = outbox();
  if (!o.length || !me || !navigator.onLine) return;
  const left = [];
  let sent = 0;
  for (let i = 0; i < o.length; i++) {
    const it = o[i];
    const row = { conversation_id: it.cid, sender_id: me.id, reply_to: null, body: it.body, kind: "text" };
    if (it.mentions && it.mentions.length) row.mentions = it.mentions;
    const { error } = await sb.from("messages").insert(row);
    if (error) {
      it.n = (it.n || 0) + 1;
      if (it.n < 5) left.push(it);
      left.push(...o.slice(i + 1));
      break;
    }
    sent++;
  }
  saveOutbox(left);
  if (sent) { if (current) fetchMsgs(); refreshSummary(); }
}
window.addEventListener("online", () => { flushOutbox(); });
setInterval(flushOutbox, 25000);
async function insertMessage(fields) {
  const row = { conversation_id: current, sender_id: me.id, reply_to: replyTo ? replyTo.id : null, ...fields };
  if (replyTo && replySeg) { row.reply_start_ms = replySeg.start; row.reply_end_ms = replySeg.end; }
  sentSoundPending++;
  const { error } = await sb.from("messages").insert(row);
  if (error) {
    sentSoundPending = Math.max(0, sentSoundPending - 1);
    if (fields.kind === "text") {
      const o = outbox();
      o.push({ cid: row.conversation_id, body: fields.body, mentions: fields.mentions || null, t: Date.now() });
      saveOutbox(o);
      toast("تعذّر الإرسال. ستُعاد المحاولة تلقائيًا");
      return true;
    }
    alert("تعذّر إرسال الرسالة"); return false;
  }
  if (current) { delete drafts[current]; saveDrafts(); }
  setReply(null);
  await fetchMsgs(true);
  refreshSummary();
  return true;
}
// keep the newest message above the composer when the keyboard shows up
(function keyboardScroll() {
  const nearBottom = () => {
    const box = $("msgs");
    if (!box) return false;
    return box.scrollHeight - box.scrollTop - box.clientHeight < 220;
  };
  const settle = () => {
    const box = $("msgs");
    if (!box || !nearBottom()) return;
    requestAnimationFrame(() => { box.scrollTop = box.scrollHeight; });
    setTimeout(() => { box.scrollTop = box.scrollHeight; }, 180);
  };
  const inp = $("msg-input");
  if (inp) inp.addEventListener("focus", () => setTimeout(settle, 220));
  if (window.visualViewport) window.visualViewport.addEventListener("resize", settle);
  window.addEventListener("resize", settle);
  window.addEventListener("orientationchange", () => setTimeout(settle, 350));
})();
$("send-btn").addEventListener("pointerdown", (e) => e.preventDefault());   // keep the keyboard open
$("send-form").onsubmit = async (e) => {
  e.preventDefault();
  const body = $("msg-input").value.trim();
  if (!body || !current) return;
  $("msg-input").value = "";
  $("msg-input").focus();
  closeMention();
  const fields = { body, kind: "text" };
  const mts = mentionsIn(body, curConv());
  if (mts.length) fields.mentions = mts;
  if (!navigator.onLine) {
    const o = outbox();
    o.push({ cid: current, body, mentions: mts.length ? mts : null, t: Date.now() });
    saveOutbox(o);
    toast("لا يوجد اتصال. ستُرسل الرسالة عند عودة الاتصال");
    return;
  }
  const lp = await fetchPreview(body);
  if (lp) fields.link_preview = lp;
  if (!(await insertMessage(fields))) { $("msg-input").value = body; }
};
function mentionsIn(body, c) {
  if (!c || c.kind !== "group") return [];
  const ids = [];
  c.members.filter((id) => id !== me.id).forEach((id) => {
    const p = profiles[id];
    if (p && body.includes("@" + p.username)) ids.push(id);
  });
  return ids;
}
async function fetchPreview(body) {
  const m = body.match(/https?:\/\/[^\s<>"']+/);
  if (!m) return null;
  try {
    const ctl = new AbortController();
    const t = setTimeout(() => ctl.abort(), 3500);
    const r = await fetch("https://api.microlink.io?url=" + encodeURIComponent(m[0]), { signal: ctl.signal });
    clearTimeout(t);
    const j = await r.json();
    const d = j && j.data;
    if (!d || (!d.title && !d.description)) return null;
    return { url: m[0], title: (d.title || "").slice(0, 140), desc: (d.description || "").slice(0, 200), image: d.image && d.image.url ? d.image.url : "" };
  } catch { return null; }
}

// ---------- attach: image / file / location / poll ----------
$("attach-btn").onclick = () => {
  if (!current) return;
  openModal(el("h2", { className: "engrave", textContent: "إرفاق" }), el("div", { className: "sheet" },
    el("button", { textContent: "صورة أو فيديو", onclick: () => { closeModal(); $("img-file").click(); } }),
    el("button", { textContent: "ملف (PDF ومستندات)", onclick: () => { closeModal(); $("doc-file").click(); } }),
    el("button", { textContent: "موقعي الحالي", onclick: () => { closeModal(); sendLocation(); } }),
    el("button", { textContent: "استطلاع", onclick: () => { closeModal(); showPollMaker(); } }),
    el("button", { textContent: "إلغاء", onclick: closeModal })));
};
$("doc-file").onchange = async (e) => {
  const file = e.target.files[0];
  e.target.value = "";
  if (!file || !current) return;
  if (file.size > 20 * 1024 * 1024) { alert("الملف أكبر من 20 ميغابايت"); return; }
  const ext = ((file.name.split(".").pop() || "bin").toLowerCase()).replace(/[^a-z0-9]/g, "").slice(0, 10) || "bin";
  const path = mediaPath(ext);
  const up = await sb.storage.from("media").upload(path, file, { contentType: file.type || "application/octet-stream" });
  if (up.error) { alert("تعذّر رفع الملف"); return; }
  const ok = await insertMessage({ kind: "file", media_path: path, body: `${file.name} · ${fmtSize(file.size)}` });
  if (!ok) await sb.storage.from("media").remove([path]);
};
function sendLocation() {
  if (!navigator.geolocation) { alert("المتصفح لا يدعم تحديد الموقع"); return; }
  const note = el("p", { className: "sub", textContent: "جارٍ تحديد موقعك…" });
  openModal(el("h2", { className: "engrave", textContent: "مشاركة الموقع" }), note);
  navigator.geolocation.getCurrentPosition(async (pos) => {
    closeModal();
    await insertMessage({ kind: "location", body: pos.coords.latitude.toFixed(6) + "," + pos.coords.longitude.toFixed(6) });
  }, () => { note.textContent = "تعذّر تحديد الموقع. تأكد من منح الإذن."; }, { enableHighAccuracy: true, timeout: 15000 });
}
function showPollMaker() {
  const q = el("input", { placeholder: "السؤال", maxLength: 500 });
  const optsWrap = el("div", { className: "col" });
  const mkOpt = () => optsWrap.append(el("input", { placeholder: "خيار", maxLength: 100 }));
  mkOpt(); mkOpt();
  const err = el("p", { className: "err" });
  const create = el("button", { className: "primary", textContent: "إنشاء الاستطلاع" });
  create.onclick = async () => {
    const question = q.value.trim();
    const options = [...optsWrap.children].map((i) => i.value.trim()).filter(Boolean);
    if (!question || options.length < 2) { err.textContent = "اكتب سؤالًا وخيارين على الأقل"; return; }
    create.disabled = true;
    const { error } = await sb.rpc("create_poll", { cid: current, question, options });
    if (error) { err.textContent = "تعذّر إنشاء الاستطلاع"; create.disabled = false; return; }
    closeModal();
    await fetchMsgs();
  };
  openModal(el("h2", { className: "engrave", textContent: "استطلاع جديد" }), q, optsWrap,
    el("button", { textContent: "+ خيار", onclick: () => { if (optsWrap.children.length < 10) mkOpt(); } }), err,
    el("div", { className: "row" }, el("button", { className: "ghost", textContent: "إلغاء", onclick: closeModal }), create));
}

// ---------- @ mentions (groups) ----------
let mentionBox = null;
function closeMention() { if (mentionBox) { mentionBox.remove(); mentionBox = null; } }
function showMention(cand) {
  closeMention();
  mentionBox = el("div", { className: "mentionbox" });
  cand.forEach((p) => {
    const b = el("button", { type: "button" }, avatarNode(p, "xs"), el("span", { textContent: p.display_name }), el("small", { textContent: "@" + p.username }));
    b.onclick = () => {
      const inp = $("msg-input");
      inp.value = inp.value.replace(/@([a-z0-9_]*)$/i, "@" + p.username + " ");
      closeMention();
      inp.focus();
      inp.dispatchEvent(new Event("input"));
    };
    mentionBox.append(b);
  });
  $("send-form").append(mentionBox);
}
$("msg-input").addEventListener("input", () => {
  const c = curConv();
  if (!c || c.kind !== "group") return closeMention();
  const mtc = $("msg-input").value.match(/@([a-z0-9_]*)$/i);
  if (!mtc) return closeMention();
  const q = mtc[1].toLowerCase();
  const cand = c.members.filter((id) => id !== me.id).map((id) => profiles[id]).filter(Boolean)
    .filter((p) => p.username.toLowerCase().startsWith(q)).slice(0, 5);
  if (!cand.length) return closeMention();
  showMention(cand);
});

// ---------- native FCM push (Android APK; no-op on web) ----------
let fcmToken = null;
const DEV = () => (window.Capacitor && Capacitor.Plugins && Capacitor.Plugins.ChatraDevice) || null;
function replyKey() {
  let k = null;
  try { k = localStorage.getItem("reply_key"); } catch {}
  if (!k) {
    k = (self.crypto && crypto.randomUUID ? crypto.randomUUID().replace(/-/g, "") : String(Date.now())) + Math.random().toString(36).slice(2, 12);
    try { localStorage.setItem("reply_key", k); } catch {}
  }
  return k;
}
async function saveDevice(token) {
  if (!me || !token) return false;
  const key = replyKey();
  const row = { user_id: me.id, token, platform: "android", reply_key: key, updated_at: new Date().toISOString() };
  try {
    const r = await sb.from("push_tokens").upsert(row);
    if (r.error) {
      await sb.from("push_tokens").delete().eq("token", token);
      await sb.from("push_tokens").insert(row);
    }
  } catch (e) { return false; }
  fcmToken = token;
  const D = DEV();
  if (D) { try { await D.setDevice({ token, key }); } catch {} }
  return true;
}
async function syncToken() {
  const D = DEV();
  if (!D) return;
  try { const p = await D.getDevice(); if (p && p.token) fcmToken = p.token; } catch {}
  try { const t = await D.token(); if (t && t.token) await saveDevice(t.token); } catch {}
}
async function registerPush() {
  try {
    const D = DEV();
    if (!D) return;
    if (IN_APP) setTimeout(() => askBattery(), 6000);
    const L = LN();
    if (L) {
      try {
        let p = await L.checkPermissions();
        if (p.display !== "granted") await L.requestPermissions();
      } catch {}
    }
    const openPending = async () => { try { const r = await D.pendingCid(); if (r && r.cid) openConv(r.cid); } catch {} };
    const AP = window.Capacitor && Capacitor.Plugins && Capacitor.Plugins.App;
    if (AP && AP.addListener) AP.addListener("resume", async () => { await syncToken(); await openPending(); });
    await syncToken();
    await openPending();
  } catch (e) { /* web or plugin missing */ }
}


// ---------- keyboard: lighten the page while typing ----------
(function kbWatch() {
  let t = 0;
  const on = () => { clearTimeout(t); document.body.classList.add("kb"); };
  const off = () => { clearTimeout(t); t = setTimeout(() => document.body.classList.remove("kb"), 400); };
  document.addEventListener("focusin", (e) => { if (e.target && e.target.matches && e.target.matches("input,textarea")) on(); });
  document.addEventListener("focusout", off);
  setInterval(() => { const a = document.activeElement; if (document.body.classList.contains("kb") && !(a && a.matches && a.matches("input,textarea"))) document.body.classList.remove("kb"); }, 800);
})();

// ---------- Android back button ----------
(function backButton() {
  const AP = window.Capacitor && Capacitor.Plugins && Capacitor.Plugins.App;
  if (!AP || !AP.addListener) return;
  AP.addListener("backButton", () => {
    const sv = document.querySelector(".sv-overlay");
    if (sv) { sv.remove(); return; }
    const lb = $("lightbox");
    if (lb && !lb.classList.contains("hidden")) { lb.classList.add("hidden"); return; }
    if (!$("modal").classList.contains("hidden")) { closeModal(); return; }
    if (qrBox) { closeQR(); return; }
    const sp = $("sticker-panel");
    if (sp && !sp.classList.contains("hidden")) { sp.classList.add("hidden"); return; }
    if (current && searchOn) { $("search-btn").onclick(); return; }
    if ($("app").classList.contains("in-chat") && current) { $("back").onclick(); return; }
    const pc = $("pane-chats");
    if (pc && pc.classList.contains("hidden")) { nav("chats"); return; }
    if (AP.exitApp) AP.exitApp();
  });
})();

// ---------- background-work permission (battery optimisation) ----------
const BAT = () => (window.Capacitor && Capacitor.Plugins && Capacitor.Plugins.Battery) || null;
async function askBattery() {
  const B = BAT(); if (!B) return;
  try {
    const s = await B.status();
    if (s.ignoring || localStorage.getItem("bat_asked")) return;
    localStorage.setItem("bat_asked", "1");
    openModal(el("h2", { className: "engrave", textContent: "الإشعارات في الخلفية" }),
      el("p", { className: "sub", textContent: "كي تصلك الرسائل والتطبيق مغلق، اسمح للتطبيق بالعمل في الخلفية دون تقييد البطارية. ستظهر لك نافذة من النظام، اختر «السماح»." }),
      el("div", { className: "sheet" },
        el("button", { className: "primary", textContent: "متابعة", onclick: () => { closeModal(); B.request().catch(() => {}); } }),
        el("button", { textContent: "لاحقًا", onclick: closeModal })));
  } catch {}
}
function addBatteryControls(card) {
  const B = BAT(); if (!B) return;
  const msg = el("small", { className: "sub" });
  const b1 = el("button", { textContent: "السماح" });
  const b2 = el("button", { textContent: "إعدادات التطبيق" });
  const sync = async () => {
    try {
      const s = await B.status();
      b1.disabled = !!s.ignoring;
      b1.textContent = s.ignoring ? "مسموح" : "السماح";
      msg.textContent = s.ignoring ? "التطبيق مستثنى من تقييد البطارية، فتصلك الإشعارات في الخلفية." : "غير مسموح بعد. بدونه قد يوقف النظام التطبيق فلا تصلك الإشعارات.";
    } catch { msg.textContent = ""; }
  };
  b1.onclick = async () => { try { await B.request(); } catch {} setTimeout(sync, 1500); };
  b2.onclick = () => { B.appSettings().catch(() => {}); };
  document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible") sync(); });
  sync();
  card.append(el("div", { className: "srow" }, el("div", { className: "grow" }, el("b", { textContent: "العمل في الخلفية" }), msg), el("div", { className: "col" }, b1, b2)));
}

// ---------- toast ----------
let toastT = null;
function toast(msg) {
  let t = $("toast");
  if (!t) { t = el("div", { id: "toast" }); document.body.append(t); }
  t.textContent = msg; t.classList.add("show");
  clearTimeout(toastT); toastT = setTimeout(() => t.classList.remove("show"), 1900);
}
$("call-btn").onclick = () => toast("المكالمات الصوتية قريبًا");
$("video-btn").onclick = () => toast("مكالمات الفيديو قريبًا");

// ---------- gestures: tap = nothing special, swipe = reply, long-press = quick reactions ----------
let qrBox = null;
function closeQR() { if (qrBox) { qrBox.remove(); qrBox = null; } }
document.addEventListener("pointerdown", (e) => { if (qrBox && !qrBox.contains(e.target)) closeQR(); }, true);
function quickReact(bubble, m) {
  closeQR();
  const mm = msgCache.get(m.id) || m;
  const mineReact = reacts[mm.id]?.[me.id];
  qrBox = el("div", { className: "qr" });
  ["👍", "❤️", "😂", "😮", "😢", "🙏"].forEach((e) => qrBox.append(el("button", { className: "emo" + (mineReact === e ? " sel" : ""), type: "button", textContent: e, onclick: async () => {
    closeQR();
    await sb.rpc("react", { mid: mm.id, e: mineReact === e ? null : e });
    await syncReactions(current);
  } })));
  qrBox.append(el("button", { className: "more", type: "button", textContent: "⋯", title: "المزيد", onclick: () => { closeQR(); messageMenu(mm); } }));
  document.body.append(qrBox);
  const r = bubble.getBoundingClientRect();
  const w = qrBox.offsetWidth;
  qrBox.style.top = Math.max(8, r.top - 54) + "px";
  qrBox.style.left = Math.min(Math.max(8, r.left + r.width / 2 - w / 2), innerWidth - w - 8) + "px";
  if (navigator.vibrate) try { navigator.vibrate(15); } catch {}
}
function attachGestures(bubble, m) {
  let sx = 0, sy = 0, dx = 0, timer = null, down = false, moved = false, lp = false, hit = false, ico = null;
  const clear = () => { clearTimeout(timer); timer = null; };
  const reset = () => { bubble.style.transition = ""; bubble.style.transform = ""; if (ico) { const i = ico; ico = null; setTimeout(() => i.remove(), 180); i.style.opacity = "0"; } };
  bubble.addEventListener("pointerdown", (e) => {
    if (e.button > 0 || e.target.closest("a,button,audio,video,iframe,input,.vbars")) return;
    down = true; moved = false; lp = false; hit = false; sx = e.clientX; sy = e.clientY; dx = 0;
    clear(); timer = setTimeout(() => { if (!moved) { lp = true; quickReact(bubble, m); } }, 450);
  });
  bubble.addEventListener("pointermove", (e) => {
    if (!down) return;
    const ddx = e.clientX - sx, ddy = e.clientY - sy;
    if (!moved) {
      if (Math.abs(ddy) > 10 && Math.abs(ddy) >= Math.abs(ddx)) { clear(); down = false; return; }
      if (ddx < -8 && -ddx > Math.abs(ddy)) { moved = true; clear(); }       // one direction only: swipe toward the left
      else return;
    }
    dx = Math.max(-90, Math.min(0, ddx));
    bubble.style.transition = "none"; bubble.style.transform = `translate3d(${dx}px,0,0)`;
    if (!ico) { ico = el("span", { className: "swico" }); ico.innerHTML = ICONS.reply; bubble.append(ico); }
    const p = Math.min(1, -dx / 44);
    ico.style.opacity = String(p); ico.style.transform = `scale(${0.6 + 0.4 * p})`;
    const h = -dx >= 44;
    if (h !== hit) { hit = h; ico.classList.toggle("hit", h); if (h && navigator.vibrate) try { navigator.vibrate(12); } catch {} }
  });
  const end = () => {
    clear();
    if (!down) return; down = false;
    const fire = moved && hit;
    reset();
    if (fire) setReply(msgCache.get(m.id) || m);
  };
  bubble.addEventListener("pointerup", end);
  bubble.addEventListener("pointercancel", () => { clear(); down = false; reset(); });
  bubble.addEventListener("contextmenu", (e) => { e.preventDefault(); if (!lp) quickReact(bubble, m); });
  bubble.addEventListener("click", (e) => { if (e.detail === 2) messageMenu(msgCache.get(m.id) || m); });
}

// ---------- media archive ----------
async function showMedia(c) {
  const grid = el("div", { className: "mgrid" });
  const files = el("ul", { className: "list" });
  const tabs = el("div", { className: "seg" });
  const bI = el("button", { className: "active", textContent: "الصور", type: "button" });
  const bF = el("button", { textContent: "الملفات", type: "button" });
  tabs.append(bI, bF);
  bI.onclick = () => { bI.classList.add("active"); bF.classList.remove("active"); grid.classList.remove("hidden"); files.classList.add("hidden"); };
  bF.onclick = () => { bF.classList.add("active"); bI.classList.remove("active"); files.classList.remove("hidden"); grid.classList.add("hidden"); };
  files.classList.add("hidden");
  openModal(el("h2", { className: "engrave", textContent: "الوسائط والملفات" }), tabs, grid, files, el("button", { textContent: "إغلاق", onclick: closeModal }));
  const { data } = await sb.from("messages").select("id,kind,media_path,body").eq("conversation_id", c.id).in("kind", ["image", "file"]).is("deleted_at", null).order("id", { ascending: false }).limit(200);
  const imgs = (data || []).filter((m) => m.kind === "image" && m.media_path), docs = (data || []).filter((m) => m.kind === "file" && m.media_path);
  if (!imgs.length) grid.append(el("p", { className: "empty", textContent: "لا توجد صور" }));
  imgs.forEach((m) => { const img = el("img", { className: "mthumb", alt: "صورة", loading: "lazy" }); signedUrl(m.media_path, "media").then((u) => { img.src = u; }); img.onclick = () => { $("lightbox").querySelector("img").src = img.src; $("lightbox").classList.remove("hidden"); }; grid.append(img); });
  if (!docs.length) files.append(el("li", { textContent: "لا توجد ملفات" }));
  docs.forEach((m) => { const ico = el("i", { className: "fileico" }); ico.innerHTML = SVG_DOC; const li = el("li", { className: "click" }, ico, el("span", { className: "grow" }, el("span", { textContent: (m.body || "").split(" · ")[0] || "ملف" }), el("small", { textContent: (m.body || "").split(" · ")[1] || "" }))); li.onclick = async () => { const u = await signedUrl(m.media_path, "media"); if (u) window.open(u, "_blank"); }; files.append(li); });
}

// ---------- images ----------
function mediaPath(ext) { return `${current}/${me.id}/${Date.now()}-${Math.random().toString(36).slice(2, 8)}.${ext}`; }
function blobToB64(blob) {
  return new Promise((ok, no) => { const r = new FileReader(); r.onload = () => ok(String(r.result).split(",")[1] || ""); r.onerror = no; r.readAsDataURL(blob); });
}
function nativeVideoTool() {
  const C = window.Capacitor;
  if (!C || !C.isNativePlatform || !C.isNativePlatform()) return null;
  const FS = C.Plugins && C.Plugins.Filesystem, VC = C.Plugins && C.Plugins.VideoCompress;
  return FS && VC ? { FS, VC } : null;
}
async function nativeCompressVideo(file, onProgress) {
  const t = nativeVideoTool();
  if (!t) return null;
  const { FS, VC } = t;
  const tag = Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
  const ext = (file.name && file.name.includes(".")) ? file.name.split(".").pop() : "mp4";
  const inName = "vcin-" + tag + "." + ext, outName = "vcout-" + tag + ".mp4";
  let handle = null;
  try {
    await FS.writeFile({ path: inName, data: await blobToB64(file), directory: "CACHE", recursive: true });
    const inUri = (await FS.getUri({ path: inName, directory: "CACHE" })).uri;
    const outUri = (await FS.getUri({ path: outName, directory: "CACHE" })).uri.replace(/^file:\/\//, "");
    try { handle = await VC.addListener("progress", (e) => { if (onProgress) onProgress(Math.max(0, Math.min(1, (e && e.pct) || 0))); }); } catch {}
    const res = await VC.compress({ inputPath: inUri, outputPath: outUri, maxHeight: 720, bitrate: 1500000 });
    const out = await FS.readFile({ path: outName, directory: "CACHE" });
    const bin = atob(out.data || "");
    const buf = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) buf[i] = bin.charCodeAt(i);
    return { blob: new Blob([buf], { type: "video/mp4" }), ms: (res && res.ms) || 0 };
  } finally {
    if (handle) { try { handle.remove(); } catch {} }
    try { await FS.deleteFile({ path: inName, directory: "CACHE" }); } catch {}
    try { await FS.deleteFile({ path: outName, directory: "CACHE" }); } catch {}
  }
}
function pendingMsg(kind, url, onCancel) {
  const box = $("msgs");
  const wrap = el("div", { className: "m mine pending" + (kind === "video" ? " img" : "") });
  let media;
  if (kind === "video") {
    media = el("video", { className: "pvid", src: url, preload: "metadata" });
    media.setAttribute("playsinline", "");
    media.muted = true;
  } else media = el("img", { className: "pic", src: url, alt: "صورة" });
  const txt = el("span", { className: "ptxt", textContent: kind === "video" ? "جارٍ تجهيز الفيديو…" : "جارٍ تجهيز الصورة…" });
  const status = el("div", { className: "pstat" }, el("span", { className: "pspin" }), txt);
  const bar = el("div", { className: "pbar" }, el("i", { className: "pfill" }));
  const fill = bar.firstChild;
  const cancel = el("button", { className: "pcancel", type: "button", title: "إلغاء" });
  cancel.innerHTML = ICONS.x;
  cancel.onclick = (e) => { e.stopPropagation(); if (onCancel) onCancel(); };
  wrap.append(media, status, bar, cancel);
  box.append(wrap);
  box.scrollTop = box.scrollHeight;
  return {
    node: wrap,
    set(text, pct) {
      txt.textContent = text;
      if (typeof pct === "number" && isFinite(pct)) { wrap.classList.remove("indet"); fill.style.width = Math.round(Math.max(0, Math.min(1, pct)) * 100) + "%"; }
      else { wrap.classList.add("indet"); fill.style.width = "40%"; }
    },
    remove() { wrap.remove(); },
  };
}
async function sendVideo(file) {
  if (!current) return;
  const native = !!nativeVideoTool();
  if (!native && file.size > 20 * 1024 * 1024) { alert("الفيديو أكبر من 20 ميغابايت. اختر مقطعًا أقصر أو أقل حجمًا."); return; }
  if (native && file.size > 150 * 1024 * 1024) { alert("الفيديو أكبر من 150 ميغابايت. اختر مقطعًا أقصر."); return; }
  const cid = current;
  const rt = replyTo ? replyTo.id : null;
  const rseg = replyTo && replySeg ? { start: replySeg.start, end: replySeg.end } : null;
  const url = URL.createObjectURL(file);
  let cancelled = false;
  const pend = pendingMsg("video", url, () => {
    cancelled = true;
    const t = nativeVideoTool();
    if (t) { try { t.VC.cancel({}); } catch {} }
    pend.remove();
    URL.revokeObjectURL(url);
  });
  (async () => {
    let blob = file, name = file.name || "فيديو", note = "";
    if (native && file.size > 4 * 1024 * 1024) {
      pend.set("جارٍ ضغط الفيديو… 0%", 0);
      try {
        const r = await nativeCompressVideo(file, (p) => { if (!cancelled) pend.set("جارٍ ضغط الفيديو… " + Math.round(p * 100) + "%", p); });
        if (r && r.blob && r.blob.size > 0 && r.blob.size < file.size) {
          blob = r.blob;
          name = (file.name || "فيديو").replace(/\.[^.]+$/, "") + ".mp4";
        } else note = "تعذّر تصغير الحجم · رُفع الأصل";
      } catch { note = "تعذّر ضغط الفيديو · رُفع الأصل"; }
    }
    if (cancelled) return;
    if (blob.size > 20 * 1024 * 1024) {
      pend.remove(); URL.revokeObjectURL(url);
      toast("الفيديو أكبر من 20 ميغابايت" + (note ? " حتى بعد الضغط" : ""));
      return;
    }
    pend.set("جارٍ إرسال الفيديو…");
    const path = mediaPath("vid");
    const up = await sb.storage.from("media").upload(path, new Blob([blob], { type: "application/octet-stream" }), { contentType: "application/octet-stream" });
    if (up.error) { pend.remove(); URL.revokeObjectURL(url); toast("تعذّر رفع الفيديو"); return; }
    sentSoundPending++;
    const { error } = await sb.from("messages").insert({
      conversation_id: cid, sender_id: me.id, reply_to: rt, kind: "file", media_path: path,
      body: `${name} · ${fmtSize(blob.size)}${note ? " · " + note : ""}`,
      ...(rseg ? { reply_start_ms: rseg.start, reply_end_ms: rseg.end } : {}),
    });
    pend.remove();
    URL.revokeObjectURL(url);
    if (error) { sentSoundPending = Math.max(0, sentSoundPending - 1); await sb.storage.from("media").remove([path]); toast("تعذّر إرسال الفيديو"); return; }
    if (current === cid) await fetchMsgs(true); else sentSoundPending = Math.max(0, sentSoundPending - 1);
    if (current === cid) { setReply(null); await fetchMsgs(true); }
    refreshSummary();
  })();
}
$("img-file").onchange = async (e) => {
  const file = e.target.files[0];
  e.target.value = "";
  if (!file || !current) return;
  if ((file.type || "").startsWith("video/") || VID_EXT.test(file.name || "")) { sendVideo(file); return; }
  const cid = current;
  const rt = replyTo ? replyTo.id : null;
  const rseg = replyTo && replySeg ? { start: replySeg.start, end: replySeg.end } : null;
  const url = URL.createObjectURL(file);
  const preview = el("img", { src: url, className: "prev-img", alt: "صورة" });
  const cap = el("input", { placeholder: "تعليق (اختياري)", maxLength: 500 });
  const err = el("p", { className: "err" });
  const send = el("button", { className: "primary", textContent: "إرسال" });
  const cancel = el("button", { textContent: "إلغاء", onclick: () => { URL.revokeObjectURL(url); closeModal(); } });
  // the preview opens at once; compression happens in the background
  const ready = (async () => {
    try { return { blob: await compressImage(file) }; }
    catch (ex) { return { error: ex }; }
  })();
  openModal(preview, cap, err, el("div", { className: "sheet" }, send, cancel));
  send.onclick = async () => {
    send.disabled = true; err.textContent = "جارٍ الرفع…";
    const res = await ready;
    if (res.error) {
      err.textContent = res.error.message === "input_too_big" ? "الصورة كبيرة جدًا" : res.error.message === "too_big" ? "تعذّر تصغير الصورة" : "هذا ليس ملف صورة";
      send.disabled = false; return;
    }
    const blob = res.blob || file;
    const path = mediaPath("jpg");
    const up = await sb.storage.from("media").upload(path, blob, { contentType: "image/jpeg" });
    if (up.error) { err.textContent = "تعذّر رفع الصورة"; send.disabled = false; return; }
    sentSoundPending++;
    const { error } = await sb.from("messages").insert({
      conversation_id: cid, sender_id: me.id, reply_to: rt, kind: "image", media_path: path, body: cap.value.trim(),
      ...(rseg ? { reply_start_ms: rseg.start, reply_end_ms: rseg.end } : {}),
    });
    if (error) { sentSoundPending = Math.max(0, sentSoundPending - 1); await sb.storage.from("media").remove([path]); err.textContent = "تعذّر إرسال الصورة"; send.disabled = false; return; }
    if (current !== cid) sentSoundPending = Math.max(0, sentSoundPending - 1);
    if (current === cid) { setReply(null); await fetchMsgs(true); }
    refreshSummary();
    URL.revokeObjectURL(url); closeModal();
  };
};
// ---------- voice messages ----------
let recorder = null, voice = null;
function voiceUI(state) {   // idle | rec | prev
  $("rec-bar").classList.toggle("hidden", state !== "rec");
  $("voice-prev").classList.toggle("hidden", state !== "prev");
  $("send-form").classList.toggle("hidden", state !== "idle" || convBlocked());
  $("blocked-note").classList.toggle("hidden", state !== "idle" || !convBlocked());
  if (state === "prev") { try { $("vp-audio").currentTime = 0; } catch {} vpPaint(); }
}
function cancelVoice() {
  if (recorder) { recorder.cancel(); recorder = null; }
  try { $("vp-audio").pause(); } catch {}
  if (voice) { URL.revokeObjectURL(voice.url); voice = null; }
  voiceUI("idle");
}
function voiceFallback(reason) {
  $("voice-file-btn").classList.remove("hidden");
  alert(reason + "\n\nإن لم ينجح ذلك، استخدم زر الميكروفون الثاني الظاهر في الشريط: يسجّل من تطبيق الصوت في الجهاز.");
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
  if (f.size > 5 * 1024 * 1024) { alert("الملف أكبر من 5 ميغابايت. سجّل مقطعًا أقصر."); return; }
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
// custom player row over the hidden <audio id="vp-audio">
const vpAudio = $("vp-audio");
function vpPaint() {
  const d = isFinite(vpAudio.duration) && vpAudio.duration > 0 ? vpAudio.duration : (voice ? voice.secs : 0);
  const t = vpAudio.currentTime || 0;
  $("vp-fill").style.width = (d ? Math.min(100, (t / d) * 100) : 0) + "%";
  $("vp-time").textContent = fmtSecs(Math.round(t)) + " / " + fmtSecs(Math.round(d));
}
$("vp-play").onclick = (e) => {
  e.preventDefault();
  if (!vpAudio.src) return;
  if (vpAudio.paused) vpAudio.play().catch(() => {}); else vpAudio.pause();
};
vpAudio.addEventListener("play", () => { $("vp-play").innerHTML = ICONS.pause; });
vpAudio.addEventListener("pause", () => { $("vp-play").innerHTML = ICONS.play; });
vpAudio.addEventListener("timeupdate", vpPaint);
vpAudio.addEventListener("loadedmetadata", vpPaint);
vpAudio.addEventListener("ended", () => { try { vpAudio.currentTime = 0; } catch {} vpPaint(); });
$("vp-prog").addEventListener("click", (e) => {
  const d = isFinite(vpAudio.duration) && vpAudio.duration > 0 ? vpAudio.duration : 0;
  if (!d) return;
  const r = $("vp-prog").getBoundingClientRect();
  const f = (r.right - e.clientX) / r.width;   // RTL: time grows from the right
  vpAudio.currentTime = Math.min(1, Math.max(0, f)) * d;
  vpPaint();
});
$("vp-send").onclick = async () => {
  if (!voice || !current) return;
  const v = voice;
  $("vp-send").disabled = true;
  const type = baseMime(v.mime);
  const path = mediaPath(extOf(type));
  const up = await sb.storage.from("media").upload(path, v.blob, { contentType: type });
  if (up.error) { alert("تعذّر رفع التسجيل"); $("vp-send").disabled = false; return; }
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
      typingTick();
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
  const t = $("typing"); t.replaceChildren();
  if (!names.length) return;
  t.append(el("span", { className: "typingb" },
    el("span", { className: "tdots" }, el("i"), el("i"), el("i")),
    document.createTextNode(names.length === 1 ? ` ${names[0]} يكتب` : ` ${names.join("، ")} يكتبون`)));
}
$("msg-input").addEventListener("input", () => {
  if (current) { const v = $("msg-input").value; if (v) drafts[current] = v; else delete drafts[current]; saveDraftsSoon(); }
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
  if (!data || !data.length) grid.append(el("small", { className: "sub", textContent: "لا توجد ملصقات. أنشئ ملصقًا من صورة أو فيديو." }));
  for (const s of data || []) {
    const img = el("img", { alt: "" });
    signedUrl(s.path).then((u) => { img.src = u; });
    const x = el("button", { className: "x", title: "حذف" }); x.innerHTML = ICONS.x;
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
async function handleStickerFile(file, msg) {
  msg.textContent = "";
  if (!file) return;
  try {
    msg.textContent = "جارٍ التجهيز...";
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
    msg.textContent = m === "too_big" || m === "input_too_big" ? "الملف كبير، جرّب ملفًا أصغر أو أقصر" : m === "type" ? "اختر صورة أو فيديو" : "تعذّر إنشاء الملصق";
  }
}
$("sticker-file").onchange = (e) => { const f = e.target.files[0]; e.target.value = ""; handleStickerFile(f, $("sticker-msg")); };

// ---------- groups ----------
function openNewGroup() {
  const name = el("input", { placeholder: "اسم المجموعة" });
  const err = el("p", { className: "err" });
  const ul = el("ul", { className: "list" });
  if (!friends.length) ul.append(el("li", { textContent: "أضف أصدقاء أولًا" }));
  friends.forEach((p) => {
    const cb = el("input", { type: "checkbox", value: p.id });
    cb.style.width = "auto"; cb.style.margin = "0";
    ul.append(el("li", {}, el("label", { className: "row" }, cb, p.display_name)));
  });
  const create = el("button", { className: "primary", textContent: "إنشاء" });
  create.onclick = async () => {
    const ids = [...ul.querySelectorAll("input:checked")].map((i) => i.value);
    if (!name.value.trim()) { err.textContent = "اكتب اسمًا للمجموعة"; return; }
    if (!ids.length) { err.textContent = "اختر صديقًا واحدًا على الأقل"; return; }
    const { data, error } = await sb.rpc("create_group", { gname: name.value.trim(), member_ids: ids });
    if (error) { err.textContent = "حدث خطأ"; return; }
    closeModal();
    await loadConvs();
    nav("chats");
    openConv(data);
  };
  openModal(el("h2", { className: "engrave", textContent: "مجموعة جديدة" }), name, ul, err,
    el("div", { className: "row" }, el("button", { className: "ghost", textContent: "إلغاء", onclick: closeModal }), create));
}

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
    .on("postgres_changes", { event: "INSERT", schema: "public", table: "messages" }, (p) => { if (p.new.sender_id !== me.id) markDelivered(p.new.conversation_id, p.new.id); if (p.new.conversation_id === current) fetchMsgs(true); refreshSummary(); notifyMsg(p.new); })
    .on("postgres_changes", { event: "UPDATE", schema: "public", table: "messages" }, (p) => { if (p.new.conversation_id === current) { syncDeleted(current); syncEdits(current); } })
    .on("postgres_changes", { event: "*", schema: "public", table: "reactions" }, () => { if (current) syncReactions(current); })
    .on("postgres_changes", { event: "*", schema: "public", table: "poll_votes" }, () => { if (current) syncPolls(current); })
    .on("postgres_changes", { event: "*", schema: "public", table: "reads" }, (p) => { if (current && p.new && p.new.conversation_id === current) syncReads(current); })
    .on("postgres_changes", { event: "*", schema: "public", table: "deliveries" }, (p) => { if (current && p.new && p.new.conversation_id === current) syncDelivered(current); })
    .on("postgres_changes", { event: "*", schema: "public", table: "friendships" }, () => loadFriends())
    .on("postgres_changes", { event: "INSERT", schema: "public", table: "members" }, () => loadConvs())
    .on("postgres_changes", { event: "DELETE", schema: "public", table: "members" }, () => loadConvs())
    .subscribe();
  beat();
  timers.push(setInterval(beat, 25000));
  let pollN = 0; timers.push(setInterval(() => { if (!document.body.classList.contains("kb") || pollN % 3 === 0) fetchMsgs(++pollN % 5 !== 0); else pollN++; }, 3000));
  timers.push(setInterval(() => { if (document.body.classList.contains("kb")) return; refreshSummary(); }, 5000));
  timers.push(setInterval(() => { if (document.body.classList.contains("kb")) return; refreshProfiles(); }, 12000));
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

new MutationObserver(() => { const s = $("chat-status"); s.classList.toggle("online", s.textContent.includes("متصل الآن")); }).observe($("chat-status"), { childList: true, characterData: true, subtree: true });

// ================= device gallery save =================
async function saveMedia(m) {
  const u = await signedUrl(m.media_path, "media");
  if (!u) { toast("تعذّر الحفظ"); return; }
  const ext = (m.media_path.split(".").pop() || "bin").toLowerCase();
  const isVidFile = isVid(m.media_path) || ["mp4", "mov", "webm", "3gp", "mkv", "m4v"].includes(ext);
  const name = "chatra-" + m.id + (isVidFile ? ".mp4" : "." + ext);
  const mime = isVidFile ? "video/mp4" : (ext === "png" ? "image/png" : "image/jpeg");
  try {
    const res = await fetch(u);
    const blob = await res.blob();
    const SM = window.Capacitor && Capacitor.Plugins && Capacitor.Plugins.SaveMedia;
    if (SM) {
      await SM.save({ data: await blobToB64(blob), name, mime });
      toast(isVidFile ? "تم الحفظ في فيديوهات الجهاز" : "تم الحفظ في معرض الصور");
      return;
    }
    const FS = window.Capacitor && Capacitor.Plugins && Capacitor.Plugins.Filesystem;
    if (IN_APP && FS) {
      await FS.writeFile({ path: name, data: await blobToB64(blob), directory: "DOCUMENTS", recursive: true });
      toast("تم الحفظ في ملفات الجهاز");
      return;
    }
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = name;
    document.body.append(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 5000);
    toast("بدأ التنزيل");
  } catch { toast("تعذّر الحفظ"); }
}

// ================= statuses (حالات) =================
const STATUS_TTL_MS = 24 * 3600 * 1000;
let statuses = [];
const seenStatus = () => { try { return JSON.parse(localStorage.getItem("chatra_seen_status") || "{}"); } catch { return {}; } };
const markSeen = (uid, id) => { const s = seenStatus(); s[uid] = Math.max(Number(s[uid] || 0), Number(id)); try { localStorage.setItem("chatra_seen_status", JSON.stringify(s)); } catch {} };

async function loadStatuses() {
  const { data } = await sb.from("statuses").select("*").gt("expires_at", new Date().toISOString()).order("created_at");
  statuses = data || [];
  const ids = [...new Set(statuses.map((s) => s.user_id))].filter((id) => !profiles[id]);
  if (ids.length) await cacheProfiles(ids);
  paintStatusStrip();
}
function statusGroups() {
  const map = new Map();
  statuses.forEach((s) => { (map.get(s.user_id) || map.set(s.user_id, []).get(s.user_id)).push(s); });
  const seen = seenStatus();
  const arr = [...map.entries()].map(([uid, items]) => ({ uid, items, unseen: items.some((i) => Number(i.id) > Number(seen[uid] || 0)) }));
  arr.sort((a, b) => (b.unseen ? 1 : 0) - (a.unseen ? 1 : 0));
  return arr;
}
function paintStatusStrip() {
  let strip = $("status-strip");
  if (!strip) return;
  const groups = statusGroups();
  const mine = groups.find((g) => g.uid === me.id);
  strip.replaceChildren();
  const add = el("button", { className: "stitem mine", type: "button" });
  const av = el("span", { className: "sring" + (mine ? " has" : "") }, avatarNode(me, "sm"));
  add.append(av, el("span", { className: "sname", textContent: "حالتي" }));
  if (!mine) {
    const plus = el("i", { className: "splus" });
    plus.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"><path d="M12 5v14M5 12h14"/></svg>';
    av.append(plus);
  }
  add.onclick = () => (mine ? openStatusViewer([mine], 0) : statusComposer());
  strip.append(add);
  groups.filter((g) => g.uid !== me.id).forEach((g) => {
    const b = el("button", { className: "stitem" + (g.unseen ? " new" : ""), type: "button" });
    b.append(el("span", { className: "sring" + (g.unseen ? " new" : "") }, avatarNode(profiles[g.uid], "sm")), el("span", { className: "sname", textContent: (profiles[g.uid]?.display_name || "مستخدم").split(" ")[0] }));
    b.onclick = () => { const all = statusGroups(); openStatusViewer(all, all.findIndex((x) => x.uid === g.uid)); };
    strip.append(b);
  });
}
function openStatusViewer(groups, start) {
  let gi = Math.max(0, start || 0), si = 0;
  const ov = el("div", { className: "sv-overlay" });
  const bars = el("div", { className: "sv-bars" });
  const head = el("div", { className: "sv-head" });
  const body = el("div", { className: "sv-body" });
  const close = el("button", { className: "sv-close", type: "button", title: "رجوع" });
  close.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.3" stroke-linecap="round" stroke-linejoin="round"><path d="M9 5l7 7-7 7"/></svg>';
  close.onclick = () => ov.remove();
  head.append(el("span", { className: "sv-av" }), el("span", { className: "sv-who" }), close);
  const del = el("button", { className: "sv-del", type: "button", textContent: "حذف الحالة" });
  ov.append(bars, head, body, del);
  document.body.append(ov);
  let timer = null;
  const render = () => {
    const g = groups[gi];
    if (!g) { ov.remove(); return; }
    const item = g.items[si];
    if (!item) { ov.remove(); return; }
    head.querySelector(".sv-av").replaceChildren(avatarNode(profiles[g.uid], "sm"));
    head.querySelector(".sv-who").replaceChildren(
      el("b", { textContent: g.uid === me.id ? "أنت" : (profiles[g.uid]?.display_name || "مستخدم") }),
      el("small", { textContent: fmtList(item.created_at) }));
    bars.replaceChildren();
    g.items.forEach((_, i) => {
      const b = el("i", { className: "sv-bar" + (i < si ? " done" : i === si ? " on" : "") });
      if (i === si) b.style.setProperty("--dur", (item.kind === "text" ? 6000 : 15000) + "ms");
      bars.append(b);
    });
    body.replaceChildren();
    if (item.kind === "text") {
      body.append(el("div", { className: "sv-text", textContent: item.body }));
    } else if (item.kind === "image") {
      const img = el("img", { className: "sv-img", alt: "حالة" });
      signedUrl(item.media_path, "statuses").then((u) => { if (u) img.src = u; });
      body.append(img);
      if (item.body) body.append(el("div", { className: "sv-cap", textContent: item.body }));
    } else {
      const v = el("video", { className: "sv-vid", playsinline: true, autoplay: true, muted: false });
      v.setAttribute("playsinline", "");
      signedUrl(item.media_path, "statuses").then((u) => { if (u) { v.src = u; v.play().catch(() => {}); } });
      body.append(v);
      if (item.body) body.append(el("div", { className: "sv-cap", textContent: item.body }));
    }
    del.style.display = g.uid === me.id ? "" : "none";
    markSeen(g.uid, item.id);
    clearTimeout(timer);
    timer = setTimeout(() => { next(); }, item.kind === "text" ? 6000 : 15000);
  };
  const next = () => {
    const g = groups[gi];
    if (!g) { ov.remove(); return; }
    si++;
    if (si >= g.items.length) { gi++; si = 0; if (gi >= groups.length) { ov.remove(); return; } }
    render();
  };
  const prev = () => {
    si--;
    if (si < 0) { gi--; if (gi < 0) { gi = 0; si = 0; } else si = groups[gi].items.length - 1; }
    render();
  };
  body.addEventListener("click", (e) => {
    const r = body.getBoundingClientRect();
    if ((e.clientX - r.left) / r.width > 0.5) prev(); else next();
  });
  del.onclick = async (e) => {
    e.stopPropagation();
    const item = groups[gi].items[si];
    del.disabled = true;
    await sb.from("statuses").delete().eq("id", item.id);
    del.disabled = false;
    groups[gi].items = groups[gi].items.filter((x) => x.id !== item.id);
    if (!groups[gi].items.length) { groups.splice(gi, 1); si = 0; if (gi >= groups.length) gi = Math.max(0, groups.length - 1); }
    loadStatuses();
    render();
  };
  render();
}
function statusComposer() {
  const ta = el("textarea", { rows: 3, maxLength: 300, placeholder: "ماذا يدور في بالك؟" });
  const err = el("p", { className: "err" });
  const pick = (accept, kind) => {
    const inp = el("input", { type: "file", accept, className: "hidden" });
    document.body.append(inp);
    inp.onchange = async () => {
      const f = inp.files[0];
      inp.remove();
      if (!f) return;
      err.textContent = "جارٍ الرفع…";
      try {
        let blob = f;
        if (kind === "image") { try { blob = await compressImage(f); } catch { blob = f; } }
        const ext = kind === "video" ? "vid" : "jpg";
        const path = `${me.id}/st-${Date.now()}.${ext}`;
        const up = await sb.storage.from("statuses").upload(path, new Blob([blob], { type: "application/octet-stream" }), { contentType: "application/octet-stream", upsert: true });
        if (up.error) { err.textContent = "تعذّر رفع الوسائط"; return; }
        const { error } = await sb.from("statuses").insert({ user_id: me.id, kind, body: ta.value.trim(), media_path: path, expires_at: new Date(Date.now() + STATUS_TTL_MS).toISOString() });
        if (error) { err.textContent = "تعذّر نشر الحالة"; return; }
        closeModal();
        loadStatuses();
        toast("نُشرت الحالة · تنتهي بعد ٢٤ ساعة");
      } catch { err.textContent = "تعذّر نشر الحالة"; }
    };
    inp.click();
  };
  const text = el("button", { className: "primary", textContent: "نشر الحالة" });
  text.onclick = async () => {
    const b = ta.value.trim();
    if (!b) { err.textContent = "اكتب شيئًا أولًا"; return; }
    text.disabled = true;
    const { error } = await sb.from("statuses").insert({ user_id: me.id, kind: "text", body: b, expires_at: new Date(Date.now() + STATUS_TTL_MS).toISOString() });
    text.disabled = false;
    if (error) { err.textContent = "تعذّر نشر الحالة"; return; }
    closeModal();
    loadStatuses();
    toast("نُشرت الحالة · تنتهي بعد ٢٤ ساعة");
  };
  openModal(
    el("h2", { className: "engrave", textContent: "حالة جديدة" }), ta, err,
    el("div", { className: "row" },
      el("button", { textContent: "صورة", onclick: () => pick("image/*", "image") }),
      el("button", { textContent: "فيديو", onclick: () => pick("video/*", "video") })),
    text,
    el("p", { className: "sub", textContent: "تظهر حالتك لمن تحادثهم، وتُحذف تلقائيًا بعد ٢٤ ساعة." }),
    el("button", { textContent: "إلغاء", onclick: closeModal }));
}

// ================= support tickets (البلاغات) =================
const TICKET_KEY = "chatra_ticket_token";
const ticketToken = () => { try { return localStorage.getItem(TICKET_KEY); } catch { return null; } };
const setTicketToken = (t) => { try { t ? localStorage.setItem(TICKET_KEY, t) : localStorage.removeItem(TICKET_KEY); } catch {} };
let myTicket = null;

async function ticketSend(body) {
  const { data, error } = await sb.rpc("ticket_open", { p_body: body, p_token: ticketToken() });
  if (error) return { error };
  if (data && data.token) setTicketToken(data.token);
  return { data };
}
async function ticketFetch() {
  const { data, error } = await sb.rpc("ticket_get", { p_token: ticketToken() });
  if (error) return { error };
  return { data };
}
function ticketRow() {
  const li = el("li", { className: "crow ticket" });
  const av = el("span", { className: "avwrap" }, el("span", { className: "savatar" }, "د"));
  const body = el("span", { className: "cbody" },
    el("b", { textContent: "دعم CHAT.RA" }),
    el("small", { className: "snippet", textContent: (myTicket && myTicket.lastBody) || "تذكرة دعم مفتوحة" }));
  li.append(av, body, el("span", { className: "cmeta" }, el("small", { className: "ctime", textContent: myTicket && myTicket.lastAt ? fmtList(myTicket.lastAt) : "" })));
  li.onclick = () => openTicketView();
  return li;
}
async function refreshTicket() {
  if (!me) return;
  const { data } = await ticketFetch();
  const expired = data && data.ticket && data.ticket.expires_at && new Date(data.ticket.expires_at).getTime() < Date.now();
  if (data && data.ticket && !expired) {
    const msgs = data.messages || [];
    const last = msgs[msgs.length - 1];
    myTicket = { ...data.ticket, lastBody: last ? last.body : "", lastAt: last ? last.created_at : data.ticket.created_at, count: msgs.length };
  } else myTicket = null;
  if (typeof convSig !== "undefined") convSig = "";
  if (typeof renderConvs === "function" && $("chat-list")) renderConvs();
  paintTicketBubble();
}
function ticketBubbles(msgs) {
  return msgs.map((m) => {
    const mine = m.author === "user";
    return el("div", { className: "m" + (mine ? " mine" : "") },
      !mine ? el("span", { className: "who" }, el("span", { className: "savatar xs" }, "د"), "دعم CHAT.RA") : "",
      el("div", { textContent: m.body }),
      el("span", { className: "t", textContent: fmt(m.created_at) }));
  });
}
async function openTicketView(ticketId) {
  const admin = !!me?.is_admin && !!ticketId;
  const box = el("div", { className: "tk-msgs" });
  const err = el("p", { className: "err" });
  const ta = el("textarea", { rows: 1, maxLength: 2000, placeholder: "اكتب رسالتك…" });
  const send = el("button", { className: "primary", textContent: "إرسال" });
  const panel = el("div", { className: "tk-panel" });
  const head = el("div", { className: "tk-head" },
    el("span", { className: "savatar" }, "د"),
    el("span", { className: "tk-title" }, el("b", { textContent: "دعم CHAT.RA" }), el("small", { textContent: admin ? "قسم البلاغات" : "سنرد عليك في أقرب وقت" })));
  const close = el("button", { className: "tk-close", type: "button" });
  close.innerHTML = ICONS.x;
  head.append(close);
  panel.append(head, box, err, el("div", { className: "tk-compose" }, ta, send));
  document.body.append(panel);
  close.onclick = () => { clearInterval(poll); panel.remove(); };
  let poll = null;
  const load = async () => {
    const { data, error } = admin ? await sb.rpc("admin_ticket_get", { p_ticket: ticketId }) : await ticketFetch();
    if (error) { err.textContent = "تعذّر تحميل التذكرة"; return; }
    const msgs = (data && data.messages) || [];
    if (!msgs.length && !admin) {
      box.replaceChildren(el("p", { className: "empty", textContent: "لا توجد تذكرة بعد. اكتب رسالتك وسنرد عليك." }));
    } else {
      box.replaceChildren(...ticketBubbles(msgs));
      box.scrollTop = box.scrollHeight;
    }
    if (data && data.ticket) {
      const exp = data.ticket.expires_at;
      err.textContent = exp ? "تُحذف التذكرة تلقائيًا بعد انتهاء المدة إن لم يصلنا رد منك." : "";
    }
  };
  send.onclick = async () => {
    const b = ta.value.trim();
    if (!b) return;
    send.disabled = true;
    const r = admin ? await sb.rpc("admin_ticket_reply", { p_ticket: ticketId, p_body: b }) : await ticketSend(b);
    send.disabled = false;
    if (r.error) { err.textContent = "تعذّر الإرسال"; return; }
    ta.value = "";
    await load();
    if (!admin) refreshTicket();
  };
  await load();
  poll = setInterval(load, 8000);
}
async function showReportEntry() {
  // used from the settings card and from the login screen
  if (me && me.is_admin) return showAdminTickets();
  if (me) {
    const { data } = await ticketFetch();
    if (data && data.ticket) return openTicketView();
  }
  const ta = el("textarea", { rows: 4, maxLength: 2000, placeholder: "اشرح مشكلتك بالتفصيل" });
  const err = el("p", { className: "err" });
  const send = el("button", { className: "primary", textContent: "إرسال البلاغ" });
  send.onclick = async () => {
    const b = ta.value.trim();
    if (!b) { err.textContent = "اكتب رسالتك أولًا"; return; }
    send.disabled = true;
    const r = await ticketSend(b);
    send.disabled = false;
    if (r.error) { err.textContent = "تعذّر إرسال البلاغ"; return; }
    closeModal();
    paintTicketBubble();
    openTicketView();
  };
  openModal(el("h2", { className: "engrave", textContent: "الإبلاغ عن مشكلة" }), ta, err,
    el("p", { className: "sub", textContent: "سيفتح لك هذا محادثة مع دعم CHAT.RA، وستصلك رسالة تأكيد فورًا." }),
    el("div", { className: "sheet" }, send, el("button", { textContent: "إلغاء", onclick: closeModal })));
}
async function showAdminTickets() {
  const list = el("div", { className: "tk-list" });
  const err = el("p", { className: "err" });
  const reload = async () => {
    list.replaceChildren();
    const { data, error } = await sb.rpc("admin_ticket_list");
    if (error) { err.textContent = "تعذّر تحميل البلاغات"; return; }
    if (!data || !data.length) { list.append(el("p", { className: "empty", textContent: "لا توجد بلاغات مفتوحة" })); return; }
    data.forEach((t) => {
      const row = el("button", { className: "tk-row", type: "button" },
        el("span", { className: "savatar" }, "د"),
        el("span", { className: "grow" },
          el("b", { textContent: (t.reporter_name || "مستخدم") + (t.origin === "login" ? " · شاشة الدخول" : "") }),
          el("small", { textContent: (t.last_body || "").slice(0, 70) })),
        el("small", { className: "ctime", textContent: fmtList(t.last_user_at) }));
      row.onclick = () => openTicketView(t.ticket_id);
      list.append(row);
    });
  };
  openModal(el("h2", { className: "engrave", textContent: "قسم البلاغات" }), err, list,
    el("button", { textContent: "إغلاق", onclick: () => { closeModal(); reload(); } }));
  reload();
}
function paintTicketBubble() {
  let b = $("ticket-bubble");
  const authVisible = !$("auth").classList.contains("hidden");
  const hasTicket = !!ticketToken();
  if (!authVisible) { if (b) b.remove(); return; }
  if (!b) {
    b = el("button", { id: "ticket-bubble", className: "tk-bubble", type: "button" },
      el("span", { className: "savatar" }, "د"), el("span", { textContent: hasTicket ? "دعم CHAT.RA · بلاغك" : "الدعم" }));
    b.onclick = () => showReportEntry();
    document.body.append(b);
  }
  b.lastChild.textContent = hasTicket ? "دعم CHAT.RA · بلاغك" : "الدعم";
}
