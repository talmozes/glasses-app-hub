// Mail for the glasses: every Google account in one inbox, a reader that pages, quick actions.
// Data comes from our own /api/mail (src/mail.js), which talks to the Gmail API. Nothing sends mail.
(function () {
  const $ = (id) => document.getElementById(id);
  const views = ["pair-view", "inbox-view", "read-view", "actions-view", "reply-view", "confirm-view"];
  const QUICK = ["Thanks!", "Got it, will reply later", "Sounds good", "Can we talk tomorrow?"];
  const BOXES = [["inbox", "Inbox"], ["unread", "Unread"], ["starred", "Starred"]];

  let current = "inbox-view";
  let accounts = [];            // [{id, label, color, error}]
  let messages = [];            // summaries shown in the list
  let more = false;
  let open = null;              // the message being read (full)
  let lastFocusId = null;
  let inboxTimer = null;
  let loadSeq = 0;

  const saved = (() => { try { return JSON.parse(localStorage.getItem("mail-view") || "{}"); } catch { return {}; } })();
  let account = saved.account || "all";
  let box = BOXES.some((b) => b[0] === saved.box) ? saved.box : "inbox";
  function remember() { try { localStorage.setItem("mail-view", JSON.stringify({ account, box })); } catch { /* fine */ } }

  // ---------- helpers ----------
  async function api(path, init) {
    let res;
    try {
      res = await fetch(`/api/mail/${path}`, { credentials: "same-origin", redirect: "manual", ...init });
    } catch {
      throw Object.assign(new Error("offline"), { kind: "offline" });
    }
    if (res.type === "opaqueredirect") throw Object.assign(new Error("signin"), { kind: "signin" });
    const data = await res.json().catch(() => ({}));
    if (res.status === 401 && data.pair) { showPairing(); throw Object.assign(new Error("pair"), { kind: "pair" }); }
    if (!res.ok) throw Object.assign(new Error(data.error || `HTTP ${res.status}`), { kind: "http", status: res.status, data });
    return data;
  }
  const post = (path, body) => api(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

  function errorText(e) {
    if (e.kind === "signin") return "Signed out. Pinch to reload.";
    if (e.kind === "offline") return "No connection. Pinch to try again.";
    return `${e.message}. Pinch to try again.`;
  }

  function clock(ms) {
    if (!ms) return "";
    const d = new Date(ms);
    const now = new Date();
    if (d.toDateString() === now.toDateString()) return d.toTimeString().slice(0, 5);
    if (now - d < 6 * 86400_000) return d.toLocaleDateString(undefined, { weekday: "short" });
    return d.toLocaleDateString(undefined, { day: "numeric", month: "short" });
  }

  const accountOf = (id) => accounts.find((a) => a.id === id) || { label: "?", color: "#b8c4cc" };
  function tag(el, id) {
    const a = accountOf(id);
    el.textContent = a.label;
    el.style.color = a.color;
  }

  let toastTimer = null;
  function toast(text) {
    let t = document.querySelector(".toast");
    if (!t) { t = document.createElement("div"); t.className = "toast"; document.body.appendChild(t); }
    t.textContent = text;
    t.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { t.hidden = true; }, 2500);
  }

  // ---------- views and Back ----------
  // The glasses' Back button is browser Back, so every nested view gets a history entry.
  function show(id) {
    current = id;
    for (const v of views) $(v).hidden = v !== id;
    clearInterval(inboxTimer);
    if (id === "inbox-view") inboxTimer = setInterval(() => loadInbox(true), 60_000);
  }
  function go(id) {
    history.pushState({ view: id }, "");
    show(id);
  }
  window.addEventListener("popstate", (e) => {
    const id = (e.state && e.state.view) || "inbox-view";
    show(id);
    if (id === "inbox-view") { renderList(); refocusList(); }
    if (id === "read-view") Glasses.focus($("r-body"));
    if (id === "actions-view") Glasses.focus($("act-reply"));
    if (id === "reply-view") Glasses.focus($("reply-text"));
  });
  Glasses.onBack(() => {
    if (current === "inbox-view" || current === "pair-view") return false; // the glasses close the app
    history.back();
    return true;
  });

  function refocusList() {
    const el = lastFocusId && document.querySelector(`#mail-list [data-key="${CSS.escape(lastFocusId)}"]`);
    if (el) Glasses.focus(el); else Glasses.focusFirst();
  }

  // ---------- 0. pairing ----------
  function showPairing() {
    if (current === "pair-view") return;
    history.replaceState({ view: "inbox-view" }, "");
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
      await post("pair", { code: text });
      $("pair-code").value = "";
      show("inbox-view");
      loadInbox(false);
    } catch (e) {
      $("pair-status").textContent = e.kind === "http" ? e.message : errorText(e);
      Glasses.focus($("pair-code"));
    } finally {
      pairing = false;
    }
  }
  $("pair-code").addEventListener("change", tryPair); // the glasses composer commits with change, not Enter
  $("pair-code").addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); tryPair(); } });
  $("pair-btn").addEventListener("click", tryPair);

  // ---------- 1. inbox ----------
  function status(text, onClick) {
    const p = $("inbox-status");
    p.hidden = !text;
    p.textContent = text || "";
    p.onclick = onClick || null;
    p.className = onClick ? "message focusable" : "message";
  }

  function labels() {
    const a = account === "all" ? null : accounts.find((x) => x.id === account);
    $("account-btn").textContent = a ? a.label : "All accounts";
    $("account-btn").style.color = a ? a.color : "";
    $("box-btn").textContent = BOXES.find((b) => b[0] === box)[1];
  }

  async function loadInbox(quiet, older) {
    const seq = ++loadSeq;
    if (!quiet && !older) { status("Loading…"); if (!messages.length) $("mail-list").innerHTML = ""; }
    const q = new URLSearchParams({ account, box });
    if (older && messages.length) q.set("before", String(Math.floor(messages[messages.length - 1].time / 1000)));
    try {
      const data = await api(`inbox?${q}`);
      if (seq !== loadSeq) return;
      accounts = data.accounts || [];
      if (account !== "all" && !accounts.some((a) => a.id === account)) { account = "all"; remember(); }
      labels();
      if (data.setup || !accounts.length) {
        messages = [];
        $("mail-list").innerHTML = "";
        status("No accounts yet. Connect them on your laptop at metappss.com/mail-setup.");
        return;
      }
      const got = data.messages || [];
      if (older) {
        const ids = new Set(messages.map((m) => m.id));
        messages = messages.concat(got.filter((m) => !ids.has(m.id)));
      } else {
        messages = got;
      }
      more = !!data.more;
      renderList();
      const broken = accounts.filter((a) => a.error);
      if (broken.length && !quiet) toast(`${broken.map((a) => a.label).join(", ")}: ${broken[0].error}`);
    } catch (e) {
      if (seq !== loadSeq || e.kind === "pair") return;
      if (quiet && messages.length) return;
      $("mail-list").innerHTML = "";
      status(e.data && e.data.setup ? "Mail isn't set up yet. Finish setup on your laptop." : errorText(e),
        () => (e.kind === "signin" ? location.reload() : loadInbox(false)));
      Glasses.focus($("inbox-status"));
    }
  }

  function renderList() {
    const focusedKey = document.activeElement && document.activeElement.dataset.key;
    const list = $("mail-list");
    list.innerHTML = "";
    const unread = messages.filter((m) => m.unread).length;
    $("unread-label").textContent = unread ? `${unread}${more ? "+" : ""} unread` : "";
    if (!messages.length) {
      status(box === "unread" ? "No unread mail." : box === "starred" ? "Nothing starred." : "Inbox is empty.");
      if (current === "inbox-view") Glasses.focus($("account-btn"));
      return;
    }
    status("");
    for (const m of messages) {
      const b = document.createElement("button");
      b.className = "focusable mail" + (m.unread ? "" : " read");
      b.dataset.key = m.id;
      b.innerHTML = `<span class="dot"></span><span class="who" dir="auto"></span><span class="when"></span><span class="sub" dir="auto"></span>`;
      b.querySelector(".dot").classList.toggle("read", !m.unread);
      const who = b.querySelector(".who");
      if (account === "all" && accounts.length > 1) {
        const t = document.createElement("span");
        t.className = "tag";
        tag(t, m.account);
        who.appendChild(t);
      }
      who.appendChild(document.createTextNode(m.from));
      b.querySelector(".when").textContent = clock(m.time);
      const sub = b.querySelector(".sub");
      sub.textContent = m.subject;
      if (m.starred) { const s = document.createElement("span"); s.className = "star"; s.textContent = "★"; sub.prepend(s, " "); }
      b.addEventListener("click", () => openMessage(m));
      list.appendChild(b);
    }
    if (more) {
      const b = document.createElement("button");
      b.className = "focusable more";
      b.dataset.key = "__more";
      b.textContent = "Older mail";
      b.addEventListener("click", () => { b.textContent = "Loading…"; loadInbox(true, true); });
      list.appendChild(b);
    }
    const again = focusedKey && list.querySelector(`[data-key="${CSS.escape(focusedKey)}"]`);
    if (again) Glasses.focus(again);
    else if (current === "inbox-view" && !list.contains(document.activeElement)) Glasses.focus(list.firstElementChild);
  }

  function cycleAccount(step) {
    const ids = ["all", ...accounts.map((a) => a.id)];
    if (ids.length < 2) return;
    account = ids[(ids.indexOf(account) + step + ids.length) % ids.length];
    remember();
    labels();
    messages = [];
    loadInbox(false);
  }
  function cycleBox() {
    box = BOXES[(BOXES.findIndex((b) => b[0] === box) + 1) % BOXES.length][0];
    remember();
    labels();
    messages = [];
    loadInbox(false);
  }
  $("account-btn").addEventListener("click", () => cycleAccount(1));
  $("box-btn").addEventListener("click", cycleBox);
  // Swiping left or right in the list (nothing there to move to) switches account.
  Glasses.onEdge((dir) => {
    if (current !== "inbox-view") return;
    if (dir === "right") cycleAccount(1);
    if (dir === "left") cycleAccount(-1);
  });
  if (Glasses.cameFromThisSite()) $("to-hub").hidden = false;
  $("to-hub").addEventListener("click", () => history.back());

  // ---------- 2. reader ----------
  function header(m) {
    $("r-from").textContent = m.from;
    tag($("r-tag"), m.account);
    $("r-tag").hidden = accounts.length < 2;
    $("r-subject").textContent = m.subject;
  }

  async function openMessage(m) {
    lastFocusId = m.id;
    open = { ...m, body: "", quoted: "", loading: true };
    header(m);
    $("r-meta").textContent = clock(m.time);
    $("r-body").textContent = "Loading…";
    $("r-page").textContent = "";
    $("actions-btn").hidden = true;
    go("read-view");
    Glasses.focus($("r-body"));
    try {
      const { message } = await api(`message?${new URLSearchParams({ account: m.account, id: m.id })}`);
      if (!open || open.id !== m.id) return;
      open = { ...message, showQuoted: false };
      header(message);
      const to = [message.to, message.cc && `cc ${message.cc}`].filter(Boolean).join(" · ");
      const files = message.attachments.length ? ` · ${message.attachments.length} attachment${message.attachments.length > 1 ? "s" : ""}` : "";
      $("r-meta").textContent = `${clock(message.time)} · to ${to}${files}`;
      $("actions-btn").hidden = false;
      renderBody();
      if (m.unread) {
        m.unread = false;
        post("modify", { account: m.account, id: m.id, action: "read" }).catch(() => { m.unread = true; });
      }
    } catch (e) {
      if (e.kind === "pair") return;
      $("r-body").textContent = errorText(e);
      $("r-body").onclick = () => openMessage(m);
    }
  }

  function renderBody() {
    const el = $("r-body");
    el.onclick = null;
    el.textContent = open.body || (open.attachments && open.attachments.length ? "" : "(no text)");
    if (open.attachments && open.attachments.length) {
      const a = document.createElement("span");
      a.className = "quoted";
      a.textContent = "Attachments: " + open.attachments.map((x) => x.name).join(", ");
      el.appendChild(a);
    }
    if (open.showQuoted && open.quoted) {
      const q = document.createElement("span");
      q.className = "quoted";
      q.textContent = open.quoted;
      el.appendChild(q);
    }
    el.scrollTop = 0;
    pageLabel();
  }

  const pageStep = (el) => Math.max(1, Math.round(el.clientHeight * 0.88));
  function pageLabel() {
    const el = $("r-body");
    const step = pageStep(el);
    const pages = 1 + Math.max(0, Math.ceil((el.scrollHeight - el.clientHeight - 4) / step));
    const atEnd = el.scrollTop + el.clientHeight >= el.scrollHeight - 4;
    const page = atEnd ? pages : Math.min(pages, Math.round(el.scrollTop / step) + 1);
    $("r-page").textContent = pages > 1 ? `Page ${page} of ${pages}${page < pages ? " · ▼ next" : ""}` : "";
  }

  // Up and down page through the text before focus moves on; a pinch opens the actions.
  $("r-body").addEventListener("keydown", (e) => {
    const el = e.currentTarget;
    const step = pageStep(el);
    if (e.key === "ArrowDown" && el.scrollTop + el.clientHeight < el.scrollHeight - 4) {
      e.preventDefault(); e.stopPropagation();
      el.scrollTop += step;
    } else if (e.key === "ArrowUp" && el.scrollTop > 0) {
      e.preventDefault(); e.stopPropagation();
      el.scrollTop -= step;
    } else if (e.key === "Enter" && open && !open.loading && !el.onclick) {
      e.preventDefault(); e.stopPropagation();
      openActions();
    }
  });
  $("r-body").addEventListener("scroll", pageLabel);
  $("actions-btn").addEventListener("click", openActions);

  // ---------- 3. actions ----------
  function openActions() {
    if (!open || open.loading) return;
    $("a-from").textContent = open.from;
    $("a-subject").textContent = open.subject;
    $("act-star").textContent = open.starred ? "Unstar" : "Star";
    $("act-quoted").hidden = !open.quoted;
    $("act-quoted").textContent = open.showQuoted ? "Hide earlier messages" : "Show earlier messages";
    $("a-status").hidden = true;
    go("actions-view");
    Glasses.focus($("act-reply"));
  }

  let busy = false;
  async function act(action, after) {
    if (busy || !open) return;
    busy = true;
    $("a-status").hidden = false;
    $("a-status").textContent = "Working…";
    try {
      await post("modify", { account: open.account, id: open.id, action });
      $("a-status").hidden = true;
      after();
    } catch (e) {
      $("a-status").textContent = e.kind === "signin" ? "Signed out: nothing changed." : `Didn't work: ${e.message}`;
    } finally {
      busy = false;
    }
  }
  const inList = () => messages.find((m) => m.id === (open && open.id));
  function dropFromList(text) {
    const i = messages.findIndex((m) => m.id === open.id);
    if (i >= 0) {
      const next = messages[i + 1] || messages[i - 1];
      lastFocusId = next ? next.id : null;
      messages.splice(i, 1);
    }
    history.go(-2);
    toast(text);
  }

  $("act-unread").addEventListener("click", () => act("unread", () => {
    const m = inList();
    if (m) m.unread = true;
    history.go(-2);
    toast("Marked unread");
  }));
  $("act-star").addEventListener("click", () => {
    const to = open.starred ? "unstar" : "star";
    act(to, () => {
      open.starred = to === "star";
      const m = inList();
      if (m) m.starred = open.starred;
      $("act-star").textContent = open.starred ? "Unstar" : "Star";
      toast(open.starred ? "Starred" : "Star removed");
    });
  });
  $("act-archive").addEventListener("click", () => act("archive", () => dropFromList("Archived")));
  $("act-trash").addEventListener("click", () => act("trash", () => dropFromList("Moved to Trash")));
  $("act-quoted").addEventListener("click", () => {
    open.showQuoted = !open.showQuoted;
    renderBody();
    history.back();
  });

  // ---------- 4. reply ----------
  // Replies go to the sender only (their Reply-To if set), from the account the mail came to,
  // and only after the confirm screen.
  let draft = { text: "", clientId: "" };
  const newDraft = (text) => { draft = { text: text || "", clientId: crypto.randomUUID ? crypto.randomUUID() : `${Date.now()}${Math.random()}` }; };
  const recipient = () => (open && open.replyTo) || { name: open.from, email: open.fromEmail };

  $("act-reply").addEventListener("click", () => {
    if (!open) return;
    newDraft("");
    $("reply-to").textContent = recipient().name || recipient().email;
    $("reply-text").value = "";
    go("reply-view");
    Glasses.focus($("reply-text"));
  });
  for (const q of QUICK) {
    const b = document.createElement("button");
    b.className = "focusable pill";
    b.textContent = q;
    b.addEventListener("click", () => { draft.text = q; openConfirm(); });
    $("quick").appendChild(b);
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
    const to = recipient();
    $("confirm-to").textContent = to.name && to.name !== to.email ? `${to.name} <${to.email}>` : to.email;
    $("confirm-from").textContent = `From ${accountOf(open.account).label} · ${accountOf(open.account).email || ""}`.replace(/ · $/, "");
    $("confirm-text").textContent = draft.text.trim();
    $("confirm-status").hidden = true;
    $("send-btn").textContent = "Send";
    go("confirm-view");
    Glasses.focus($("send-btn"));
  }

  let sending = false;
  $("send-btn").addEventListener("click", async () => {
    if (sending || !open) return;
    sending = true;
    $("send-btn").textContent = "Sending…";
    try {
      await post("reply", { account: open.account, id: open.id, text: draft.text.trim(), clientId: draft.clientId });
      newDraft("");
      history.go(-3); // confirm, reply and actions close; back to the mail
      toast("Reply sent");
    } catch (e) {
      $("send-btn").textContent = "Try again";
      $("confirm-status").hidden = false;
      $("confirm-status").textContent = e.kind === "signin" ? "Signed out: not sent." : `Not sent: ${e.message}`;
    } finally {
      sending = false;
    }
  });
  $("edit-btn").addEventListener("click", () => history.back());
  $("cancel-btn").addEventListener("click", () => { newDraft(""); history.go(-2); });

  // ---------- start ----------
  history.replaceState({ view: "inbox-view" }, "");
  labels();
  show("inbox-view");
  loadInbox(false);
})();
