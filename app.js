import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { SUPABASE_URL, SUPABASE_KEY } from "./config.js";

const sb = createClient(SUPABASE_URL, SUPABASE_KEY);
const $ = (id) => document.getElementById(id);
const DOMAIN = "@chatapp.example.com";
let me = null;          // profile
let mode = "login";
let convs = [];         // [{id, kind, name, title}]
let profiles = {};      // id -> profile
let current = null;     // conversation id
let lastId = 0;
let channel = null;
let pollTimer = null;

function el(tag, props = {}, ...kids) {
  const e = document.createElement(tag);
  Object.assign(e, props);
  kids.forEach((k) => e.append(k));
  return e;
}
const fmt = (d) => new Date(d).toLocaleTimeString("ar", { hour: "2-digit", minute: "2-digit" });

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
  // avoid awaiting supabase calls inside the callback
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
  $("app").classList.remove("hidden");
  $("app").classList.remove("in-chat");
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
let friends = [];  // accepted profiles
async function loadFriends() {
  const { data: rows } = await sb.from("friendships").select("*");
  rows ||= [];
  const ids = new Set();
  rows.forEach((r) => { ids.add(r.requester); ids.add(r.addressee); });
  ids.delete(me.id);
  if (ids.size) {
    const { data: ps } = await sb.from("profiles").select("*").in("id", [...ids]);
    (ps || []).forEach((p) => (profiles[p.id] = p));
  }
  const other = (r) => profiles[r.requester === me.id ? r.addressee : r.requester];
  friends = rows.filter((r) => r.status === "accepted").map(other).filter(Boolean);
  const incoming = rows.filter((r) => r.status === "pending" && r.addressee === me.id);
  const outgoing = rows.filter((r) => r.status === "pending" && r.requester === me.id);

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
  friends.forEach((p) => fl.append(el("li", {}, el("span", {}, p.display_name, el("small", { textContent: "@" + p.username })),
    el("button", { className: "primary", textContent: "راسل", onclick: () => openDirect(p.id) }))));
  $("friends-empty").classList.toggle("hidden", friends.length > 0);
}

$("add-form").onsubmit = async (e) => {
  e.preventDefault();
  const u = $("add-user").value.trim().toLowerCase().replace(/^@/, "");
  const msg = $("add-msg"); msg.textContent = "";
  if (!u) return;
  const { data: p } = await sb.from("profiles").select("*").eq("username", u).maybeSingle();
  if (!p) { msg.textContent = "ما لقيت مستخدم بهالاسم"; return; }
  if (p.id === me.id) { msg.textContent = "هذا انت"; return; }
  const { error } = await sb.from("friendships").insert({ requester: me.id, addressee: p.id });
  if (error) {
    // maybe they already sent us a request: accept it
    const { data: rev } = await sb.from("friendships").select("*").eq("requester", p.id).eq("addressee", me.id).maybeSingle();
    if (rev) { await sb.from("friendships").update({ status: "accepted" }).eq("id", rev.id); msg.textContent = "صرتوا أصحاب"; }
    else msg.textContent = "الطلب موجود من قبل";
  } else msg.textContent = "انرسل الطلب";
  $("add-user").value = "";
  loadFriends();
};

// ---------- conversations ----------
async function loadConvs() {
  const { data: cs } = await sb.from("conversations").select("*").order("created_at", { ascending: false });
  const { data: ms } = await sb.from("members").select("*");
  const byConv = {};
  (ms || []).forEach((m) => (byConv[m.conversation_id] ||= []).push(m.user_id));
  const need = new Set();
  Object.values(byConv).flat().forEach((id) => { if (!profiles[id]) need.add(id); });
  if (need.size) {
    const { data: ps } = await sb.from("profiles").select("*").in("id", [...need]);
    (ps || []).forEach((p) => (profiles[p.id] = p));
  }
  convs = (cs || []).map((c) => {
    const others = (byConv[c.id] || []).filter((id) => id !== me.id).map((id) => profiles[id]).filter(Boolean);
    return { ...c, members: byConv[c.id] || [], title: c.kind === "group" ? c.name : (others[0]?.display_name || "محادثة") };
  });
  renderConvs();
}
function renderConvs() {
  const ul = $("chat-list"); ul.replaceChildren();
  convs.forEach((c) => {
    const li = el("li", { className: "click" + (c.id === current ? " sel" : "") },
      el("span", {}, (c.kind === "group" ? "👥 " : "") + c.title));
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

async function openConv(id) {
  current = id;
  const c = convs.find((x) => x.id === id);
  $("chat-title").textContent = c ? c.title : "";
  $("placeholder").classList.add("hidden");
  $("chat").classList.remove("hidden");
  $("app").classList.add("in-chat");
  $("msgs").replaceChildren();
  lastId = 0;
  renderConvs();
  await fetchMsgs();
  $("msg-input").focus();
}
$("back").onclick = () => { $("app").classList.remove("in-chat"); current = null; renderConvs(); };

async function fetchMsgs() {
  if (!current) return;
  const cid = current;
  const { data } = await sb.from("messages").select("*").eq("conversation_id", cid).gt("id", lastId).order("id").limit(200);
  if (cid !== current || !data) return;
  for (const m of data) {
    if (!profiles[m.sender_id]) {
      const { data: p } = await sb.from("profiles").select("*").eq("id", m.sender_id).maybeSingle();
      if (p) profiles[p.id] = p;
    }
    addMsg(m);
  }
}
function addMsg(m) {
  if (m.id <= lastId) return;
  lastId = m.id;
  const box = $("msgs");
  const mine = m.sender_id === me.id;
  const c = convs.find((x) => x.id === current);
  const bubble = el("div", { className: "m" + (mine ? " mine" : "") });
  if (!mine && c && c.kind === "group") bubble.append(el("span", { className: "who", textContent: profiles[m.sender_id]?.display_name || "؟" }));
  bubble.append(document.createTextNode(m.body), el("span", { className: "t", textContent: fmt(m.created_at) }));
  const near = box.scrollHeight - box.scrollTop - box.clientHeight < 120;
  box.append(bubble);
  if (near || mine) box.scrollTop = box.scrollHeight;
}

$("send-form").onsubmit = async (e) => {
  e.preventDefault();
  const body = $("msg-input").value.trim();
  if (!body || !current) return;
  $("msg-input").value = "";
  const { error } = await sb.from("messages").insert({ conversation_id: current, sender_id: me.id, body });
  if (error) { $("msg-input").value = body; alert("ما انرسلت الرسالة"); return; }
  fetchMsgs();
};

// ---------- groups ----------
$("new-group").onclick = () => {
  $("g-name").value = ""; $("g-err").textContent = "";
  const ul = $("g-friends"); ul.replaceChildren();
  if (!friends.length) ul.append(el("li", { textContent: "ضيف أصحاب أول" }));
  friends.forEach((p) => {
    const cb = el("input", { type: "checkbox", value: p.id });
    cb.style.width = "auto"; cb.style.margin = "0";
    ul.append(el("li", {}, el("label", { className: "row" }, cb, p.display_name)));
  });
  $("modal").classList.remove("hidden");
};
$("g-cancel").onclick = () => $("modal").classList.add("hidden");
$("g-create").onclick = async () => {
  const name = $("g-name").value.trim();
  const ids = [...$("g-friends").querySelectorAll("input:checked")].map((i) => i.value);
  if (!name) { $("g-err").textContent = "اكتب اسم للمجموعة"; return; }
  if (!ids.length) { $("g-err").textContent = "اختار صاحب واحد على الأقل"; return; }
  const { data, error } = await sb.rpc("create_group", { gname: name, member_ids: ids });
  if (error) { $("g-err").textContent = "صار خطأ"; return; }
  $("modal").classList.add("hidden");
  await loadConvs();
  nav("chats");
  openConv(data);
};

// ---------- live updates ----------
function startLive() {
  stopLive();
  channel = sb.channel("live-" + me.id)
    .on("postgres_changes", { event: "INSERT", schema: "public", table: "messages" }, (p) => {
      if (p.new.conversation_id === current) fetchMsgs();
    })
    .on("postgres_changes", { event: "*", schema: "public", table: "friendships" }, () => loadFriends())
    .on("postgres_changes", { event: "INSERT", schema: "public", table: "members" }, () => loadConvs())
    .subscribe();
  // fallback polling in case realtime is blocked
  pollTimer = setInterval(() => { fetchMsgs(); }, 3000);
  window.__poll2 = setInterval(() => { loadConvs(); loadFriends(); }, 8000);
}
function stopLive() {
  if (channel) { sb.removeChannel(channel); channel = null; }
  clearInterval(pollTimer); clearInterval(window.__poll2);
}

setMode("login");
sb.auth.getSession().then(({ data }) => { if (!data.session) showAuth(); });
