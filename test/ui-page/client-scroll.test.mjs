import assert from "node:assert/strict";
import test from "node:test";

import { renderPage } from "../../src/ui/page/index.mjs";
import { bootPage } from "./fake-boot.mjs";

const STATUS = {
  state: "unlocked",
  sites: [],
  host: "h",
  title: "t",
  taps: 0,
  agent: "open",
  expiresAt: null,
};

/**
 * @param {Record<string, unknown>} routes
 * @returns {Promise<import("./fake-boot.mjs").BootResult>}
 */
async function boot(routes = {}) {
  const b = await bootPage({
    html: renderPage({
      locale: "en",
      siteLabels: { github: "GitHub" },
      doneRedirect: null,
      nonce: "ab12cd34",
    }),
    routes: {
      mode: { enrolled: true, passkey: null },
      status: STATUS,
      frame: { body: "jpeg" },
      ...routes,
    },
  });
  // the picture is drawn 300 x 600 at (0, 100); the remote viewport is 430 x 860
  b.el("f").rect = { left: 0, top: 100, right: 300, bottom: 700, width: 300, height: 600 };
  return b;
}

/**
 * @param {import("./fake-boot.mjs").BootResult} b
 * @returns {{ dy: number, x: number, y: number }[]}
 */
function scrollPosts(b) {
  return b.calls
    .filter((c) => c.path === "scroll" && c.init?.method === "POST")
    .map((c) => JSON.parse(String(c.init?.body)));
}

const sleep = (/** @type {number} */ ms) => new Promise((r) => setTimeout(r, ms));
const touch = (/** @type {number} */ y, /** @type {number} */ x = 100) => ({
  type: "t",
  touches: [{ clientX: x, clientY: y }],
  changedTouches: [{ clientX: x, clientY: y }],
});

test("a drag shows at once (the picture follows the finger) and posts the finger position", async () => {
  const b = await boot({ scroll: { ok: 1 } });
  const img = b.el("f");
  img.dispatch("touchstart", touch(600));
  img.dispatch("touchmove", touch(500));
  assert.equal(img.style.transform, "translateY(-100px)", "no round trip before the picture moves");
  await b.settle();
  // finger up 100 displayed px = page down 100 * 860 / 600 remote px, under the finger (x 100 -> 143, y 500 -> 573)
  assert.deepEqual(scrollPosts(b), [{ dy: 143, x: 143, y: 573 }]);
});

test("only one scroll is in flight: the distance accumulates meanwhile and goes out as one step", async () => {
  /** @type {() => void} */
  let release = () => {};
  const held = new Promise((resolve) => {
    release = () => resolve({ ok: 1 });
  });
  const b = await boot({ scroll: () => held });
  const img = b.el("f");
  img.dispatch("touchstart", touch(600));
  img.dispatch("touchmove", touch(560));
  await sleep(160); // past the 140 ms throttle: a second post would be due, but the first is still out
  img.dispatch("touchmove", touch(520));
  await sleep(160);
  img.dispatch("touchmove", touch(480));
  await b.settle();
  assert.equal(scrollPosts(b).length, 1, "the first post is still waiting for the gate");
  release();
  await b.settle();
  img.dispatch("touchend", touch(480));
  await b.settle();
  const posts = scrollPosts(b);
  assert.equal(posts.length, 2, "release sends what accumulated, once");
  // 3 moves of 40 displayed px = 120 * 860 / 600 = 172 remote px in total
  assert.equal(posts[0].dy + posts[1].dy, 172);
});

test("the dragged offset is kept until a frame requested after the scroll arrives", async () => {
  /** @type {() => void} */
  let release = () => {};
  const held = new Promise((resolve) => {
    release = () => resolve({ ok: 1 });
  });
  const b = await boot({ scroll: () => held });
  const img = b.el("f");
  img.dispatch("touchstart", touch(600));
  img.dispatch("touchmove", touch(500));
  img.dispatch("touchend", touch(500));
  await b.settle();
  assert.equal(img.style.transform, "translateY(-100px)");
  img.dispatch("load", { type: "load" }); // a frame that was requested before the gate answered
  assert.equal(img.style.transform, "translateY(-100px)", "stale frame: the offset stays");
  release();
  await b.settle();
  await sleep(5);
  b.flushTimers(); // the burst asks for a new frame now
  await b.settle();
  img.dispatch("load", { type: "load" });
  assert.equal(img.style.transform, "", "fresh frame: the picture is the page again");
});

test("a fast flick coasts: more scroll steps after the finger lifted, in the flick direction", async () => {
  const b = await boot({ scroll: { ok: 1 } });
  const img = b.el("f");
  img.dispatch("touchstart", touch(600));
  for (let i = 1; i <= 4; i++) {
    await sleep(12);
    img.dispatch("touchmove", touch(600 - i * 40)); // 40 px per 12 ms = 3 px/ms
  }
  img.dispatch("touchend", touch(440));
  await b.settle();
  const before = scrollPosts(b).length;
  b.flushTimers(); // the four coasting steps
  await b.settle();
  const coasted = scrollPosts(b)
    .slice(before)
    .filter((p) => p.dy > 0);
  assert.ok(coasted.length >= 4, `expected 4 coasting steps, got ${coasted.length}`);
  assert.ok(
    coasted.every((p) => p.dy <= 860),
    "a flick never throws more than a screen",
  );
});

test("a slow drag does not coast", async () => {
  const b = await boot({ scroll: { ok: 1 } });
  const img = b.el("f");
  img.dispatch("touchstart", touch(600));
  for (let i = 1; i <= 4; i++) {
    await sleep(60);
    img.dispatch("touchmove", touch(600 - i * 6)); // 6 px per 60 ms = 0.1 px/ms
  }
  img.dispatch("touchend", touch(576));
  await b.settle();
  const before = scrollPosts(b).length;
  b.flushTimers();
  await b.settle();
  assert.equal(scrollPosts(b).length, before);
});

test("taps 150 ms apart both go through (the 300 ms guard dropped quick consecutive taps)", async () => {
  const b = await boot({ tap: { ok: 1 } });
  const img = b.el("f");
  img.dispatch("click", { type: "click", clientX: 30, clientY: 200 });
  await sleep(150);
  img.dispatch("click", { type: "click", clientX: 60, clientY: 300 });
  await b.settle();
  assert.equal(b.calls.filter((c) => c.path === "tap" && c.init?.method === "POST").length, 2);
});

test("toolbar: a glyph and a visible label per key, the eye reflects show/hide, keyboard mode keeps the keys", async () => {
  const html = renderPage({ locale: "en", siteLabels: {}, doneRedirect: null, nonce: "ab12cd34" });
  const top = html.slice(html.indexOf('class="bar top"'), html.indexOf('id="st"'));
  for (const [act, glyph] of [
    ["back", "arrow-left"],
    ["up", "arrow-up"],
    ["down", "arrow-down"],
    ["tab", "arrow-line-right"],
    ["enter", "arrow-elbow-down-left"],
    ["del", "backspace"],
  ]) {
    const re = new RegExp(
      `data-act="${act}"[^>]*>\\s*<svg[^>]*><use href="#i-${glyph}"></use></svg><span data-i18n="bar\\.${act}">[^<]+</span>`,
    );
    assert.match(top, re, `${act} button: ${glyph} glyph + label`);
  }
  assert.match(html, /<symbol id="i-backspace" viewBox="0 0 256 256">/);

  const b = await boot();
  const eye = b.document.querySelectorAll('[data-act="showHide"]')[0];
  assert.equal(eye.getAttribute("aria-pressed"), "false");
  eye.dispatch("click", { type: "click" });
  assert.equal(eye.getAttribute("aria-pressed"), "true");
  eye.dispatch("click", { type: "click" });
  assert.equal(eye.getAttribute("aria-pressed"), "false");
  assert.equal(
    eye.getAttribute("aria-label"),
    "Show/Hide",
    "the dictionary names the icon-only button",
  );
});

test("pressing the mouse on the picture keeps focus in the text box (no layout drop between press and click)", async () => {
  const b = await boot({ tap: { ok: 1 } });
  let prevented = false;
  b.el("f").dispatch("mousedown", {
    type: "mousedown",
    preventDefault: () => {
      prevented = true;
    },
  });
  assert.equal(prevented, true);
});
