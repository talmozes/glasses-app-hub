// Glasses UI kit: spatial navigation for the Neural Band and touch pad.
// The glasses send ArrowUp/Down/Left/Right, Enter and Escape. There is no
// cursor, so every control must be reachable by moving focus in a direction.
//
// Usage: give controls the class "focusable" (buttons, links, inputs).
//   Glasses.onBack(fn)   override what Back does (return true if handled)
//   Glasses.focusFirst() focus the first control on screen
//   Glasses.onEdge(fn)   called with "left"|"right"|"up"|"down" when there
//                        is nothing further in that direction (for paging)
(function () {
  const DIRS = { ArrowUp: "up", ArrowDown: "down", ArrowLeft: "left", ArrowRight: "right" };
  let backHandler = null;
  let edgeHandler = null;

  function visibleControls() {
    return Array.from(document.querySelectorAll(".focusable")).filter((el) => {
      if (el.disabled || el.closest("[hidden]")) return false;
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    });
  }

  function center(r) {
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  }

  // Pick the nearest control in the given direction, preferring ones that
  // line up with the current control on the other axis.
  function nextInDirection(from, dir) {
    const a = from.getBoundingClientRect();
    const ca = center(a);
    let best = null;
    let bestScore = Infinity;
    for (const el of visibleControls()) {
      if (el === from) continue;
      const b = el.getBoundingClientRect();
      const cb = center(b);
      const dx = cb.x - ca.x;
      const dy = cb.y - ca.y;
      let main, cross;
      if (dir === "right") { if (b.left < a.right - 4) continue; main = dx; cross = Math.abs(dy); }
      if (dir === "left") { if (b.right > a.left + 4) continue; main = -dx; cross = Math.abs(dy); }
      if (dir === "down") { if (b.top < a.bottom - 4) continue; main = dy; cross = Math.abs(dx); }
      if (dir === "up") { if (b.bottom > a.top + 4) continue; main = -dy; cross = Math.abs(dx); }
      const score = main + cross * 2;
      if (score < bestScore) { bestScore = score; best = el; }
    }
    return best;
  }

  function focus(el) {
    if (!el) return;
    el.focus({ preventScroll: false });
    el.scrollIntoView({ block: "nearest", inline: "nearest" });
  }

  function focusFirst() {
    const preferred = document.querySelector(".focusable[data-autofocus]");
    focus(preferred && !preferred.closest("[hidden]") ? preferred : visibleControls()[0]);
  }

  // True when this page was opened from another page of this site (for
  // example the hub), so Back can return there. When an app was opened
  // directly (its own web app entry on the glasses), Back is left to the
  // glasses, which close the app.
  function cameFromThisSite() {
    try {
      return document.referrer && new URL(document.referrer).origin === location.origin && history.length > 1;
    } catch {
      return false;
    }
  }

  // Returns true if Back was handled inside the page.
  function goBack() {
    if (backHandler && backHandler() === true) return true;
    if (cameFromThisSite()) { history.back(); return true; }
    return false;
  }

  document.addEventListener("keydown", (e) => {
    const active = document.activeElement;
    const typing = active && (active.tagName === "INPUT" || active.tagName === "TEXTAREA");

    if (e.key === "Escape" || (e.key === "Backspace" && !typing)) {
      if (typing) {
        e.preventDefault();
        // Leave the text field: move focus to the nearest control above it.
        active.blur();
        focus(nextInDirection(active, "up") || visibleControls().find((el) => el !== active));
        return;
      }
      if (goBack()) e.preventDefault();
      return;
    }

    const dir = DIRS[e.key];
    if (dir) {
      // Inside a text field, left/right move the caret.
      // At the end (or start) of the text, move on to the next control.
      if (typing && (dir === "left" || dir === "right")) {
        const atEdge = dir === "right"
          ? active.selectionEnd === active.value.length
          : active.selectionStart === 0;
        if (!atEdge) return;
      }
      e.preventDefault();
      const current = active && active.classList.contains("focusable") ? active : null;
      if (!current) { focusFirst(); return; }
      const next = nextInDirection(current, dir);
      if (next) focus(next);
      else if (edgeHandler) edgeHandler(dir);
      return;
    }

    if ((e.key === "Enter" || e.key === " ") && active && active.classList.contains("focusable") && !typing) {
      // Buttons and links already activate on Enter; this covers divs.
      if (active.tagName !== "BUTTON" && active.tagName !== "A") {
        e.preventDefault();
        active.click();
      }
    }
  });

  // The glasses keep a web app alive (paused) instead of reloading it, so after a deploy an open
  // app would keep running the old code. When the app comes back on screen, compare the deploy
  // id with the one it loaded with and reload if it changed: only on the app's first screen
  // (no nested view open) and not while typing; otherwise when Back returns to the first screen.
  let loadedVersion = null;
  let updatePending = false;
  // Nested views pushState; count how deep each history entry is so we know the first screen.
  const depth = () => (history.state && history.state._depth) || 0;
  const push = history.pushState.bind(history), replace = history.replaceState.bind(history);
  history.pushState = (st, ...rest) => push({ ...(st || {}), _depth: depth() + 1 }, ...rest);
  history.replaceState = (st, ...rest) => replace({ ...(st || {}), _depth: depth() }, ...rest);
  const atTopView = () => depth() === 0 && !(document.activeElement && /INPUT|TEXTAREA/.test(document.activeElement.tagName));
  async function deployVersion() {
    try {
      const res = await fetch("/api/version", { cache: "no-store" });
      return res.ok ? (await res.json()).version : null;
    } catch { return null; }
  }
  async function checkForUpdate() {
    if (document.visibilityState !== "visible" || !loadedVersion) return;
    const v = await deployVersion();
    if (v && v !== loadedVersion) {
      updatePending = true;
      if (atTopView()) location.reload();
    }
  }
  deployVersion().then((v) => { loadedVersion = v; });
  document.addEventListener("visibilitychange", checkForUpdate);
  window.addEventListener("focus", checkForUpdate);
  // The glasses may wake an app without telling it: check on the first input after a quiet minute too.
  let lastInput = Date.now();
  document.addEventListener("keydown", () => {
    const quiet = Date.now() - lastInput;
    lastInput = Date.now();
    if (quiet > 60_000) checkForUpdate();
  }, true);
  window.addEventListener("pageshow", (e) => { if (e.persisted) checkForUpdate(); });
  window.addEventListener("popstate", () => { if (updatePending) setTimeout(() => { if (atTopView()) location.reload(); }, 0); });

  window.Glasses = {
    onBack(fn) { backHandler = fn; },
    onEdge(fn) { edgeHandler = fn; },
    focusFirst,
    focus,
    cameFromThisSite,
  };

  document.addEventListener("DOMContentLoaded", () => setTimeout(focusFirst, 0));
})();
