// YouTube for the glasses: browse trending, search, play with the official
// embed player. Data comes from our own /api/yt proxy, which holds the API key.
(function () {
  const $ = (id) => document.getElementById(id);
  const browse = $("browse");
  const playerView = $("player-view");
  const cards = $("cards");
  const status = $("status");
  const searchBox = $("search-box");
  const q = $("q");

  let mode = "trending";
  let lastFocused = null;
  let player = null;
  let ticker = null;

  // ---------- data ----------
  async function api(path) {
    const res = await fetch(`/api/yt/${path}`);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.json();
  }

  function showStatus(text) {
    status.textContent = text;
    status.hidden = !text;
    cards.hidden = !!text;
  }

  function fmt(seconds) {
    seconds = Math.max(0, Math.floor(seconds || 0));
    const h = Math.floor(seconds / 3600);
    const m = Math.floor((seconds % 3600) / 60);
    const s = String(seconds % 60).padStart(2, "0");
    return h ? `${h}:${String(m).padStart(2, "0")}:${s}` : `${m}:${s}`;
  }

  function renderVideos(videos) {
    cards.innerHTML = "";
    if (!videos.length) { showStatus("Nothing found."); return; }
    showStatus("");
    for (const v of videos) {
      const b = document.createElement("button");
      b.className = "focusable card";
      b.innerHTML = `<div class="thumb"><span class="dur" hidden></span></div>
        <div class="card-title" dir="auto"></div><div class="card-channel" dir="auto"></div>`;
      b.querySelector(".thumb").style.backgroundImage = `url("${v.thumb}")`;
      if (v.duration) {
        const d = b.querySelector(".dur");
        d.textContent = fmt(v.duration);
        d.hidden = false;
      }
      b.querySelector(".card-title").textContent = v.title;
      b.querySelector(".card-channel").textContent = v.channel;
      b.addEventListener("click", () => openPlayer(v, b));
      cards.appendChild(b);
    }
  }

  async function loadTrending() {
    showStatus("Loading…");
    try {
      renderVideos((await api("trending")).videos);
    } catch (e) {
      showStatus("Couldn't load videos. Check the connection and try again.");
    }
  }

  async function runSearch(text) {
    if (!text.trim()) return;
    showStatus("Searching…");
    try {
      renderVideos((await api(`search?q=${encodeURIComponent(text)}`)).videos);
      const first = cards.querySelector(".focusable");
      if (first) Glasses.focus(first);
    } catch (e) {
      showStatus("Search isn't available right now.");
    }
  }

  // ---------- tabs ----------
  function setMode(next) {
    mode = next;
    $("tab-trending").classList.toggle("active", mode === "trending");
    $("tab-search").classList.toggle("active", mode === "search");
    searchBox.hidden = mode !== "search";
    if (mode === "trending") loadTrending();
    else { cards.innerHTML = ""; showStatus("Select the box above, then speak or write."); Glasses.focus(q); }
  }

  $("tab-trending").addEventListener("click", () => setMode("trending"));
  $("tab-search").addEventListener("click", () => setMode("search"));
  // Opened from the hub: offer a way back to it. Opened directly: this is a
  // standalone app, so no hub button.
  if (Glasses.cameFromThisSite()) $("tab-home").hidden = false;
  $("tab-home").addEventListener("click", () => history.back());
  // The glasses' composer (handwriting, voice, keyboard) commits text through
  // "input"/"change" events, not an Enter key, so search as soon as text
  // arrives. Enter and the Go button also work.
  let lastQuery = "";
  let typingTimer = null;
  function searchNow() {
    clearTimeout(typingTimer);
    const text = q.value.trim();
    if (!text || text === lastQuery) return;
    lastQuery = text;
    runSearch(text);
  }
  q.addEventListener("change", searchNow);
  q.addEventListener("input", () => {
    clearTimeout(typingTimer);
    typingTimer = setTimeout(searchNow, 1200);
  });
  q.addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); searchNow(); } });
  $("go").addEventListener("click", () => { lastQuery = ""; searchNow(); });

  // ---------- player ----------
  let apiReady = null;
  function loadIframeApi() {
    if (!apiReady) {
      apiReady = new Promise((resolve) => {
        if (window.YT && window.YT.Player) return resolve();
        window.onYouTubeIframeAPIReady = resolve;
        const s = document.createElement("script");
        s.src = "https://www.youtube.com/iframe_api";
        document.head.appendChild(s);
      });
    }
    return apiReady;
  }

  async function openPlayer(video, fromEl) {
    lastFocused = fromEl;
    // The glasses' Back button is browser Back, so each nested view gets its
    // own history entry: Back closes full screen, then the player, then the app.
    history.pushState({ view: "player" }, "");
    browse.hidden = true;
    playerView.hidden = false;
    $("now-title").textContent = video.title;
    $("t-now").textContent = "Loading…";
    $("t-total").textContent = video.duration ? fmt(video.duration) : "0:00";
    await loadIframeApi();
    wantPlaying = true;
    $("play").textContent = "❚❚";
    if (player) {
      player.loadVideoById(video.id);
    } else {
      player = new YT.Player("player", {
        videoId: video.id,
        playerVars: {
          autoplay: 1, controls: 0, playsinline: 1, rel: 0,
          origin: location.origin, widget_referrer: location.href,
        },
        events: {
          onReady: (e) => { e.target.playVideo(); keepFocusHere(); },
          onStateChange: updatePlayIcon,
          onError: () => {
            $("now-title").textContent = "This video can't play outside YouTube.";
          },
        },
      });
    }
    clearInterval(ticker);
    ticker = setInterval(tick, 500);
    Glasses.focus($("play"));
  }

  function tick() {
    if (!player || !player.getCurrentTime) return;
    const now = player.getCurrentTime();
    if (!now && player.getPlayerState() !== YT.PlayerState.PLAYING) return; // still loading
    const total = player.getDuration() || 0;
    $("t-now").textContent = fmt(now);
    if (total) $("t-total").textContent = fmt(total);
    $("bar").style.width = total ? `${(now / total) * 100}%` : "0";
  }

  // What the person asked for. A video that is still buffering counts as
  // playing, so pressing pause while it loads pauses it.
  let wantPlaying = true;

  function updatePlayIcon(e) {
    if (e && typeof e.data === "number") {
      if (e.data === YT.PlayerState.PLAYING || e.data === YT.PlayerState.BUFFERING) wantPlaying = true;
      if (e.data === YT.PlayerState.PAUSED || e.data === YT.PlayerState.ENDED) wantPlaying = false;
    }
    $("play").textContent = wantPlaying ? "❚❚" : "▶";
    keepFocusHere();
  }

  function togglePlay() {
    if (!player || !player.playVideo) return;
    wantPlaying = !wantPlaying;
    wantPlaying ? player.playVideo() : player.pauseVideo();
    $("play").textContent = wantPlaying ? "❚❚" : "▶";
  }

  // If the YouTube frame grabs focus, the glasses' pinch goes to it and our
  // buttons stop responding. Pull focus back to our controls.
  function keepFocusHere() {
    const iframe = playerView.querySelector("iframe");
    if (iframe) iframe.setAttribute("tabindex", "-1");
    if (playerView.hidden) return;
    const a = document.activeElement;
    if (!a || a === document.body || a.tagName === "IFRAME") {
      Glasses.focus(playerView.classList.contains("full") ? null : $("play"));
      if (playerView.classList.contains("full")) window.focus();
    }
  }
  window.addEventListener("blur", () => setTimeout(keepFocusHere, 0));

  // ---------- full screen ----------
  let hintTimer = null;
  function showHint() {
    const h = $("full-hint");
    h.classList.remove("faded");
    clearTimeout(hintTimer);
    hintTimer = setTimeout(() => h.classList.add("faded"), 3000);
  }
  function enterFull() {
    history.pushState({ view: "full" }, "");
    playerView.classList.add("full");
    document.activeElement && document.activeElement.blur();
    showHint();
  }
  function exitFull() {
    playerView.classList.remove("full");
    Glasses.focus($("full"));
  }
  $("full").addEventListener("click", enterFull);

  // In full screen every gesture controls the video; nothing is focusable.
  window.addEventListener("keydown", (e) => {
    if (playerView.hidden || !playerView.classList.contains("full")) return;
    const seek = (d) => player && player.seekTo(Math.max(0, player.getCurrentTime() + d), true);
    if (e.key === "Enter" || e.key === " ") togglePlay();
    else if (e.key === "ArrowRight") seek(10);
    else if (e.key === "ArrowLeft") seek(-10);
    else if (e.key === "ArrowUp" || e.key === "ArrowDown") { /* show the hint only */ }
    else if (e.key === "Escape" || e.key === "Backspace") history.back();
    else return;
    e.preventDefault();
    e.stopImmediatePropagation();
    showHint();
  }, true);

  function closePlayer() {
    clearInterval(ticker);
    if (player && player.pauseVideo) player.pauseVideo();
    playerView.classList.remove("full");
    playerView.hidden = true;
    browse.hidden = false;
    if (lastFocused) Glasses.focus(lastFocused);
  }

  $("play").addEventListener("click", togglePlay);
  $("back10").addEventListener("click", () => player && player.seekTo(Math.max(0, player.getCurrentTime() - 10), true));
  $("fwd10").addEventListener("click", () => player && player.seekTo(player.getCurrentTime() + 10, true));
  $("mute").addEventListener("click", () => {
    if (!player) return;
    player.isMuted() ? player.unMute() : player.mute();
    $("mute").textContent = player.isMuted() ? "✕" : "♪";
  });

  // Back (system button or Escape) walks back through the history entries
  // pushed above.
  window.addEventListener("popstate", (e) => {
    const view = e.state && e.state.view;
    if (playerView.classList.contains("full") && view !== "full") exitFull();
    if (!playerView.hidden && view !== "player" && view !== "full") closePlayer();
  });
  Glasses.onBack(() => {
    if (!playerView.hidden) { history.back(); return true; }
    return false;
  });

  loadTrending();
  // Load YouTube's player script now, while the list is on screen, so it is
  // ready by the time a video is chosen.
  loadIframeApi();
})();
