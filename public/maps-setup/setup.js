// Laptop page: read a Google Takeout export in the browser, find each saved place on Google,
// and store the result for the glasses (POST /api/maps-setup/save). Behind Cloudflare Access.
(function () {
  const $ = (id) => document.getElementById(id);
  let pending = null;   // { home, work, lists } ready to save

  async function api(path, body) {
    const res = await fetch(`/api/maps-setup/${path}`, body === undefined ? {} : {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
    return data;
  }

  // ---------- a small zip reader (stored + deflate), enough for a Takeout export ----------
  async function inflate(bytes) {
    const ds = new DecompressionStream("deflate-raw");
    return new Uint8Array(await new Response(new Blob([bytes]).stream().pipeThrough(ds)).arrayBuffer());
  }
  async function unzip(buf) {
    const v = new DataView(buf);
    let eocd = -1;
    for (let i = buf.byteLength - 22; i >= Math.max(0, buf.byteLength - 70000); i--) {
      if (v.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
    }
    if (eocd < 0) throw new Error("This doesn't look like a zip file");
    const count = v.getUint16(eocd + 10, true);
    let p = v.getUint32(eocd + 16, true);
    const out = [];
    const dec = new TextDecoder();
    for (let n = 0; n < count; n++) {
      if (v.getUint32(p, true) !== 0x02014b50) break;
      const method = v.getUint16(p + 10, true);
      const size = v.getUint32(p + 20, true);
      const nameLen = v.getUint16(p + 28, true), extraLen = v.getUint16(p + 30, true), commentLen = v.getUint16(p + 32, true);
      const local = v.getUint32(p + 42, true);
      const name = dec.decode(new Uint8Array(buf, p + 46, nameLen));
      p += 46 + nameLen + extraLen + commentLen;
      if (!/\.(csv|json)$/i.test(name)) continue;
      const start = local + 30 + v.getUint16(local + 26, true) + v.getUint16(local + 28, true);
      const raw = new Uint8Array(buf, start, size);
      const data = method === 0 ? raw : method === 8 ? await inflate(raw) : null;
      if (data) out.push({ name, text: dec.decode(data) });
    }
    return out;
  }

  // ---------- Takeout formats ----------
  function parseCsv(text) {
    const rows = [];
    let row = [], field = "", q = false;
    for (let i = 0; i < text.length; i++) {
      const c = text[i];
      if (q) {
        if (c === '"' && text[i + 1] === '"') { field += '"'; i++; }
        else if (c === '"') q = false;
        else field += c;
      } else if (c === '"') q = true;
      else if (c === ",") { row.push(field); field = ""; }
      else if (c === "\n" || c === "\r") {
        if (c === "\r" && text[i + 1] === "\n") i++;
        row.push(field); field = "";
        if (row.some((x) => x.trim())) rows.push(row);
        row = [];
      } else field += c;
    }
    row.push(field);
    if (row.some((x) => x.trim())) rows.push(row);
    return rows;
  }
  function savedList(file) {
    const rows = parseCsv(file.text.replace(/^\uFEFF/, ""));
    const head = (rows.shift() || []).map((h) => h.trim().toLowerCase());
    const col = (n) => head.indexOf(n);
    const ti = col("title"), ni = col("note"), ui = col("url");
    if (ti < 0 || ui < 0) return null;
    const items = rows.map((r) => ({ title: (r[ti] || "").trim(), note: ni >= 0 ? (r[ni] || "").trim() : "", url: (r[ui] || "").trim() }))
      .filter((it) => it.title || it.url);
    const base = file.name.split("/").pop().replace(/\.csv$/i, "");
    return { name: base, items };
  }
  function geoFeatures(file) {
    try {
      const j = JSON.parse(file.text);
      return Array.isArray(j.features) ? j.features : [];
    } catch { return []; }
  }
  function featurePlace(f) {
    const pr = f.properties || {};
    const loc = pr.location || {};
    const c = (f.geometry && f.geometry.coordinates) || [];
    const lng = Number(c[0]), lat = Number(c[1]);
    const place = { name: loc.name || pr.name || pr.Title || loc.address || pr.address || "Place", address: loc.address || pr.address || "" };
    if (lat || lng) { place.lat = lat; place.lng = lng; }
    else place.url = pr.google_maps_url || "";
    return place;
  }

  // ---------- reading ----------
  async function readFiles(fileList) {
    $("status-box").hidden = false;
    $("status-title").textContent = "Reading…";
    $("status").textContent = "";
    $("status").className = "";
    $("summary").textContent = "";
    $("save").hidden = true;
    $("progress").value = 0;
    let files = [];
    try {
      for (const f of fileList) {
        if (/\.zip$/i.test(f.name)) files = files.concat(await unzip(await f.arrayBuffer()));
        else files.push({ name: f.name, text: await f.text() });
      }
    } catch (e) { return fail(e.message); }

    let home = null, work = null;
    const lists = [];
    for (const f of files) {
      const base = f.name.split("/").pop();
      if (/\.csv$/i.test(base) && /(^|\/)Saved\//.test(f.name) || /\.csv$/i.test(f.name) && !f.name.includes("/")) {
        const l = savedList(f);
        if (l && l.items.length) lists.push(l);
      } else if (/^Labeled places\.json$/i.test(base)) {
        for (const ft of geoFeatures(f)) {
          const p = featurePlace(ft);
          if (/^home$/i.test(p.name)) home = { ...p, name: p.address || "Home" };
          if (/^work$/i.test(p.name)) work = { ...p, name: p.address || "Work" };
        }
      } else if (/^Saved Places\.json$/i.test(base)) {
        const items = geoFeatures(f).map(featurePlace);
        if (items.length) lists.unshift({ name: "Starred", items: items.map((p) => (p.lat !== undefined ? { ready: p } : { title: p.name, url: p.url, note: p.address })) });
      }
    }
    if (lists.some((l) => l.name === "Starred" && l.items.some((it) => it.ready))) {
      for (let i = lists.length - 1; i >= 0; i--) if (/^starred places$/i.test(lists[i].name)) lists.splice(i, 1);
    }
    if (!lists.length && !home && !work) {
      return fail("No saved places found. Check the export has “Saved” and “Maps (your places)”.");
    }

    // Find the places that have no position yet, 40 at a time.
    const todo = [];
    lists.forEach((l, li) => l.items.forEach((it, ii) => { if (!it.ready) todo.push([li, ii]); }));
    $("status-title").textContent = `Finding ${todo.length} places on Google…`;
    $("progress").max = Math.max(1, todo.length);
    const missing = [];
    for (let k = 0; k < todo.length; k += 40) {
      const chunk = todo.slice(k, k + 40);
      let results;
      try {
        results = (await api("resolve", { items: chunk.map(([li, ii]) => lists[li].items[ii]) })).results;
      } catch (e) { return fail(e.message); }
      chunk.forEach(([li, ii], n) => {
        const r = results[n];
        if (r && !r.missing) lists[li].items[ii] = { ready: r };
        else { missing.push(`${lists[li].name}: ${(r && r.missing) || lists[li].items[ii].title || "?"}`); lists[li].items[ii] = {}; }
      });
      $("progress").value = Math.min(todo.length, k + 40);
    }

    pending = {
      home, work,
      lists: lists.map((l) => ({ name: l.name, places: l.items.map((it) => it.ready).filter(Boolean) })).filter((l) => l.places.length),
    };
    $("status-title").textContent = "Ready to save";
    $("status").textContent = [
      home ? "Home found." : "Home not in the export.",
      work ? "Work found." : "Work not in the export.",
      missing.length ? `${missing.length} places couldn't be found on Google and are left out.` : "",
    ].filter(Boolean).join(" ");
    const ul = $("summary");
    for (const l of pending.lists) {
      const li = document.createElement("li");
      li.textContent = `${l.name}: ${l.places.length} places`;
      ul.append(li);
    }
    if (missing.length) {
      const li = document.createElement("li");
      li.className = "quiet";
      li.textContent = `Not found: ${missing.slice(0, 15).join(", ")}${missing.length > 15 ? "…" : ""}`;
      ul.append(li);
    }
    $("save").hidden = false;
  }
  function fail(msg) {
    $("status-title").textContent = "Couldn't read it";
    $("status").textContent = msg;
    $("status").className = "err";
  }

  $("save").addEventListener("click", async () => {
    if (!pending) return;
    $("save").disabled = true;
    try {
      // Keep places added one by one, and Home/Work set before, if this export has none.
      const now = await api("places");
      const added = (now.lists || []).find((l) => l.name === "Added");
      const body = { home: pending.home || now.home, work: pending.work || now.work, lists: [...pending.lists, ...(added ? [added] : [])] };
      const r = await api("save", body);
      $("status-title").textContent = "Saved";
      $("status").textContent = `${r.places} places in ${r.lists} lists are on the glasses. Open Maps → My lists.`;
      $("status").className = "ok";
      $("save").hidden = true;
      showCurrent();
    } catch (e) {
      $("status").textContent = e.message;
      $("status").className = "err";
    } finally {
      $("save").disabled = false;
    }
  });

  // ---------- add one place ----------
  $("add").addEventListener("click", async () => {
    const text = $("one").value.trim();
    if (!text) return;
    $("add").disabled = true;
    $("add-status").textContent = "Finding it…";
    try {
      const isUrl = /^https?:\/\//i.test(text);
      const [r] = (await api("resolve", { items: [isUrl ? { url: text, title: "" } : { title: text }] })).results;
      if (!r || r.missing) throw new Error(isUrl ? "Couldn't read that link. Short links (maps.app.goo.gl) don't work: open the link and copy the long address, or type the name." : "Not found on Google");
      const now = await api("places");
      const lists = (now.lists || []).filter((l) => l.name !== "Added");
      const added = (now.lists || []).find((l) => l.name === "Added") || { name: "Added", places: [] };
      added.places = [r, ...added.places];
      await api("save", { home: now.home, work: now.work, lists: [...lists, added] });
      $("add-status").textContent = `Added “${r.name}”.`;
      $("add-status").className = "ok";
      $("one").value = "";
      showCurrent();
    } catch (e) {
      $("add-status").textContent = e.message;
      $("add-status").className = "err";
    } finally {
      $("add").disabled = false;
    }
  });

  // ---------- pairing code and current state ----------
  async function showCode() {
    try {
      const c = await api("code");
      $("code").textContent = `${c.code.slice(0, 5)} ${c.code.slice(5)}`;
      $("code-note").textContent = `Changes in ${Math.ceil(c.expiresIn / 60)} min.`;
      setTimeout(showCode, Math.max(5, c.expiresIn) * 1000);
    } catch (e) {
      $("code").textContent = "—";
      $("code-note").textContent = e.message;
    }
  }
  async function showCurrent() {
    try {
      const now = await api("places");
      const n = (now.lists || []).reduce((s, l) => s + l.places.length, 0);
      $("current").textContent = n || now.home || now.work
        ? `${n} places in ${(now.lists || []).length} lists${now.home ? ", Home" : ""}${now.work ? ", Work" : ""}. Last saved ${now.updated ? new Date(now.updated).toLocaleString() : "–"}.`
        : "Nothing yet.";
    } catch (e) { $("current").textContent = e.message; }
  }

  const drop = $("drop");
  drop.addEventListener("dragover", (e) => { e.preventDefault(); drop.classList.add("over"); });
  drop.addEventListener("dragleave", () => drop.classList.remove("over"));
  drop.addEventListener("drop", (e) => { e.preventDefault(); drop.classList.remove("over"); readFiles([...e.dataTransfer.files]); });
  $("file").addEventListener("change", () => readFiles([...$("file").files]));
  showCode();
  showCurrent();
})();
