import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { SUPABASE_URL, SUPABASE_KEY } from "./config.js";
import { makeSticker } from "./stickers.js";
import { decorate } from "./deco.js";

const sb = createClient(SUPABASE_URL, SUPABASE_KEY);
const $ = (id) => document.getElementById(id);
const DOMAIN = "@chatapp.example.com";
const ONLINE_MS = 90000;

let me = null, mode = "login";
let convs = [], profiles = {}, friends = [], rels = [];
let current = null, lastId = 0, replyTo = null;
let channel = null, typingCh = null, typingReady = false;
let timers = [];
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
const isOnline = (p) => p && p.last_seen && Date.now() - new Date(p.last_seen).getTime() < ONLINE_MS;
function statusText(p) {
  if (!p || !p.last_seen) return "";
  if (isOnline(p)) return "متصل الآن";
  const d = new Date(p.last_seen), now = new Date();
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
      const { data, error } = await sb.auth.signUp({ email: username + DOMAIN, password, options: { data: { username, display_name } } });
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
  me = null; current = null;
  stopLive();
  $("app").classList.add("hidden");
  $("auth").classList.remove("hidden");
  $("f-pass").value = "";
}

async function boot(user) {
  if (me && me.id === user.id) return;
  const { data, error } = await sb.from("profiles").select("*").eq("id", user.id).single();
  if (error || !data) { $("auth-err").textContent = "ما قدرت أحمّل الحساب"; return; }
  me = data;
  profiles[me.id] = me;
  $("me-name").textContent = me.display_name;
  $("me-user").textContent = "@" + me.username;
  $("auth").classList.add("hidden");
  $("app").classList.remove("hidden", "in-chat");
  $("chat").classList.add("hidden");
  $("placeholder").classList.remove("hidden");
  await Promise.all([loadFriends(), loadConvs()]);
  startLive();
}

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
    rl.append(el("li", {}, el("span", {}, p.display_name, el("small", { textContent: "@" + p.username })),
      el("span", {}, el("button", { className: "primary", textContent: "قبول", onclick: async () => { await sb.from("friendships").update({ status: "accepted" }).eq("id", r.id); loadFriends(); } }),
        " ", el("button", { className: "ghost", textContent: "رفض", onclick: async () => { await sb.from("friendships").delete().eq("id", r.id); loadFriends(); } }))));
  });
  outgoing.forEach((r) => {
    const p = profiles[r.addressee]; if (!p) return;
    rl.append(el("li", {}, el("span", {}, p.display_name, el("small", { textContent: "@" + p.username })), el("small", { textContent: "بانتظار القبول" })));
  });
  const badge = $("badge");
  badge.textContent = incoming.length; badge.classList.toggle("hidden", !incoming.length);

  const fl = $("friend-list"); fl.replaceChildren();
  friends.forEach((p) => {
    const li = el("li", { className: "click" },
      el("span", {}, el("span", { className: "dot" + (isOnline(p) ? " on" : "") }), p.display_name, el("small", { textContent: "@" + p.username })),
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
    el("h2", { className: "engrave", textContent: p.display_name }),
    el("p", { className: "sub", textContent: "@" + p.username }),
    el("p", {}, el("span", { className: "dot" + (isOnline(profiles[uid]) ? " on" : "") }), statusText(profiles[uid])),
    msg, actions);
}

// ---------- conversations ----------
async function loadConvs() {
  if (!me) return;
  const { data: cs } = await sb.from("conversations").select("*").order("created_at", { ascending: false });
  const { data: ms } = await sb.from("members").select("*");
  const byConv = {};
  (ms || []).forEach((m) => (byConv[m.conversation_id] ||= []).push(m.user_id));
  await cacheProfiles(Object.values(byConv).flat().filter((id) => !profiles[id]));
  convs = (cs || []).map((c) => {
    const others = (byConv[c.id] || []).filter((id) => id !== me.id).map((id) => profiles[id]).filter(Boolean);
    return { ...c, members: byConv[c.id] || [], other: others[0], title: c.kind === "group" ? c.name : (others[0]?.display_name || "محادثة") };
  });
  renderConvs();
  if (current) updateHeader();
}
function renderConvs() {
  const ul = $("chat-list"); ul.replaceChildren();
  convs.forEach((c) => {
    const li = el("li", { className: "click" + (c.id === current ? " sel" : "") },
      el("span", {}, (c.kind === "group" ? "👥 " : ""), c.title));
    li.onclick = () => openConv(c.id);
    ul.append(li);
  });
  $("chats-empty").classList.toggle("hidden", convs.length > 0);
}
async function openDirect(uid) {
  const { data, error } = await sb.rpc("start_direct", { other: uid });
  if (error) { alert("ما قدرت أفتح المحادثة"); return; }
  await loadConvs();
  nav("chats");
  openConv(data);
}

function curConv() { return convs.find((x) => x.id === current); }
async function updateHeader() {
  const c = curConv(); if (!c) return;
  $("chat-title").textContent = c.title;
  const ids = c.members.filter((id) => id !== me.id);
  const { data } = await sb.from("profiles").select("*").in("id", ids);
  (data || []).forEach((p) => (profiles[p.id] = p));
  if (c.kind === "group") {
    const on = ids.filter((id) => isOnline(profiles[id])).length;
    $("chat-status").textContent = `${c.members.length} أعضاء` + (on ? ` · ${on} متصل` : "");
  } else {
    $("chat-status").textContent = statusText(profiles[ids[0]]);
  }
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
      el("span", {}, el("span", { className: "dot" + (isOnline(p) ? " on" : "") }), p.display_name + (p.id === me.id ? " (أنت)" : ""),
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
  setReply(null);
  msgCache.clear();
  lastId = 0;
  renderConvs();
  updateHeader();
  joinTyping(id);
  await fetchMsgs();
  $("msg-input").focus();
}
$("back").onclick = () => { $("app").classList.remove("in-chat"); current = null; leaveTyping(); renderConvs(); };

// ---------- messages ----------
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
}

async function signedUrl(path) {
  const c = urlCache.get(path);
  if (c && c.exp > Date.now()) return c.url;
  const { data } = await sb.storage.from("stickers").createSignedUrl(path, 3600);
  if (!data) return "";
  urlCache.set(path, { url: data.signedUrl, exp: Date.now() + 3000 * 1000 });
  return data.signedUrl;
}

const snippet = (m) => (m ? (m.kind === "sticker" ? "🏷️ ملصق" : m.body) : "رسالة محذوفة");

async function addMsg(m) {
  if (m.id <= lastId) return;
  lastId = m.id;
  const box = $("msgs");
  const mine = m.sender_id === me.id;
  const c = curConv();
  const sticker = m.kind === "sticker";
  const bubble = el("div", { className: "m" + (mine ? " mine" : "") + (sticker ? " stk" : ""), id: "m-" + m.id });
  if (!mine && c && c.kind === "group") bubble.append(el("span", { className: "who", textContent: profiles[m.sender_id]?.display_name || "؟" }));
  if (m.reply_to) {
    const ref = msgCache.get(m.reply_to);
    const q = el("div", { className: "quote" }, el("b", { textContent: ref ? (ref.sender_id === me.id ? "أنت" : profiles[ref.sender_id]?.display_name || "؟") : "" }), el("span", { textContent: snippet(ref) }));
    q.onclick = (e) => {
      e.stopPropagation();
      const t = $("m-" + m.reply_to);
      if (t) { t.scrollIntoView({ block: "center", behavior: "smooth" }); t.classList.add("flash"); setTimeout(() => t.classList.remove("flash"), 1200); }
    };
    bubble.append(q);
  }
  if (sticker) {
    const img = el("img", { alt: "ملصق" });
    signedUrl(m.sticker_path).then((u) => { img.src = u; });
    bubble.append(img);
  } else bubble.append(document.createTextNode(m.body));
  bubble.append(el("span", { className: "t", textContent: fmt(m.created_at) }));
  bubble.onclick = () => messageMenu(m);
  const near = box.scrollHeight - box.scrollTop - box.clientHeight < 160;
  box.append(bubble);
  if (near || mine) box.scrollTop = box.scrollHeight;
}

function messageMenu(m) {
  openModal(
    el("div", { className: "quote" }, el("span", { textContent: snippet(m) })),
    el("div", { className: "sheet" },
      el("button", { className: "primary", textContent: "رد", onclick: () => { closeModal(); setReply(m); } }),
      el("button", { textContent: "إلغاء", onclick: closeModal })));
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

async function insertMessage(fields) {
  const row = { conversation_id: current, sender_id: me.id, reply_to: replyTo ? replyTo.id : null, ...fields };
  const { error } = await sb.from("messages").insert(row);
  if (error) { alert("ما انرسلت الرسالة"); return false; }
  setReply(null);
  fetchMsgs();
  return true;
}
$("send-form").onsubmit = async (e) => {
  e.preventDefault();
  const body = $("msg-input").value.trim();
  if (!body || !current) return;
  $("msg-input").value = "";
  if (!(await insertMessage({ body, kind: "text" }))) $("msg-input").value = body;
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
function startLive() {
  stopLive();
  channel = sb.channel("live-" + me.id)
    .on("postgres_changes", { event: "INSERT", schema: "public", table: "messages" }, (p) => { if (p.new.conversation_id === current) fetchMsgs(); })
    .on("postgres_changes", { event: "*", schema: "public", table: "friendships" }, () => loadFriends())
    .on("postgres_changes", { event: "INSERT", schema: "public", table: "members" }, () => loadConvs())
    .subscribe();
  const beat = () => { if (document.visibilityState === "visible") sb.rpc("touch"); };
  beat();
  timers.push(setInterval(beat, 30000));
  timers.push(setInterval(fetchMsgs, 3000));
  timers.push(setInterval(() => { loadConvs(); loadFriends(); }, 15000));
  document.addEventListener("visibilitychange", beat);
}
function stopLive() {
  if (channel) { sb.removeChannel(channel); channel = null; }
  leaveTyping();
  timers.forEach(clearInterval); timers = [];
}

decorate();
setMode("login");
sb.auth.getSession().then(({ data }) => { if (!data.session) showAuth(); });
