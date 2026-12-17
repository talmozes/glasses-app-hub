// WhatsApp for the glasses: chats, messages with names, play media, reply.
// Data comes from our own /api/whatsapp proxy (behind Cloudflare Access), which talks to the
// WA Bridge. Every send goes through a confirm screen.
(function () {
  const $ = (id) => document.getElementById(id);
  const views = ["pair-view", "chats-view", "chat-view", "media-view", "reply-view", "confirm-view"];
  const QUICK = ["On my way", "Call you soon", "👍", "In a meeting"];
  const COLORS = [["#1f4d3a", "#7dffb8"], ["#2a3550", "#a9c2ff"], ["#4a2f1f", "#ffc59a"], ["#3a2050", "#e0b0ff"], ["#1d3d4a", "#8fe8ff"]];

  let current = "chats-view";
  let chat = null;          // { id, name, isGroup }
  let messages = [];
  let draft = { text: "", clientId: null };
  let chatsTimer = null;
  let chatTimer = null;
  let lastFocusId = null;

  // ---------- helpers ----------
  async function api(path, init) {
    let res;
    try {
      res = await fetch(`/api/whatsapp/${path}`, { credentials: "same-origin", redirect: "manual", ...init });
    } catch {
      throw Object.assign(new Error("offline"), { kind: "offline" });
    }
    // An expired Cloudflare Access session answers with a redirect to the sign-in page.
    if (res.type === "opaqueredirect") throw Object.assign(new Error("signin"), { kind: "signin" });
    const data = await res.json().catch(() => ({}));
    if (res.status === 401 && data.pair) { showPairing(); throw Object.assign(new Error("pair"), { kind: "pair" }); }
    if (!res.ok) throw Object.assign(new Error(data.error || `HTTP ${res.status}`), { kind: "http", status: res.status });
    return data;
  }

  function errorText(e) {
    if (e.kind === "signin") return "Signed out. Pinch to sign in again.";
    if (e.kind === "pair") return "";
    if (e.kind === "offline") return "No connection. Pinch to try again.";
    return `${e.message}. Pinch to try again.`;
  }

  function initials(name) {
    if (!name || name.startsWith("+")) return name ? "+" + name.replace(/\D/g, "").slice(0, 2) : "?";
    const words = name.replace(/[^\p{L}\p{N} ]/gu, "").trim().split(/\s+/);
    return ((words[0] || "?")[0] + (words[1] ? words[1][0] : "")).toUpperCase();
  }

  function avatar(el, name, id) {
    let h = 0;
    for (const ch of id || name || "") h = (h * 31 + ch.charCodeAt(0)) >>> 0;
    const [bg, fg] = COLORS[h % COLORS.length];
    el.style.background = bg;
    el.style.color = fg;
    el.textContent = initials(name);
  }

  function clock(iso) {
    if (!iso) return "";
    const d = new Date(iso);
    const now = new Date();
    if (d.toDateString() === now.toDateString()) return d.toTimeString().slice(0, 5);
    if (now - d < 6 * 86400_000) return d.toLocaleDateString(undefined, { weekday: "short" });
    return d.toLocaleDateString(undefined, { day: "numeric", month: "short" });
  }

  function duration(s) {
    s = Math.max(0, Math.round(s || 0));
    return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
  }

  const KIND = { photo: "Photo", video: "Video", voice: "Voice note", audio: "Audio", document: "Document", sticker: "Sticker" };
  function preview(m) {
    if (!m) return "";
    const label = KIND[m.type];
    const text = m.type === "voice" ? "" : m.text;
    const body = label ? (text ? `${label}: ${text}` : label) : (m.text || "");
    return body;
  }

  // ---------- views and Back ----------
  // The glasses' Back button is browser Back, so every nested view gets a history entry.
  function show(id) {
    current = id;
    for (const v of views) $(v).hidden = v !== id;
    clearInterval(chatsTimer);
    clearInterval(chatTimer);
    if (id === "chats-view") chatsTimer = setInterval(() => loadChats(true), 20_000);
    if (id === "chat-view") chatTimer = setInterval(() => loadMessages(true), 10_000);
    if (id !== "media-view") stopMedia();
  }

  function open(id) {
    history.pushState({ view: id }, "");
    show(id);
  }

  window.addEventListener("popstate", (e) => {
    const id = (e.state && e.state.view) || "chats-view";
    show(id);
    if (id === "chats-view") { loadChats(true); refocus("chat-list"); }
    if (id === "chat-view") { loadMessages(true); refocus("messages"); }
    if (id === "reply-view") Glasses.focus($("reply-text"));
  });

  Glasses.onBack(() => {
    if (current === "chats-view") return false; // let the glasses close the app
    history.back();
    return true;
  });

  function refocus(containerId) {
    const el = lastFocusId && document.querySelector(`#${containerId} [data-key="${CSS.escape(lastFocusId)}"]`);
    if (el) Glasses.focus(el); else Glasses.focusFirst();
  }


  // ---------- 0. pairing (once per device) ----------
  // The glasses can't open Cloudflare's sign-in page (another domain), so a code shown on the
  // laptop pairs them instead. The Worker then sets a device cookie for 180 days.
  function showPairing() {
    if (current === "pair-view") return;
    history.replaceState({ view: "chats-view" }, "");
    show("pair-view");
    $("pair-status").hidden = true;
    Glasses.focus($("pair-code"));
  }

  let pairing = false;
  async function tryPair() {
    const text = $("pair-code").value;
    if (!text.trim() || pairing) return;
    pairing = true;
    $("pair-status").hidden = false;
    $("pair-status").textContent = "Checking…";
    try {
      await api("pair", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ code: text }) });
      $("pair-code").value = "";
      show("chats-view");
      loadChats(false);
    } catch (e) {
      $("pair-status").textContent = e.kind === "http" ? e.message : errorText(e);
      Glasses.focus($("pair-code"));
    } finally {
      pairing = false;
    }
  }
  $("pair-code").addEventListener("change", tryPair);
  $("pair-code").addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); tryPair(); } });
  $("pair-btn").addEventListener("click", tryPair);

  // ---------- 1. chats ----------
  function statusLine(id, text, onClick) {
    const p = $(id);
    p.hidden = !text;
    p.textContent = text || "";
    p.onclick = onClick || null;
    p.className = onClick ? "message focusable" : "message";
  }

  async function loadChats(quiet) {
    if (!quiet) statusLine("chats-status", "Loading…");
    try {
      const data = await api("chats");
      renderChats(data.chats || [], data.connected);
    } catch (e) {
      if (e.kind === "pair") return;
      if (quiet && $("chat-list").children.length) return;
      $("chat-list").innerHTML = "";
      statusLine("chats-status", errorText(e), () => (e.kind === "signin" ? location.reload() : loadChats()));
      Glasses.focus($("chats-status"));
    }
  }

  function renderChats(chats, connected) {
    const focusedKey = document.activeElement && document.activeElement.dataset.key;
    const box = $("chat-list");
    box.innerHTML = "";
    const unread = chats.filter((c) => c.unread > 0).length;
    $("unread-label").textContent = connected === false ? "Bridge offline" : (unread ? `${unread} unread` : "");
    if (!chats.length) { statusLine("chats-status", "No chats yet."); return; }
    statusLine("chats-status", "");
    for (const c of chats) {
      const b = document.createElement("button");
      b.className = "focusable chat-item";
      b.dataset.key = c.id;
      b.innerHTML = `<span class="avatar"></span>
        <span class="chat-main"><span class="chat-name" dir="auto"></span><span class="chat-last" dir="auto"></span></span>
        <span class="chat-meta"><span class="time"></span><span class="badge" hidden></span></span>`;
      avatar(b.querySelector(".avatar"), c.name, c.id);
      b.querySelector(".chat-name").textContent = c.name;
      const last = c.last ? (c.isGroup && c.last.sender && c.last.type !== "reaction" ? `${c.last.sender}: ${preview(c.last)}` : (c.last.type === "reaction" ? `${c.last.sender} ${c.last.text}` : preview(c.last))) : "";
      b.querySelector(".chat-last").textContent = last;
      b.querySelector(".time").textContent = clock(c.time);
      if (c.unread > 0) { const badge = b.querySelector(".badge"); badge.textContent = c.unread; badge.hidden = false; }
      b.addEventListener("click", () => openChat(c, b));
      box.appendChild(b);
    }
    const again = focusedKey && box.querySelector(`[data-key="${CSS.escape(focusedKey)}"]`);
    if (again) Glasses.focus(again);
    else if (current === "chats-view" && !box.contains(document.activeElement)) Glasses.focusFirst();
  }

  if (Glasses.cameFromThisSite()) $("to-hub").hidden = false;
  $("to-hub").addEventListener("click", () => history.back());

  // ---------- 2. one chat ----------
  function openChat(c, fromEl) {
    lastFocusId = c.id;
    chat = { id: c.id, name: c.name, isGroup: c.isGroup };
    messages = [];
    $("chat-name").textContent = c.name;
    $("chat-sub").textContent = c.isGroup ? "Group" : "";
    avatar($("chat-avatar"), c.name, c.id);
    $("messages").innerHTML = `<p class="message">Loading…</p>`;
    open("chat-view");
    loadMessages(false);
  }

  async function loadMessages(quiet, before) {
    if (!chat) return;
    try {
      const q = before ? `?before=${before}` : "";
      const data = await api(`chats/${encodeURIComponent(chat.id)}/messages${q}`);
      const got = data.messages || [];
      if (before) messages = got.concat(messages.filter((m) => !got.find((g) => g.id === m.id)));
      else {
        // Keep older pages already loaded; replace the newest part.
        const ids = new Set(got.map((m) => m.id));
        const older = messages.filter((m) => !ids.has(m.id) && (!got[0] || m.time < got[0].time));
        messages = older.concat(got);
      }
      renderMessages({ keepFocus: quiet || before, scrollToEnd: !quiet && !before });
      if (before && !got.length) $("older-btn").textContent = "No older";
    } catch (e) {
      if (quiet || e.kind === "pair") return;
      $("messages").innerHTML = "";
      const p = document.createElement("p");
      p.className = "message focusable";
      p.textContent = errorText(e);
      p.addEventListener("click", () => (e.kind === "signin" ? location.reload() : loadMessages(false)));
      $("messages").appendChild(p);
      Glasses.focus(p);
    }
  }

  function renderMessages({ keepFocus, scrollToEnd }) {
    const box = $("messages");
    const focusedKey = keepFocus && document.activeElement && document.activeElement.dataset.key;
    box.innerHTML = "";
    if (!messages.length) { box.innerHTML = `<p class="message">No messages saved for this chat.</p>`; Glasses.focus($("reply-btn")); return; }
    let lastEl = null;
    for (const m of messages) {
      const el = document.createElement("div");
      el.className = "bubble focusable" + (m.fromMe ? " mine" : "") + (m.type === "reaction" || m.type === "other" ? " note" : "");
      el.tabIndex = 0;
      el.dataset.key = m.id;
      el.dir = "auto";
      if (m.type === "reaction" || m.type === "other") {
        const who = document.createElement("b");
        who.textContent = m.sender + " ";
        el.append(who, document.createTextNode(m.text));
      } else {
        if (chat.isGroup && !m.fromMe) {
          const who = document.createElement("div");
          who.className = "who";
          who.textContent = m.sender;
          el.appendChild(who);
        }
        if (m.media || KIND[m.type]) {
          const chip = document.createElement("div");
          chip.className = "media-chip";
          const icon = document.createElement("span");
          const playable = m.media && m.media.available;
          icon.className = "chip-icon" + (playable ? "" : " off");
          icon.textContent = { photo: "▣", video: "▶", voice: "▶", audio: "▶", document: "▤", sticker: "☺" }[m.type] || "•";
          const t = document.createElement("span");
          t.className = "chip-text";
          const main = document.createElement("span");
          main.textContent = KIND[m.type] + (m.media && m.media.seconds ? ` · ${duration(m.media.seconds)}` : "") + (m.media && m.media.fileName ? ` · ${m.media.fileName}` : "");
          const sub = document.createElement("span");
          sub.className = "chip-sub";
          sub.dir = "auto";
          sub.textContent = m.text ? (m.type === "voice" ? `“${m.text}”` : m.text) : (m.type === "sticker" ? "" : (playable ? "Pinch to open" : "Not saved by the bridge"));
          t.append(main, sub);
          chip.append(icon, t);
          el.appendChild(chip);
          if (m.type !== "sticker") el.addEventListener("click", () => openMedia(m));
        } else {
          const text = document.createElement("div");
          text.textContent = m.text;
          el.appendChild(text);
        }
        const when = document.createElement("div");
        when.className = "when";
        when.textContent = clock(m.time);
        el.appendChild(when);
      }
      box.appendChild(el);
      lastEl = el;
    }
    const again = focusedKey && box.querySelector(`[data-key="${CSS.escape(focusedKey)}"]`);
    if (again) { Glasses.focus(again); return; }
    if (scrollToEnd && current === "chat-view" && lastEl) Glasses.focus(lastEl);
  }

  $("reply-btn").addEventListener("click", () => openReply());
  $("older-btn").addEventListener("click", () => {
    if (!messages.length) return;
    loadMessages(false, Math.floor(new Date(messages[0].time).getTime() / 1000));
  });

  // ---------- 3. media ----------
  let mediaEl = null;
  let ticker = null;

  function stopMedia() {
    clearInterval(ticker);
    if (mediaEl && mediaEl.pause) mediaEl.pause();
    mediaEl = null;
    $("media-stage").innerHTML = "";
    $("media-view").classList.remove("photo");
  }

  function openMedia(m) {
    lastFocusId = m.id;
    open("media-view");
    const view = $("media-view");
    const stage = $("media-stage");
    $("media-title").textContent = `${m.fromMe ? "You" : m.sender} · ${(KIND[m.type] || "").toLowerCase()}`;
    $("media-time").textContent = clock(m.time);
    $("player-row").hidden = true;
    $("transcript").hidden = true;
    stage.className = "media-stage";
    $("media-hint").textContent = "";
    const src = `/api/whatsapp/media/${encodeURIComponent(m.id)}`;

    if (!m.media || !m.media.available) {
      stage.className = "media-stage fill";
      stage.innerHTML = `<p class="message">The bridge didn't save this file. It saves media that arrives while it runs, up to 25 MB.</p>`;
      if (m.text) { $("transcript").hidden = false; $("transcript-text").textContent = m.text; }
      $("media-hint").innerHTML = "<span>Back: chat</span>";
      return;
    }
    if (m.type === "photo") {
      view.classList.add("photo");
      stage.className = "media-stage fill";
      const img = new Image();
      img.alt = m.text || "Photo";
      img.src = src;
      img.className = "focusable";
      img.tabIndex = 0;
      stage.appendChild(img);
      Glasses.focus(img);
      return;
    }
    if (m.type === "document") {
      stage.className = "media-stage fill";
      const d = document.createElement("div");
      d.className = "doc";
      const size = m.media.size ? `${Math.max(1, Math.round(m.media.size / 1024))} KB` : "";
      d.textContent = `${m.media.fileName || "Document"}\n${[m.media.mimetype, size].filter(Boolean).join(" · ")}\nOpen it on your phone to read it.`;
      d.style.whiteSpace = "pre-line";
      stage.appendChild(d);
      $("media-hint").innerHTML = "<span>Back: chat</span>";
      return;
    }
    // Voice notes, audio and video share one player.
    const isVideo = m.type === "video";
    mediaEl = document.createElement(isVideo ? "video" : "audio");
    mediaEl.src = src;
    mediaEl.preload = "auto";
    mediaEl.playsInline = true;
    mediaEl.tabIndex = -1;
    if (isVideo) { stage.className = "media-stage fill"; stage.appendChild(mediaEl); }
    $("player-row").hidden = false;
    $("t-total").textContent = duration(m.media.seconds);
    $("t-now").textContent = "0:00";
    $("bar").style.width = "0";
    if (!isVideo && m.text) { $("transcript").hidden = false; $("transcript-text").textContent = m.text; }
    $("media-hint").innerHTML = "<span>Pinch: play/pause</span><span>◀ ▶ 10 s</span><span>Back: chat</span>";
    mediaEl.addEventListener("ended", () => { $("play-btn").textContent = "▶"; });
    mediaEl.addEventListener("loadedmetadata", () => { if (isFinite(mediaEl.duration)) $("t-total").textContent = duration(mediaEl.duration); });
    ticker = setInterval(() => {
      if (!mediaEl) return;
      const total = isFinite(mediaEl.duration) ? mediaEl.duration : (m.media.seconds || 0);
      $("t-now").textContent = duration(mediaEl.currentTime);
      $("bar").style.width = total ? `${Math.min(100, (mediaEl.currentTime / total) * 100)}%` : "0";
    }, 250);
    Glasses.focus($("play-btn"));
    togglePlay();
  }

  function togglePlay() {
    if (!mediaEl) return;
    if (mediaEl.paused) {
      mediaEl.play().then(() => { $("play-btn").textContent = "❚❚"; }).catch(() => { $("play-btn").textContent = "▶"; });
    } else {
      mediaEl.pause();
      $("play-btn").textContent = "▶";
    }
  }
  $("play-btn").addEventListener("click", togglePlay);
  // Left/right on the play button seek 10 seconds (there is nothing else in that direction).
  Glasses.onEdge((dir) => {
    if (current !== "media-view" || !mediaEl) return;
    if (dir === "left") mediaEl.currentTime = Math.max(0, mediaEl.currentTime - 10);
    if (dir === "right") mediaEl.currentTime = Math.min(mediaEl.duration || Infinity, mediaEl.currentTime + 10);
  });

  // ---------- 4. reply ----------
  function newDraft(text) {
    draft = { text: text || "", clientId: (crypto.randomUUID ? crypto.randomUUID() : String(Date.now()) + Math.random()) };
  }

  function openReply() {
    newDraft("");
    $("reply-to").textContent = chat.name;
    $("reply-text").value = "";
    open("reply-view");
    Glasses.focus($("reply-text"));
  }

  const quick = $("quick");
  for (const q of QUICK) {
    const b = document.createElement("button");
    b.className = "focusable pill";
    b.textContent = q;
    b.addEventListener("click", () => { draft.text = q; openConfirm(); });
    quick.appendChild(b);
  }

  // The glasses composer commits text with input/change events, not Enter.
  const replyText = $("reply-text");
  replyText.addEventListener("input", () => { draft.text = replyText.value; });
  replyText.addEventListener("change", () => {
    draft.text = replyText.value;
    if (draft.text.trim()) Glasses.focus($("review-btn"));
  });
  replyText.addEventListener("keydown", (e) => {
    if (e.key === "Enter") { e.preventDefault(); draft.text = replyText.value; if (draft.text.trim()) openConfirm(); }
  });
  $("review-btn").addEventListener("click", () => {
    draft.text = replyText.value;
    if (!draft.text.trim()) { Glasses.focus(replyText); return; }
    openConfirm();
  });

  // ---------- 5. confirm and send ----------
  function openConfirm() {
    $("confirm-to").textContent = chat.name;
    $("confirm-text").textContent = draft.text.trim();
    $("confirm-status").hidden = true;
    $("send-btn").disabled = false;
    $("send-btn").textContent = "Send";
    open("confirm-view");
    Glasses.focus($("send-btn"));
  }

  let sending = false;
  $("send-btn").addEventListener("click", async () => {
    if (sending) return;
    sending = true;
    $("send-btn").textContent = "Sending…";
    try {
      await api("send", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ chatId: chat.id, text: draft.text.trim(), clientId: draft.clientId }),
      });
      newDraft("");
      // Back to the chat (confirm and reply both close).
      history.go(-2);
    } catch (e) {
      $("send-btn").textContent = "Try again";
      $("confirm-status").hidden = false;
      $("confirm-status").textContent = e.kind === "signin" ? "Signed out: not sent. Reopen the app to sign in." : `Not sent: ${e.message}`;
    } finally {
      sending = false;
    }
  });
  $("edit-btn").addEventListener("click", () => history.back());
  $("cancel-btn").addEventListener("click", () => { newDraft(""); history.go(-2); });

  // ---------- start ----------
  history.replaceState({ view: "chats-view" }, "");
  show("chats-view");
  loadChats(false);
})();
