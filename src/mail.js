// /api/mail/*: Tal's Google mail accounts (Workspace and Gmail) for the glasses Mail app.
//
// Outlook is only the app Tal reads these in; the mail lives at Google, so this talks to the
// Gmail API directly, one OAuth sign-in per account.
//
// Laptop, behind Cloudflare Access (paths mail-setup and api/mail-setup):
//   GET  /api/mail-setup/accounts         connected accounts
//   GET  /api/mail-setup/connect          starts Google sign-in for one more account
//   GET  /api/mail-setup/callback         Google sends the browser back here
//   POST /api/mail-setup/rename           {id, label}
//   POST /api/mail-setup/remove           {id}   (also revokes the token at Google)
//   GET  /api/mail-setup/code             pairing code for the glasses (same as WhatsApp's)
// Glasses, after pairing once (cookie mail_device, 180 days):
//   POST /api/mail/pair                   {code}
//   GET  /api/mail/inbox?account=all|<id>&box=inbox|unread|starred&before=<unix s>
//   GET  /api/mail/message?account=<id>&id=<gmail id>
//   POST /api/mail/modify                 {account, id, action: read|unread|star|unstar|archive|trash}
//   POST /api/mail/reply                  {account, id, text, clientId}: reply to the sender only,
//                                         in the same thread, from the account the mail came to
//
// Settings: GOOGLE_CLIENT_ID (variable), GOOGLE_CLIENT_SECRET (secret), WA_BRIDGE_TOKEN (pairing,
// and the key that encrypts stored tokens), KV binding PLACES (key "mail:accounts").
// Refresh tokens are kept AES-GCM encrypted; access tokens only in memory. Trash is Gmail's
// Trash (kept 30 days), never a permanent delete. The only send is /reply, which the glasses call
// from their confirm screen (gmail.modify covers sending, so no new permission is needed).

import { verifyAccess, codeIsValid, pairingCode, signedDeviceCookie, deviceIsPaired } from "./whatsapp.js";

const COOKIE = "mail_device";
const KV_KEY = "mail:accounts";
const AUTH_URL = "https://accounts.google.com/o/oauth2/v2/auth";
const TOKEN_URL = "https://oauth2.googleapis.com/token";
const REVOKE_URL = "https://oauth2.googleapis.com/revoke";
const GMAIL = "https://gmail.googleapis.com/gmail/v1/users/me";
const BATCH = "https://gmail.googleapis.com/batch/gmail/v1";
const SCOPES = "openid email https://www.googleapis.com/auth/gmail.modify";
const COLORS = ["#38d6ff", "#ffb547", "#8ef08a", "#ff7ac1", "#c9a8ff", "#ffe066"];
const MAX_ACCOUNTS = 8;
const PAGE = 25;
const enc = new TextEncoder();

function json(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });
}

function redirect(to, extraHeaders = {}) {
  return new Response(null, { status: 302, headers: { location: to, "cache-control": "no-store", ...extraHeaders } });
}

// ---------- small crypto helpers ----------
const b64 = (bytes) => btoa(String.fromCharCode(...bytes));
const unb64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

function b64urlDecode(s) {
  const t = String(s || "").replace(/-/g, "+").replace(/_/g, "/");
  return unb64(t + "===".slice((t.length + 3) % 4));
}

async function hmacHex(secret, message) {
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", key, enc.encode(message)));
  return Array.from(sig, (b) => b.toString(16).padStart(2, "0")).join("");
}

async function aesKey(env) {
  const raw = await crypto.subtle.digest("SHA-256", enc.encode(`mail-token-key:${env.WA_BRIDGE_TOKEN}`));
  return crypto.subtle.importKey("raw", raw, "AES-GCM", false, ["encrypt", "decrypt"]);
}

export async function seal(env, text) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, await aesKey(env), enc.encode(text)));
  return `${b64(iv)}.${b64(ct)}`;
}

export async function unseal(env, sealed) {
  const [iv, ct] = String(sealed || "").split(".");
  const pt = await crypto.subtle.decrypt({ name: "AES-GCM", iv: unb64(iv) }, await aesKey(env), unb64(ct));
  return new TextDecoder().decode(pt);
}

// ---------- stored accounts ----------
export async function loadAccounts(env) {
  return (await env.PLACES.get(KV_KEY, "json")) || [];
}
async function saveAccounts(env, list) {
  await env.PLACES.put(KV_KEY, JSON.stringify(list));
}
const publicAccount = (a) => ({ id: a.id, email: a.email, label: a.label, color: a.color });

export function defaultLabel(email) {
  const domain = String(email).split("@")[1] || "";
  if (domain === "gmail.com" || domain === "googlemail.com") return "Gmail";
  const name = domain.split(".")[0] || "Mail";
  return name.length <= 5 || name.includes("-") ? name.toUpperCase() : name[0].toUpperCase() + name.slice(1);
}

async function accountId(email) {
  const h = new Uint8Array(await crypto.subtle.digest("SHA-256", enc.encode(`acct:${email.toLowerCase()}`)));
  return Array.from(h.slice(0, 5), (b) => b.toString(16).padStart(2, "0")).join("");
}

// ---------- Google tokens ----------
const accessCache = new Map(); // account id -> { token, until }

export async function accessToken(env, account, fetcher, now = Date.now()) {
  const hit = accessCache.get(account.id);
  if (hit && hit.until > now + 60_000) return hit.token;
  const refresh = await unseal(env, account.refresh);
  const res = await fetcher(TOKEN_URL, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: env.GOOGLE_CLIENT_ID,
      client_secret: env.GOOGLE_CLIENT_SECRET,
      refresh_token: refresh,
      grant_type: "refresh_token",
    }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.access_token) {
    const err = new Error(data.error === "invalid_grant" ? "Signed out at Google: reconnect it on the laptop" : `Google sign-in ${res.status}`);
    err.reconnect = data.error === "invalid_grant";
    throw err;
  }
  accessCache.set(account.id, { token: data.access_token, until: now + (data.expires_in || 3600) * 1000 });
  return data.access_token;
}

export async function gmail(env, account, fetcher, path, init = {}) {
  const token = await accessToken(env, account, fetcher);
  const headers = new Headers(init.headers || {});
  headers.set("authorization", `Bearer ${token}`);
  const res = await fetcher(`${GMAIL}${path}`, { ...init, headers });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error((data.error && data.error.message) || `Gmail ${res.status}`);
  return data;
}

// One HTTP call that fetches many messages' headers (Gmail's batch endpoint): keeps the
// Worker well under its limit of outgoing requests even with every account at once.
export function batchBody(ids, boundary) {
  const q = "format=metadata&metadataHeaders=From&metadataHeaders=Subject&metadataHeaders=Date";
  return ids.map((id, i) => `--${boundary}\r\nContent-Type: application/http\r\nContent-ID: <m${i}>\r\n\r\nGET /gmail/v1/users/me/messages/${encodeURIComponent(id)}?${q}\r\n\r\n`).join("") + `--${boundary}--\r\n`;
}

export function parseBatch(text, contentType) {
  const m = /boundary="?([^";]+)"?/i.exec(contentType || "");
  if (!m) return [];
  const out = [];
  for (const part of text.split(`--${m[1]}`)) {
    const start = part.indexOf("{");
    const end = part.lastIndexOf("}");
    if (start < 0 || end < start) continue;
    try {
      const obj = JSON.parse(part.slice(start, end + 1));
      if (obj && obj.id) out.push(obj);
    } catch { /* skip a part we can't read */ }
  }
  return out;
}

const header = (msg, name) => {
  const h = ((msg.payload && msg.payload.headers) || []).find((x) => x.name.toLowerCase() === name.toLowerCase());
  return h ? h.value : "";
};

// "Dana Levi <dana@x.com>" -> { name: "Dana Levi", email: "dana@x.com" }
export function parseAddress(value) {
  const v = String(value || "").trim();
  const m = /^\s*"?([^"<]*?)"?\s*<([^>]+)>\s*$/.exec(v);
  if (m) return { name: m[1].trim() || m[2].trim(), email: m[2].trim() };
  return { name: v, email: v };
}

function summary(msg, account) {
  const from = parseAddress(header(msg, "From"));
  const labels = msg.labelIds || [];
  return {
    id: msg.id,
    account: account.id,
    from: from.name,
    fromEmail: from.email,
    subject: header(msg, "Subject") || "(no subject)",
    snippet: decodeEntities(msg.snippet || ""),
    time: Number(msg.internalDate) || Date.parse(header(msg, "Date")) || 0,
    unread: labels.includes("UNREAD"),
    starred: labels.includes("STARRED"),
  };
}

const BOXES = { inbox: "in:inbox", unread: "in:inbox is:unread", starred: "is:starred" };

async function listAccount(env, account, fetcher, box, before, count) {
  let q = BOXES[box] || BOXES.inbox;
  if (before) q += ` before:${before}`;
  const list = await gmail(env, account, fetcher, `/messages?maxResults=${count}&q=${encodeURIComponent(q)}`);
  const ids = (list.messages || []).map((m) => m.id);
  if (!ids.length) return [];
  const boundary = `b${crypto.getRandomValues(new Uint32Array(2)).join("")}`;
  const token = await accessToken(env, account, fetcher);
  const res = await fetcher(BATCH, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": `multipart/mixed; boundary=${boundary}` },
    body: batchBody(ids, boundary),
  });
  if (!res.ok) throw new Error(`Gmail batch ${res.status}`);
  return parseBatch(await res.text(), res.headers.get("content-type")).map((m) => summary(m, account));
}

// ---------- message bodies ----------
const ENTITIES = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };
export function decodeEntities(s) {
  return String(s).replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (all, e) => {
    if (e[0] === "#") {
      const n = e[1].toLowerCase() === "x" ? parseInt(e.slice(2), 16) : Number(e.slice(1));
      return Number.isFinite(n) && n > 0 && n < 0x110000 ? String.fromCodePoint(n) : all;
    }
    return ENTITIES[e.toLowerCase()] ?? all;
  });
}

export function htmlToText(html) {
  return decodeEntities(String(html)
    .replace(/<(head|style|script|title)[\s\S]*?<\/\1>/gi, "")
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|tr|li|h[1-6]|blockquote|table)>/gi, "\n")
    .replace(/<li[^>]*>/gi, "• ")
    .replace(/<[^>]+>/g, ""))
    .replace(/[ \t\u00a0]+/g, " ")
    .replace(/ *\n */g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function decodePart(part) {
  const bytes = b64urlDecode(part.body && part.body.data);
  const ct = (part.headers || []).find((h) => h.name.toLowerCase() === "content-type");
  const cs = ct && /charset="?([^";]+)"?/i.exec(ct.value);
  try {
    return new TextDecoder(cs ? cs[1].trim() : "utf-8").decode(bytes);
  } catch {
    return new TextDecoder("utf-8").decode(bytes);
  }
}

// Walks the MIME tree: first text/plain, else text/html as text; attachments by name.
export function extractBody(payload) {
  let plain = null, html = null;
  const attachments = [];
  (function walk(p) {
    if (!p) return;
    const type = (p.mimeType || "").toLowerCase();
    if (p.filename) attachments.push({ name: p.filename, size: (p.body && p.body.size) || 0 });
    else if (type === "text/plain" && plain === null && p.body && p.body.data) plain = decodePart(p);
    else if (type === "text/html" && html === null && p.body && p.body.data) html = decodePart(p);
    for (const c of p.parts || []) walk(c);
  })(payload);
  const text = plain !== null && plain.trim() ? plain.replace(/\r\n/g, "\n").trim() : (html !== null ? htmlToText(html) : "");
  return { text: cleanText(text), html, attachments };
}

// Plain-text versions of HTML mail (Outlook's above all) carry inline-image placeholders
// "[cid:image001.png@01DC…]" and link targets "LinkedIn<https://…>". On the glasses, and in a
// quoted reply, those are noise: drop the images and the link targets, keep the words.
export function cleanText(text) {
  return String(text)
    .replace(/\[cid:[^\]]*\]\s*<(?:https?|mailto):[^>\s]*>/gi, "")   // linked inline image
    .replace(/\[(?:cid:|image:)[^\]]*\]/gi, "")                       // inline image
    .replace(/(\S)<(?:https?|mailto):[^>\s]*>/gi, "$1")               // "text<url>" -> "text"
    .replace(/<((?:https?):[^>\s]*)>/gi, "$1")                       // "<url>" alone -> "url"
    .replace(/<mailto:[^>\s]*>/gi, "")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

const escapeHtml = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

// The original's HTML, ready to sit inside a quote: only its <body>, no scripts or styles, and no
// inline images (they live in the original as attachments and would show as broken pictures).
export function quotableHtml(html) {
  let h = String(html || "");
  const body = /<body[^>]*>([\s\S]*?)<\/body>/i.exec(h);
  if (body) h = body[1];
  return h
    .replace(/<(script|style|head|title)\b[\s\S]*?<\/\1\s*>/gi, "")
    .replace(/<\/?(script|style|meta|link|base|html|body)\b[^>]*>/gi, "")
    .replace(/<img\b[^>]*\bsrc\s*=\s*["']?cid:[^>]*>/gi, "")
    .replace(/\son[a-z]+\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi, "")
    .slice(0, 200_000);
}

// Folds the quoted history away: everything from "On … wrote:", "-----Original Message-----",
// an Outlook "From: … Sent:" block or a run of "> " lines.
export function splitQuoted(text) {
  const lines = String(text).split("\n");
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i].trim();
    const next = (lines[i + 1] || "").trim();
    if (
      /^on .{4,200} wrote:$/i.test(l) ||
      /^on .{4,200}$/i.test(l) && /wrote:$/i.test(next) ||
      /^-{2,}\s*original message\s*-{2,}$/i.test(l) ||
      /^_{10,}$/.test(l) && /^from:/i.test(next) ||
      /^from:\s.+/i.test(l) && /^(sent|date):\s/i.test(next) ||
      /^בתאריך .+ נכתב:?$/.test(l) || /^.{4,200}כתב\/ה:?$/.test(l) ||
      /^>/.test(l) && i > 0 && lines.slice(i, i + 3).every((x) => /^>|^\s*$/.test(x))
    ) {
      const main = lines.slice(0, i).join("\n").trim();
      if (main) return { main, quoted: lines.slice(i).join("\n").trim() };
    }
  }
  return { main: String(text).trim(), quoted: "" };
}

async function readMessage(env, account, fetcher, id) {
  const msg = await gmail(env, account, fetcher, `/messages/${encodeURIComponent(id)}?format=full`);
  const { text, attachments } = extractBody(msg.payload);
  const parts = splitQuoted(text.slice(0, 60_000));
  return {
    ...summary(msg, account),
    to: header(msg, "To"),
    cc: header(msg, "Cc"),
    replyTo: parseAddress(header(msg, "Reply-To") || header(msg, "From")),
    body: parts.main,
    quoted: parts.quoted.slice(0, 20_000),
    attachments,
  };
}

// ---------- replies ----------
const b64utf8 = (text) => {
  const bytes = enc.encode(text);
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
};
const b64url = (text) => b64utf8(text).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const encodeWord = (text) => (/^[\x20-\x7e]*$/.test(text) ? text : `=?UTF-8?B?${b64utf8(text)}?=`);
const oneLine = (v) => String(v || "").replace(/[\r\n]+/g, " ").trim();

// The raw RFC 2822 reply: to the original's Reply-To (or From), "Re:" subject, threaded by
// In-Reply-To/References, the original quoted below.
export function buildReply({ fromEmail, original, text, when = new Date() }) {
  const to = parseAddress(header(original, "Reply-To") || header(original, "From"));
  if (!/^[^@\s<>]+@[^@\s<>]+$/.test(to.email)) throw new Error("No address to reply to");
  const subject0 = oneLine(header(original, "Subject"));
  const subject = /^re:/i.test(subject0) ? subject0 : `Re: ${subject0}`;
  const msgId = oneLine(header(original, "Message-ID") || header(original, "Message-Id"));
  const refs = oneLine([header(original, "References"), msgId].filter(Boolean).join(" "));
  const { text: origText, html: origHtml } = extractBody(original.payload);
  const quotedFrom = oneLine(header(original, "From"));
  const date = oneLine(header(original, "Date"));
  const said = `On ${date}, ${quotedFrom} wrote:`;
  const mine = String(text).trim();
  const quote = origText.slice(0, 20000).split("\n").map((l) => `> ${l}`).join("\n");
  const plainBody = `${mine}\n\n${said}\n${quote}\n`;
  const quotedHtml = origHtml ? quotableHtml(origHtml) : escapeHtml(origText).replace(/\n/g, "<br>");
  const htmlBody = `<div dir="auto">${escapeHtml(mine).replace(/\n/g, "<br>")}</div><br>` +
    `<div class="gmail_quote"><div dir="ltr" class="gmail_attr">${escapeHtml(said)}<br></div>` +
    `<blockquote class="gmail_quote" style="margin:0 0 0 .8ex;border-left:1px #ccc solid;padding-left:1ex">${quotedHtml}</blockquote></div>`;
  const alt = `alt${crypto.getRandomValues(new Uint32Array(2)).join("")}`;
  const wrap = (t) => b64utf8(t).replace(/(.{76})/g, "$1\r\n");
  const name = to.name && to.name !== to.email ? `${encodeWord(to.name.replace(/"/g, ""))} <${to.email}>` : to.email;
  const lines = [
    `From: ${fromEmail}`,
    `To: ${name}`,
    `Subject: ${encodeWord(subject)}`,
    msgId ? `In-Reply-To: ${msgId}` : null,
    refs ? `References: ${refs}` : null,
    `Date: ${when.toUTCString().replace("GMT", "+0000")}`,
    "MIME-Version: 1.0",
    `Content-Type: multipart/alternative; boundary="${alt}"`,
    "",
    `--${alt}`,
    'Content-Type: text/plain; charset="UTF-8"',
    "Content-Transfer-Encoding: base64",
    "",
    wrap(plainBody),
    `--${alt}`,
    'Content-Type: text/html; charset="UTF-8"',
    "Content-Transfer-Encoding: base64",
    "",
    wrap(htmlBody),
    `--${alt}--`,
    "",
  ].filter((l) => l !== null);
  return { raw: b64url(lines.join("\r\n")), to };
}

const sentReplies = new Map(); // clientId -> gmail id: a retried Send doesn't send twice (per instance)

const ACTIONS = {
  read: { removeLabelIds: ["UNREAD"] },
  unread: { addLabelIds: ["UNREAD"] },
  star: { addLabelIds: ["STARRED"] },
  unstar: { removeLabelIds: ["STARRED"] },
  archive: { removeLabelIds: ["INBOX"] },
};

// ---------- glasses side ----------
export async function handleMail(request, env, route, deps = {}) {
  const fetcher = deps.fetch || fetch;
  const url = new URL(request.url);
  if (!env.WA_BRIDGE_TOKEN) return json({ error: "Pairing isn't set up (WA_BRIDGE_TOKEN)" }, 503);

  if (route === "pair" && request.method === "POST") {
    if (request.headers.get("origin") !== url.origin) return json({ error: "forbidden" }, 403);
    const { code } = await request.json().catch(() => ({}));
    if (!(await codeIsValid(env, code))) return json({ error: "That code didn't match. Check it on your laptop and try again." }, 400);
    const res = json({ ok: true });
    res.headers.append("set-cookie", await signedDeviceCookie(env, COOKIE, "/api/mail"));
    return res;
  }

  const paired = (await deviceIsPaired(request, env, Date.now(), COOKIE)) || (await (deps.verify || verifyAccess)(request, env));
  if (!paired) return json({ error: "Pair these glasses to read your mail", pair: true }, 401);
  if (!env.PLACES || !env.GOOGLE_CLIENT_ID || !env.GOOGLE_CLIENT_SECRET) {
    return json({ error: "Mail isn't set up yet (Google client or storage missing)", setup: true }, 503);
  }
  const accounts = await loadAccounts(env);
  const find = (id) => accounts.find((a) => a.id === id);

  if (route === "inbox" && request.method === "GET") {
    if (!accounts.length) return json({ accounts: [], messages: [], setup: true });
    const which = url.searchParams.get("account") || "all";
    const box = url.searchParams.get("box") || "inbox";
    const before = Math.floor(Number(url.searchParams.get("before")) || 0);
    const chosen = which === "all" ? accounts : accounts.filter((a) => a.id === which);
    if (!chosen.length) return json({ error: "unknown account" }, 404);
    const perAccount = chosen.length > 1 ? 15 : PAGE;
    const results = await Promise.all(chosen.map(async (a) => {
      try {
        return { a, messages: await listAccount(env, a, fetcher, box, before, perAccount) };
      } catch (e) {
        return { a, messages: [], error: e.message, reconnect: !!e.reconnect };
      }
    }));
    const messages = results.flatMap((r) => r.messages).sort((x, y) => y.time - x.time).slice(0, PAGE);
    const full = results.some((r) => r.messages.length === perAccount);
    return json({
      accounts: accounts.map((a) => {
        const r = results.find((x) => x.a.id === a.id);
        return { ...publicAccount(a), error: (r && r.error) || null, reconnect: !!(r && r.reconnect) };
      }),
      messages,
      more: full || messages.length === PAGE,
    });
  }

  if (route === "message" && request.method === "GET") {
    const a = find(url.searchParams.get("account"));
    const id = url.searchParams.get("id") || "";
    if (!a || !/^[A-Za-z0-9_-]{6,64}$/.test(id)) return json({ error: "not found" }, 404);
    try {
      return json({ message: await readMessage(env, a, fetcher, id) });
    } catch (e) {
      return json({ error: e.message }, 502);
    }
  }

  if (route === "modify" && request.method === "POST") {
    if (request.headers.get("origin") !== url.origin) return json({ error: "forbidden" }, 403);
    const { account, id, action } = await request.json().catch(() => ({}));
    const a = find(account);
    if (!a || !/^[A-Za-z0-9_-]{6,64}$/.test(String(id || ""))) return json({ error: "not found" }, 404);
    try {
      if (action === "trash") await gmail(env, a, fetcher, `/messages/${id}/trash`, { method: "POST" });
      else if (ACTIONS[action]) {
        await gmail(env, a, fetcher, `/messages/${id}/modify`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(ACTIONS[action]),
        });
      } else return json({ error: "unknown action" }, 400);
      return json({ ok: true });
    } catch (e) {
      return json({ error: e.message }, 502);
    }
  }
  if (route === "reply" && request.method === "POST") {
    if (request.headers.get("origin") !== url.origin) return json({ error: "forbidden" }, 403);
    const { account, id, text, clientId } = await request.json().catch(() => ({}));
    const a = find(account);
    if (!a || !/^[A-Za-z0-9_-]{6,64}$/.test(String(id || ""))) return json({ error: "not found" }, 404);
    const body = String(text || "").trim();
    if (!body || body.length > 5000) return json({ error: "Write a reply first" }, 400);
    const key = typeof clientId === "string" && clientId.length <= 80 ? `${a.id}:${clientId}` : null;
    if (key && sentReplies.has(key)) return json({ ok: true, id: sentReplies.get(key), repeat: true });
    try {
      const original = await gmail(env, a, fetcher, `/messages/${id}?format=full`);
      const { raw, to } = buildReply({ fromEmail: a.email, original, text: body });
      const sent = await gmail(env, a, fetcher, "/messages/send", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ raw, threadId: original.threadId }),
      });
      if (key) {
        if (sentReplies.size > 500) sentReplies.clear();
        sentReplies.set(key, sent.id);
      }
      return json({ ok: true, id: sent.id, to: to.email });
    } catch (e) {
      return json({ error: e.message }, 502);
    }
  }
  return json({ error: "not found" }, 404);
}

// ---------- laptop side ----------
function callbackUrl(url) {
  return `${url.origin}/api/mail-setup/callback`;
}

export async function handleMailSetup(request, env, route, deps = {}) {
  const fetcher = deps.fetch || fetch;
  const who = await (deps.verify || verifyAccess)(request, env);
  if (!who) return json({ error: "Sign-in required" }, 401);
  const url = new URL(request.url);
  if (request.method === "POST" && request.headers.get("origin") !== url.origin) return json({ error: "forbidden" }, 403);

  if (route === "code" && request.method === "GET") {
    if (!env.WA_BRIDGE_TOKEN) return json({ error: "Pairing isn't set up (WA_BRIDGE_TOKEN)" }, 503);
    return json(await pairingCode(env));
  }
  const missing = ["GOOGLE_CLIENT_ID", "GOOGLE_CLIENT_SECRET", "WA_BRIDGE_TOKEN"].filter((k) => !env[k]);
  if (!env.PLACES) missing.push("KV binding PLACES");
  if (missing.length) return json({ error: `Not set up yet: ${missing.join(", ")}`, setup: true }, 503);

  if (route === "accounts" && request.method === "GET") {
    return json({ accounts: (await loadAccounts(env)).map(publicAccount), redirectUri: callbackUrl(url) });
  }

  if (route === "connect" && request.method === "GET") {
    const nonce = b64(crypto.getRandomValues(new Uint8Array(18))).replace(/[+/=]/g, "");
    const exp = Math.floor(Date.now() / 1000) + 600;
    const state = `${nonce}.${exp}.${await hmacHex(env.WA_BRIDGE_TOKEN, `mail-state:${nonce}:${exp}`)}`;
    const to = new URL(AUTH_URL);
    to.search = new URLSearchParams({
      client_id: env.GOOGLE_CLIENT_ID,
      redirect_uri: callbackUrl(url),
      response_type: "code",
      scope: SCOPES,
      access_type: "offline",
      prompt: "consent select_account",
      include_granted_scopes: "true",
      state,
    }).toString();
    return redirect(to.toString(), {
      "set-cookie": `mail_oauth=${nonce}; Max-Age=600; Path=/api/mail-setup; HttpOnly; Secure; SameSite=Lax`,
    });
  }

  if (route === "callback" && request.method === "GET") {
    const back = (q) => redirect(`/mail-setup/?${new URLSearchParams(q)}`, {
      "set-cookie": "mail_oauth=; Max-Age=0; Path=/api/mail-setup; HttpOnly; Secure; SameSite=Lax",
    });
    if (url.searchParams.get("error")) return back({ error: url.searchParams.get("error") });
    const [nonce, exp, sig] = String(url.searchParams.get("state") || "").split(".");
    const cookie = ((request.headers.get("cookie") || "").match(/(?:^|;\s*)mail_oauth=([A-Za-z0-9]+)/) || [])[1];
    const good = nonce && cookie === nonce && Number(exp) > Date.now() / 1000 &&
      sig === (await hmacHex(env.WA_BRIDGE_TOKEN, `mail-state:${nonce}:${exp}`));
    if (!good) return back({ error: "The sign-in expired or came from elsewhere. Try Connect again." });

    const res = await fetcher(TOKEN_URL, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        code: url.searchParams.get("code") || "",
        client_id: env.GOOGLE_CLIENT_ID,
        client_secret: env.GOOGLE_CLIENT_SECRET,
        redirect_uri: callbackUrl(url),
        grant_type: "authorization_code",
      }),
    });
    const tok = await res.json().catch(() => ({}));
    if (!res.ok || !tok.id_token) return back({ error: `Google refused: ${tok.error_description || tok.error || res.status}` });
    if (!String(tok.scope || "").includes("gmail.modify")) return back({ error: "Mail access wasn't ticked on Google's screen. Try again and tick it." });
    // The ID token came straight from Google's token endpoint over TLS, so its claims can be read as is.
    let claims = {};
    try { claims = JSON.parse(new TextDecoder().decode(b64urlDecode(tok.id_token.split(".")[1]))); } catch { /* below */ }
    const email = String(claims.email || "").toLowerCase();
    if (!email) return back({ error: "Google didn't say which account this is" });

    const list = await loadAccounts(env);
    const existing = list.find((a) => a.email === email);
    if (!tok.refresh_token && !existing) return back({ error: "Google gave no lasting sign-in. Remove metappss at myaccount.google.com/permissions and connect again." });
    if (!existing && list.length >= MAX_ACCOUNTS) return back({ error: `At most ${MAX_ACCOUNTS} accounts` });
    const id = await accountId(email);
    if (existing) {
      if (tok.refresh_token) existing.refresh = await seal(env, tok.refresh_token);
    } else {
      const used = new Set(list.map((a) => a.color));
      list.push({
        id,
        email,
        label: defaultLabel(email),
        color: COLORS.find((c) => !used.has(c)) || COLORS[list.length % COLORS.length],
        refresh: await seal(env, tok.refresh_token),
        added: new Date().toISOString(),
      });
    }
    accessCache.delete(id);
    await saveAccounts(env, list);
    return back({ connected: email });
  }

  if (route === "rename" && request.method === "POST") {
    const { id, label } = await request.json().catch(() => ({}));
    const list = await loadAccounts(env);
    const a = list.find((x) => x.id === id);
    const clean = String(label || "").trim().slice(0, 16);
    if (!a || !clean) return json({ error: "not found" }, 404);
    a.label = clean;
    await saveAccounts(env, list);
    return json({ ok: true });
  }

  if (route === "remove" && request.method === "POST") {
    const { id } = await request.json().catch(() => ({}));
    const list = await loadAccounts(env);
    const a = list.find((x) => x.id === id);
    if (!a) return json({ error: "not found" }, 404);
    try {
      await fetcher(`${REVOKE_URL}?token=${encodeURIComponent(await unseal(env, a.refresh))}`, { method: "POST" });
    } catch { /* removing it here matters more */ }
    accessCache.delete(id);
    await saveAccounts(env, list.filter((x) => x.id !== id));
    return json({ ok: true });
  }
  return json({ error: "not found" }, 404);
}
