/// <reference lib="dom" />
/* global document, location */
/*
 * Phone page client script (served as /assets/page.js; PLAN §5.7, §I10).
 *
 * Plain browser JS, no build step. Runs under the UI server CSP
 * (default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data: blob:;
 * connect-src 'self'), so it contains NO inline handlers, NO eval, and never writes
 * el.style / innerHTML: dynamic text goes through textContent, dynamic layout through
 * classes + scrollTop + SVG geometry attributes, and every request is same-origin JSON
 * with the exact shapes documented in docs/api.md §3.
 *
 * The window handle comes from document.defaultView and all timers, fetch, crypto and
 * navigator are reached through it, so tests can exercise this file in Node with fakes
 * installed on globalThis.
 */
(function () {
  "use strict";

  const dv = document.defaultView;
  if (!dv) throw new Error("page needs a window");
  const W = dv;

  // ---------- dom helpers ----------

  /**
   * @param {string} id
   * @returns {HTMLElement}
   */
  function $(id) {
    const el = document.getElementById(id);
    if (!el) throw new Error("missing element #" + id);
    return el;
  }

  /**
   * @param {string} id
   * @returns {HTMLInputElement}
   */
  function input(id) {
    return /** @type {HTMLInputElement} */ ($(id));
  }

  /**
   * @param {string} id
   * @returns {HTMLButtonElement}
   */
  function btn(id) {
    return /** @type {HTMLButtonElement} */ ($(id));
  }

  /**
   * @param {string} id
   * @returns {HTMLAnchorElement}
   */
  function anchor(id) {
    return /** @type {HTMLAnchorElement} */ ($(id));
  }

  /**
   * @param {string} id
   * @returns {HTMLDetailsElement}
   */
  function details(id) {
    return /** @type {HTMLDetailsElement} */ ($(id));
  }

  // ---------- i18n ----------

  /** @type {Record<string, string>} embedded locale dictionary */
  const dict = JSON.parse($("l").textContent || "{}");

  /**
   * Look up a locale string and substitute {placeholders}.
   *
   * @param {string} key
   * @param {Record<string, string | number>} [params]
   * @returns {string}
   */
  function t(key, params) {
    let s = Object.prototype.hasOwnProperty.call(dict, key) ? dict[key] : key;
    if (params) {
      for (const k of Object.keys(params)) {
        s = s.split("{" + k + "}").join(String(params[k]));
      }
    }
    return s;
  }

  /** Re-apply the embedded dictionary to all marked static elements. */
  function applyI18n() {
    for (const el of document.querySelectorAll("[data-i18n]")) {
      el.textContent = t(String(el.getAttribute("data-i18n")));
    }
    for (const el of document.querySelectorAll("[data-i18n-ph]")) {
      el.setAttribute("placeholder", t(String(el.getAttribute("data-i18n-ph"))));
    }
    for (const el of document.querySelectorAll("[data-i18n-alt]")) {
      el.setAttribute("alt", t(String(el.getAttribute("data-i18n-alt"))));
    }
    for (const el of document.querySelectorAll("[data-i18n-label]")) {
      el.setAttribute("aria-label", t(String(el.getAttribute("data-i18n-label"))));
    }
  }

  const img = /** @type {HTMLImageElement} */ ($("f"));
  const tin = input("t");
  const wrap = $("wrap");
  const dots = $("dots");
  const gp = input("gp");

  let vw = 430;
  let vh = 860;
  let unlocked = false;
  /** @type {string | null} */
  let gmode = null;
  let expAt = 0;
  let finished = false;
  /** @type {{ credentialId: string, rpId: string, prfSalt: string } | null} */
  let pkMode = null;
  let lastT = 0;
  let tapY = 0.3;
  let sbKey = "";
  // Scroll feedback. The page answers after a round trip plus a screenshot, so the picture is dragged
  // under the finger at once (a transform, which the CSP does not restrict: it is CSSOM, not inline
  // style) and put back when a frame taken AFTER the scroll has arrived.
  let shift = 0; // displayed px the picture is ahead of the page
  let dragging = false;
  let coastUntil = 0;
  let scrollsOut = 0; // scroll posts not answered yet
  let lastScrollDone = 0;
  let reqAt = 0; // when the frame now on screen was requested
  let framing = false;
  let framePending = false;

  // ---------- requests ----------

  /**
   * POST a JSON route to the UI server (same origin).
   *
   * @param {string} path
   * @param {Record<string, unknown>} [body]
   * @returns {Promise<Response | null>} null on network failure
   */
  async function post(path, body) {
    try {
      return await W.fetch(path, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body || {}),
      });
    } catch {
      return null; // network failure: the caller reports a generic error
    } finally {
      burst();
    }
  }

  /** The page needs a moment to repaint after an input: look again soon, then again once it settled. */
  function burst() {
    for (const ms of [120, 380, 900]) W.setTimeout(tick1, ms);
  }

  /** Refresh the streamed frame (GET frame, viewport size in x-vw/x-vh headers). One at a time. */
  async function tick1() {
    if (finished || dragging) return;
    if (framing) {
      framePending = true;
      return;
    }
    framing = true;
    reqAt = Date.now();
    try {
      const r = await W.fetch("frame?t=" + Date.now()).catch(() => null);
      if (!r || !r.ok) return;
      const hd = r.headers;
      if (!hd) return;
      vw = Number(hd.get("x-vw")) || 430;
      vh = Number(hd.get("x-vh")) || 860;
      try {
        const u = W.URL.createObjectURL(await r.blob());
        const old = img.src;
        img.src = u;
        if (old && old.startsWith("blob:")) W.URL.revokeObjectURL(old);
      } catch {
        /* frame refresh must never break the page */
      }
    } finally {
      framing = false;
      if (framePending) {
        framePending = false;
        W.setTimeout(tick1, 60);
      }
    }
  }

  /**
   * @param {number} px displayed px the picture is moved ahead of the page ("" when 0)
   */
  function setShift(px) {
    shift = Math.round(Math.max(-400, Math.min(400, px)));
    img.style.transform = shift ? "translateY(" + shift + "px)" : "";
  }

  /** A frame has loaded: drop the drag offset only if that frame was requested after the last scroll. */
  function settleShift() {
    if (dragging || scrollsOut > 0 || Date.now() < coastUntil || reqAt < lastScrollDone) return;
    if (shift) setShift(0);
  }

  // ---------- keyboard-aware layout ----------

  /** In keyboard mode, scroll the area around the tapped spot into view. */
  function zoomFrame() {
    if (!document.body.classList.contains("kb")) {
      wrap.scrollTop = 0;
      return;
    }
    const ih = img.getBoundingClientRect().height;
    const wh = wrap.clientHeight;
    const max = Math.max(ih - wh, 0);
    wrap.scrollTop = Math.min(Math.max(tapY * ih - wh / 2, 0), max);
  }

  tin.addEventListener("focus", () => {
    document.body.classList.add("kb");
    zoomFrame();
    W.setTimeout(zoomFrame, 350);
  });
  tin.addEventListener("blur", () => {
    document.body.classList.remove("kb");
    zoomFrame();
  });
  img.addEventListener("load", () => {
    settleShift();
    zoomFrame();
  });
  W.addEventListener("resize", zoomFrame);
  if (W.visualViewport) W.visualViewport.addEventListener("resize", zoomFrame);

  // ---------- tap / scroll gestures on the frame ----------

  const SVG_NS = "http://www.w3.org/2000/svg";

  /**
   * Show a brief tap marker (SVG circle, attributes only - never style/innerHTML).
   *
   * @param {number} cx
   * @param {number} cy
   */
  function dot(cx, cy) {
    const b = wrap.getBoundingClientRect();
    const c = document.createElementNS(SVG_NS, "circle");
    c.setAttribute("class", "dotc");
    c.setAttribute("cx", String(cx - b.left));
    c.setAttribute("cy", String(cy - b.top));
    c.setAttribute("r", "13");
    dots.appendChild(c);
    W.setTimeout(() => c.remove(), 600);
  }

  /**
   * @param {string} m status line text (textContent only)
   */
  function say(m) {
    $("st").textContent = m;
  }

  /**
   * @param {string} m gate message text (textContent only)
   */
  function gm(m) {
    $("gm").textContent = m;
  }

  /**
   * Send a tap at client coordinates, mapped into the frame's viewport size.
   *
   * @param {number} cx
   * @param {number} cy
   */
  async function tapAt(cx, cy) {
    const now = Date.now();
    if (now - lastT < 120) return;
    lastT = now;
    const r = img.getBoundingClientRect();
    if (cy < r.top || cy > r.bottom || cx < r.left || cx > r.right) return;
    const x = ((cx - r.left) / r.width) * vw;
    const y = ((cy - r.top) / r.height) * vh;
    tapY = y / vh;
    dot(cx, cy);
    try {
      tin.focus();
    } catch {
      /* keep the gesture: focusing the text box is best effort */
    }
    const res = await post("tap", { x: Math.round(x), y: Math.round(y) });
    say(
      res && res.ok
        ? t("st.tapSent", { x: Math.round(x), y: Math.round(y) })
        : t("st.error", { s: res ? res.status : "network" }),
    );
    if (res && res.ok) {
      W.setTimeout(() => {
        try {
          tin.focus();
        } catch {
          /* best effort */
        }
      }, 400);
    }
  }

  /** @type {{ x: number, y: number } | null} */
  let ts = null;
  let moved = false;
  let lastY = 0;
  let pend = 0;
  let sct = 0;
  /** @type {{ t: number, y: number }[]} */
  let samples = [];

  /**
   * A client point on the picture as a position in the remote viewport, clamped into it.
   *
   * @param {number} cx
   * @param {number} cy
   * @returns {{ x: number, y: number }}
   */
  function remoteAt(cx, cy) {
    const r = img.getBoundingClientRect();
    const x = ((cx - r.left) / (r.width || 1)) * vw;
    const y = ((cy - r.top) / (r.height || 1)) * vh;
    return {
      x: Math.round(Math.max(0, Math.min(vw - 1, x))),
      y: Math.round(Math.max(0, Math.min(vh - 1, y))),
    };
  }

  /**
   * Scroll the remote page; the pointer goes under the finger first.
   *
   * @param {number} dy remote px, positive = down
   * @param {{ x: number, y: number }} at
   */
  async function sendScroll(dy, at) {
    scrollsOut += 1;
    try {
      await post("scroll", { dy: Math.round(dy), x: at.x, y: at.y });
    } finally {
      scrollsOut -= 1;
      lastScrollDone = Date.now();
    }
  }

  /**
   * A flick keeps the page moving after the finger lifts: the release speed carries it a little
   * further, in four decaying steps.
   *
   * @param {{ x: number, y: number }} at
   */
  function coast(at) {
    const last = samples[samples.length - 1];
    const first = samples.find((sm) => last && last.t - sm.t <= 100);
    samples = [];
    if (!last || !first || last.t === first.t || Date.now() - last.t > 80) return;
    const v = (last.y - first.y) / (last.t - first.t); // displayed px/ms, positive = finger moving down
    if (Math.abs(v) < 0.4) return;
    const r = img.getBoundingClientRect();
    const total = Math.max(-vh, Math.min(vh, ((-v * 200) / (r.height || 1)) * vh));
    coastUntil = Date.now() + 700;
    [0.4, 0.3, 0.2, 0.1].forEach((w, i) => {
      W.setTimeout(() => {
        const step = total * w;
        setShift(shift - (step * r.height) / vh);
        sendScroll(step, at);
      }, i * 90);
    });
  }

  img.addEventListener(
    "touchstart",
    (e) => {
      const touch = e.touches[0];
      ts = { x: touch.clientX, y: touch.clientY };
      lastY = touch.clientY;
      moved = false;
      pend = 0;
      samples = [];
    },
    { passive: true },
  );

  img.addEventListener(
    "touchmove",
    (e) => {
      if (!ts) return;
      e.preventDefault();
      const touch = e.touches[0];
      if (!moved && Math.hypot(touch.clientX - ts.x, touch.clientY - ts.y) > 10) {
        moved = true;
        dragging = true;
      }
      if (!moved) return;
      const r = img.getBoundingClientRect();
      const d = touch.clientY - lastY; // finger down = the picture follows it down = page scrolls up
      lastY = touch.clientY;
      setShift(shift + d);
      pend -= (d / (r.height || 1)) * vh;
      const now = Date.now();
      samples.push({ t: now, y: touch.clientY });
      if (samples.length > 8) samples.shift();
      if (now - sct > 140 && Math.abs(pend) > 5 && scrollsOut === 0) {
        sct = now;
        const dy = pend;
        pend = 0;
        sendScroll(dy, remoteAt(touch.clientX, touch.clientY));
        lastT = now;
        say(t("st.scrolling"));
      }
    },
    { passive: false },
  );

  img.addEventListener(
    "touchend",
    (e) => {
      const touch = e.changedTouches[0];
      e.preventDefault();
      if (!touch || !ts) return;
      const was = moved;
      ts = null;
      if (was) {
        const at = remoteAt(touch.clientX, touch.clientY);
        if (Math.abs(pend) > 1) sendScroll(pend, at);
        pend = 0;
        dragging = false;
        coast(at);
        burst();
        return;
      }
      tapAt(touch.clientX, touch.clientY);
    },
    { passive: false },
  );

  img.addEventListener("touchcancel", () => {
    ts = null;
    moved = false;
    dragging = false;
    burst();
  });

  // A mouse press on the picture would move focus off the text box: the keyboard layout would drop
  // between press and click and the click would be mapped onto a different layout than the one aimed at.
  img.addEventListener("mousedown", (e) => e.preventDefault());
  img.addEventListener("click", (e) => tapAt(e.clientX, e.clientY));

  // ---------- controls ----------

  /**
   * @param {string} s site id
   */
  function go(s) {
    post("goto", { site: s });
  }

  /**
   * @param {number} d
   */
  function sc(d) {
    post("scroll", { dy: d });
  }

  /**
   * @param {string} k key name
   */
  function key(k) {
    post("key", { key: k });
  }

  /**
   * Send the text box contents (optionally with Enter).
   *
   * @param {boolean} en
   */
  async function snd(en) {
    const v = tin.value;
    if (!v) return;
    await post("type", { text: v, enter: en });
    tin.value = "";
    say(t("st.sent"));
  }

  const doneRedirect = document.documentElement.dataset.doneRedirect || "";
  const hasWebAuthn = Boolean(W.navigator.credentials);

  /** Press Done: save the vault, show the saved view, optionally follow doneRedirect. */
  async function done() {
    const r = await post("done", {});
    if (!(r && r.ok)) {
      say(t("st.notSaved"));
      return;
    }
    finished = true;
    $("app").hidden = true;
    $("fin").hidden = false;
    finPaint();
    if (doneRedirect) {
      W.setTimeout(() => {
        location.href = doneRedirect;
      }, 400);
    }
  }

  /** Paint the post-Done text (expiry time included when known). */
  function finPaint() {
    const m = expAt
      ? new Date(expAt).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" })
      : "";
    $("finp").textContent = t("fin.body", { until: m ? t("fin.until", { t: m }) : "" });
  }

  function backToBrowser() {
    finished = false;
    $("fin").hidden = true;
    $("app").hidden = false;
    tick1();
  }

  async function manual() {
    await post("login", {});
    say(t("st.manual"));
  }

  async function lockNow() {
    say(t("st.locking"));
    await post("lock", {});
  }

  // passphrase fields: no spaces, no space key
  for (const id of ["gp", "gp2"]) {
    const el = input(id);
    el.addEventListener("keydown", (ev) => {
      if (ev.key === " " || ev.code === "Space") ev.preventDefault();
    });
    el.addEventListener("input", () => {
      const v = el.value
        .split("")
        .filter((c) => c.trim() !== "")
        .join("");
      if (v !== el.value) el.value = v;
    });
  }

  // ---------- gate (unlock / enroll) ----------

  /** Fetch mode (+ enroll secret when not enrolled) and paint the gate. */
  async function setupGate() {
    const hn = String(location.hostname);
    const h1 = hn.split(".")[0];
    $("host").textContent = isNaN(+h1) ? h1 : hn;
    gm("");
    input("gc").value = "";
    input("gp").value = "";
    input("gp2").value = "";
    try {
      const m = await (await W.fetch("mode")).json();
      pkMode = m.passkey || null;
      // passkey controls only make sense when the browser has WebAuthn
      btn("pk").hidden = !pkMode || !hasWebAuthn;
      btn("pka").hidden = !(m.enrolled && !pkMode) || !hasWebAuthn;
      btn("pkr").hidden = !pkMode || !hasWebAuthn;
      details("fb").className = pkMode ? "" : "nosum";
      details("fb").open = !pkMode;
      btn("gb").className = pkMode ? "" : "pri";
      if (m.enrolled) {
        gmode = "unlock";
        $("gh").textContent = t("gate.titleUnlock");
        $("gsub").textContent = pkMode ? t("gate.subUnlockPasskey") : t("gate.subUnlockCode");
        $("en").hidden = true;
        $("gp2w").hidden = true;
        $("gs").hidden = false;
        siteCount();
        gp.autocomplete = "current-password";
        btn("gb").textContent = t("gate.submitUnlock");
      } else {
        const e = await (await W.fetch("enroll")).json();
        gmode = "enroll";
        $("gh").textContent = t("gate.titleSetup");
        $("gsub").textContent = t("gate.subSetup");
        $("gs").hidden = true;
        $("sec").textContent = e.secret;
        if (String(e.uri).indexOf("otpauth://") === 0) anchor("uri").href = e.uri;
        $("en").hidden = false;
        $("gp2w").hidden = false;
        gp.autocomplete = "new-password";
        btn("gb").textContent = t("gate.submitSetup");
      }
    } catch {
      gmode = null;
      $("gh").textContent = t("gate.titleError");
      $("gsub").textContent = "";
    }
  }

  /** Copy the enrollment secret to the clipboard. */
  function cp() {
    try {
      void W.navigator.clipboard.writeText($("sec").textContent || "");
      gm(t("msg.copied"));
    } catch {
      gm(t("msg.copyManual"));
    }
  }

  /** Submit the code + passphrase form (unlock or enroll, per mode). */
  async function gsend() {
    const code = input("gc").value.trim();
    const pw = input("gp").value;
    const pw2 = input("gp2").value;
    const sites = selSites();
    if (!/^[0-9]{6}$/.test(code) || !pw) {
      gm(t("msg.needCodePass"));
      return;
    }
    if (gmode !== "enroll" && !sites.length) {
      gm(t("msg.needSite"));
      return;
    }
    const gb = btn("gb");
    gb.disabled = true;
    gm(t("gate.submitLoading"));
    try {
      const body =
        gmode === "enroll"
          ? { code, passphrase: pw, passphrase2: pw2 }
          : { code, passphrase: pw, sites };
      const r = await W.fetch(gmode === "enroll" ? "enroll" : "unlock", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      input("gp").value = "";
      input("gp2").value = "";
      input("gc").value = "";
      if (r.ok) {
        if (gmode === "enroll") {
          await setupGate();
          gm(t("msg.saved"));
        } else {
          gm("");
          poll();
        }
      } else if (r.status === 400) gm(t("msg.weak"));
      else gm(t("msg.refused"));
    } catch {
      gm(t("msg.unreachable"));
    }
    gb.disabled = false;
  }

  // ---------- site selection ----------

  /**
   * @returns {HTMLInputElement[]} the site checkboxes
   */
  function boxes() {
    return Array.from($("gs").querySelectorAll("input[type=checkbox]")).map(
      (el) => /** @type {HTMLInputElement} */ (el),
    );
  }

  /** Live count in the collapsed sites summary. */
  function siteCount() {
    const b = boxes();
    const n = b.filter((x) => x.checked).length;
    $("gcnt").textContent =
      n && n === b.length
        ? t("sites.countAll", { n })
        : n
          ? t("sites.countSome", { n, m: b.length })
          : t("sites.countNone");
  }

  /**
   * @returns {string[]} selected site ids
   */
  function selSites() {
    return boxes()
      .filter((b) => b.checked)
      .map((b) => b.value);
  }

  /**
   * Visible label of a site row (read from the rendered DOM, never from markup).
   *
   * @param {HTMLInputElement} box
   * @returns {string}
   */
  function labelOf(box) {
    const row = box.parentElement;
    const nm = row ? row.querySelector(".nm") : null;
    return nm && nm.textContent ? nm.textContent : box.value;
  }

  $("gs").addEventListener("change", siteCount);
  for (const b of boxes()) {
    b.addEventListener("change", () => {
      if (!selSites().length) {
        b.checked = true;
        gm(t("msg.siteKept"));
      }
    });
  }

  // ---------- passkey (PRF) ----------

  /**
   * @param {ArrayBuffer | Uint8Array} b
   * @returns {string} base64
   */
  const b64e = (b) => {
    let s = "";
    const a = new Uint8Array(b);
    for (let i = 0; i < a.length; i++) s += String.fromCharCode(a[i]);
    return btoa(s);
  };

  /**
   * @param {string} s base64
   * @returns {Uint8Array<ArrayBuffer>}
   */
  const b64d = (s) => {
    const txt = atob(s);
    const a = new Uint8Array(txt.length);
    for (let i = 0; i < txt.length; i++) a[i] = txt.charCodeAt(i);
    return a;
  };

  /**
   * Extract the PRF output of a credential, if the authenticator returned one.
   *
   * @param {PublicKeyCredential} cred
   * @returns {Uint8Array<ArrayBuffer> | null}
   */
  function prfOf(cred) {
    try {
      const r = cred.getClientExtensionResults ? cred.getClientExtensionResults() : {};
      const p = r && r.prf && r.prf.results && r.prf.results.first;
      return p ? new Uint8Array(/** @type {ArrayBuffer} */ (p)) : null;
    } catch {
      return null;
    }
  }

  /**
   * base64url -> bytes (the credential id is stored base64url in `passkey.enc`).
   *
   * @param {string} s
   * @returns {Uint8Array<ArrayBuffer>}
   */
  const b64dUrl = (s) => {
    const b64 = String(s).split("-").join("+").split("_").join("/");
    return b64d(b64 + "===".slice((b64.length + 3) % 4));
  };

  /** Unlock with the registered passkey (PRF -> passkey-unlock). */
  async function pkUnlock() {
    if (!pkMode) {
      gm(t("msg.noPasskey"));
      return;
    }
    gm(t("msg.waiting"));
    btn("pk").disabled = true;
    try {
      const salt = b64d(pkMode.prfSalt);
      // allowCredentials: only the ONE passkey enrolled for this rpId may answer. Without it every passkey the
      // provider holds for this host is offered (an older enrollment for the same rpId included), and a stale
      // pick unwraps nothing: a wrong PRF is a failed unlock, and three of those start a 15-minute lockout.
      /** @type {PublicKeyCredentialDescriptor[]} */
      const allowed = pkMode.credentialId
        ? [{ type: /** @type {const} */ ("public-key"), id: b64dUrl(pkMode.credentialId) }]
        : [];
      const get = /** @type {PublicKeyCredential | null} */ (
        await W.navigator.credentials.get({
          publicKey: {
            challenge: W.crypto.getRandomValues(new Uint8Array(32)),
            rpId: pkMode.rpId,
            timeout: 60000,
            userVerification: "required",
            ...(allowed.length ? { allowCredentials: allowed } : {}),
            extensions: { prf: { eval: { first: salt } } },
          },
        })
      );
      if (!get) {
        gm(t("msg.pkFailed", { e: "no credential" }));
        btn("pk").disabled = false;
        return;
      }
      const prf = prfOf(get);
      if (!prf) {
        gm(t("msg.noPrf"));
        btn("pk").disabled = false;
        return;
      }
      const r = await W.fetch("passkey-unlock", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          prfOutput: b64e(prf),
          sites: selSites(),
          counter: Number(
            /** @type {{ signCount: number }} */ (/** @type {unknown} */ (get.response)).signCount,
          ),
        }),
      });
      btn("pk").disabled = false;
      if (r.ok) {
        gm("");
        poll();
      } else if (r.status === 403) gm(t("msg.refusedPasskey"));
      else gm(t("msg.unlockStatus", { s: r.status }));
    } catch (e) {
      btn("pk").disabled = false;
      const ex = /** @type {Error | null} */ (e);
      gm(
        ex && ex.name === "NotAllowedError"
          ? t("msg.cancelled")
          : t("msg.pkFailed", { e: (ex && ex.name) || "error" }) +
              " " +
              String((ex && ex.message) || "").slice(0, 120),
      );
    }
  }

  /** Enroll a passkey: requires the code + passphrase once (server side). */
  async function pkAdd() {
    const code = input("gc").value.trim();
    const pw = input("gp").value;
    if (!/^[0-9]{6}$/.test(code) || !pw) {
      gm(t("msg.needCodePassFirst"));
      return;
    }
    gm(t("msg.waiting"));
    btn("pka").disabled = true;
    try {
      const salt = W.crypto.getRandomValues(new Uint8Array(32));
      const cred = /** @type {PublicKeyCredential | null} */ (
        await W.navigator.credentials.create({
          publicKey: {
            challenge: W.crypto.getRandomValues(new Uint8Array(32)),
            rp: { id: location.hostname, name: "tapin" },
            user: {
              id: new TextEncoder().encode("tapin-vault-passkey-v1"),
              name: "vault",
              displayName: "Vault",
            },
            pubKeyCredParams: [
              { type: "public-key", alg: -7 },
              { type: "public-key", alg: -257 },
            ],
            authenticatorSelection: { residentKey: "preferred", userVerification: "required" },
            timeout: 60000,
            extensions: { prf: { eval: { first: salt } } },
          },
        })
      );
      if (!cred) {
        gm(t("msg.pkSetupFailed", { e: "no credential" }));
        btn("pka").disabled = false;
        return;
      }
      const prf = prfOf(cred);
      if (!prf) {
        gm(t("msg.noPrfSupport"));
        btn("pka").disabled = false;
        return;
      }
      const id = b64e(new Uint8Array(/** @type {ArrayBuffer} */ (cred.rawId)))
        .split("+")
        .join("-")
        .split("/")
        .join("_")
        .split("=")
        .join("");
      const r = await W.fetch("passkey-add", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          code,
          passphrase: pw,
          credentialId: id,
          prfOutput: b64e(prf),
          prfSalt: b64e(salt),
          rpId: location.hostname,
        }),
      });
      btn("pka").disabled = false;
      if (r.ok) {
        input("gp").value = "";
        input("gc").value = "";
        gm(t("msg.pkSetupDone"));
        await setupGate();
      } else gm(r.status === 400 ? t("msg.weak") : t("msg.refused"));
    } catch (e) {
      btn("pka").disabled = false;
      const ex = /** @type {Error | null} */ (e);
      gm(
        ex && ex.name === "NotAllowedError"
          ? t("msg.cancelled")
          : t("msg.pkSetupFailed", { e: (ex && ex.name) || "error" }),
      );
    }
  }

  /** Remove the registered passkey (code + passphrase). */
  async function pkRemove() {
    const code = input("gc").value.trim();
    const pw = input("gp").value;
    if (!/^[0-9]{6}$/.test(code) || !pw) {
      gm(t("msg.needCodePassFirst"));
      return;
    }
    try {
      const r = await W.fetch("passkey-remove", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ code, passphrase: pw }),
      });
      if (r.ok) {
        input("gp").value = "";
        input("gc").value = "";
        gm(t("msg.pkRemoved"));
        await setupGate();
      } else gm(t("msg.refused"));
    } catch {
      gm(t("msg.unreachable"));
    }
  }

  // ---------- status / view switching ----------

  /**
   * Paint one site button per selected site of this unlock window.
   *
   * @param {unknown} list status.sites
   */
  function paintSites(list) {
    const all = boxes();
    const ks = (Array.isArray(list) ? list : []).filter((k) => all.some((b) => b.value === k));
    const key = ks.join(",");
    if (key === sbKey) return;
    sbKey = key;
    const sb = $("sb");
    sb.textContent = "";
    for (const k of ks) {
      const b = document.createElement("button");
      b.type = "button";
      const box = all.find((x) => x.value === k);
      b.textContent = box ? labelOf(box) : String(k);
      b.addEventListener("click", () => go(k));
      sb.appendChild(b);
    }
  }

  /**
   * @param {boolean} u
   */
  function setUnlocked(u) {
    if (u === unlocked) return;
    unlocked = u;
    if (!u) {
      finished = false;
      $("fin").hidden = true;
    }
    $("app").hidden = !u;
    $("gate").hidden = u;
    if (u) tick1();
    else setupGate();
  }

  /** Poll status; switch views and paint the status line. */
  async function poll() {
    try {
      const r = await (await W.fetch("status")).json();
      setUnlocked(r.state === "unlocked");
      paintSites(r.state === "unlocked" ? r.sites : []);
      expAt = r.expiresAt ? Date.parse(r.expiresAt) : 0;
      if (finished) finPaint();
      if (unlocked && Date.now() - lastT >= 4000) {
        const m = expAt ? Math.max(0, Math.ceil((expAt - Date.now()) / 60000)) : 0;
        say(
          t("st.line", {
            host: r.host,
            title: r.title,
            signedIn: r.loggedIn ? t("st.signedIn") : "",
            taps: r.taps,
            agent: r.agent === "open" ? t("st.agentOpen") : t("st.agentLocked"),
            exp: expAt ? t("st.exp", { m }) : "",
          }),
        );
      }
    } catch {
      if (unlocked) say(t("st.unreachable"));
    }
  }

  // ---------- wiring ----------

  /** @type {Record<string, (el?: Element) => void>} */
  const ACTS = {
    back: () => post("back", {}),
    up: () => sc(-420),
    down: () => sc(420),
    tab: () => key("Tab"),
    enter: () => key("Enter"),
    del: () => key("Backspace"),
    send: () => snd(false),
    sendEnter: () => snd(true),
    showHide: (el) => {
      const show = tin.type === "password";
      tin.type = show ? "text" : "password";
      if (el) el.setAttribute("aria-pressed", String(show));
    },
    done: () => done(),
    manual: () => manual(),
    lock: () => lockNow(),
  };

  for (const el of document.querySelectorAll("[data-act]")) {
    el.addEventListener("click", () => {
      const fn = ACTS[String(el.getAttribute("data-act"))];
      if (fn) fn(el);
    });
  }
  btn("cp").addEventListener("click", cp);
  btn("pk").addEventListener("click", pkUnlock);
  btn("pka").addEventListener("click", pkAdd);
  btn("pkr").addEventListener("click", pkRemove);
  btn("gb").addEventListener("click", gsend);
  btn("finBack").addEventListener("click", backToBrowser);
  btn("finLock").addEventListener("click", lockNow);

  // ---------- boot ----------

  applyI18n();
  $("gate").hidden = false;
  setupGate();
  poll();
  W.setInterval(poll, 3000);
  W.setInterval(() => {
    if (unlocked && !finished) tick1();
  }, 700);
})();
