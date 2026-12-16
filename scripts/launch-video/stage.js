// The stage's own moves: where the camera looks, where the pointer goes, what the caption says.
// The scenes (scenes.mjs) call these through the browser's debugging port.
(() => {
  let BASE = 1.3; // the app's 1280 x 680 window, drawn 1664 x 884
  const APP = { w: 1280, h: 680 };
  const WIN = { x: 128, y: 30, w: 1664, h: 884 };
  const $ = (id) => document.getElementById(id);
  const app = $("app");
  const zoomEl = $("zoom");
  const cursor = $("cursor");
  const ringEl = $("ring");
  const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
  const view = { s: BASE, tx: 0, ty: 0 };
  const pointer = { x: 640, y: 760 };
  const doc = () => app.contentDocument;
  const clean = (text) => (text ?? "").replace(/\s+/g, " ").trim();
  const visible = (el) => {
    const r = el.getBoundingClientRect();
    if (r.width < 1 || r.height < 1) return false;
    const style = el.ownerDocument.defaultView.getComputedStyle(el);
    return style.visibility !== "hidden" && style.display !== "none";
  };

  /**
   * Finds one element of the app. A spec is a CSS selector, or `text=Words` (the smallest
   * element that reads exactly so), `text*=Words` (that holds them), and either may follow a
   * selector and ` >> ` to look inside it. `@2` at the end picks the third match.
   */
  function findAll(spec, root = doc()) {
    const nth = /@(\d+)$/.exec(spec);
    if (nth) spec = spec.slice(0, nth.index);
    const parts = spec.split(" >> ");
    let roots = [root];
    for (const part of parts) {
      const next = [];
      for (const one of roots) {
        const text = /^text(\*?)=(.*)$/s.exec(part);
        if (!text) {
          next.push(...one.querySelectorAll(part));
          continue;
        }
        const wanted = clean(text[2]);
        const fits = (el) => (text[1] ? clean(el.textContent).includes(wanted) : clean(el.textContent) === wanted);
        const all = [...(one.nodeType === 1 ? [one] : []), ...one.querySelectorAll("*")].filter((el) => fits(el) && visible(el));
        // The smallest that fit: none of their children fits too.
        next.push(...all.filter((el) => ![...el.children].some((child) => fits(child) && visible(child))));
      }
      roots = next;
    }
    const found = roots.filter(visible);
    return nth ? found.slice(Number(nth[1]), Number(nth[1]) + 1) : found;
  }
  function find(spec) {
    if (typeof spec !== "string") return spec;
    const [first] = findAll(spec);
    if (!first) throw new Error(`nothing on the page fits: ${spec}`);
    return first;
  }
  const has = (spec) => findAll(spec).length > 0;
  async function waitFor(spec, ms = 15000) {
    const until = Date.now() + ms;
    while (Date.now() < until) {
      if (has(spec)) return true;
      await sleep(60);
    }
    throw new Error(`waited ${ms} ms and nothing fits: ${spec}`);
  }
  async function waitGone(spec, ms = 15000) {
    const until = Date.now() + ms;
    while (Date.now() < until) {
      if (!has(spec)) return true;
      await sleep(60);
    }
    throw new Error(`waited ${ms} ms and it is still there: ${spec}`);
  }
  /** An element's box in the app's own pixels. */
  function box(spec) {
    if (Array.isArray(spec)) {
      // Several elements: the box that holds them all.
      const all = spec.map(box);
      const x = Math.min(...all.map((b) => b.x));
      const y = Math.min(...all.map((b) => b.y));
      return { x, y, w: Math.max(...all.map((b) => b.x + b.w)) - x, h: Math.max(...all.map((b) => b.y + b.h)) - y };
    }
    const r = find(spec).getBoundingClientRect();
    return { x: r.left, y: r.top, w: r.width, h: r.height };
  }
  /** A point of the app in the screen's pixels, under the camera as it is now. */
  const toScreen = (x, y) => ({ x: WIN.x + view.tx + x * view.s, y: WIN.y + view.ty + y * view.s });

  // The camera.
  function place(z, cx, cy) {
    const s = BASE * z;
    const clamp = (value, low) => Math.min(0, Math.max(low, value));
    return { s, tx: clamp(WIN.w / 2 - cx * s, WIN.w - APP.w * s), ty: clamp(WIN.h / 2 - cy * s, WIN.h - APP.h * s) };
  }
  /**
   * Looks at an element (or the whole window, with null). `z` is how close; without it the
   * camera comes as close as shows the element with `pad` pixels around it, up to `max`.
   */
  async function zoom(spec, { z, ms = 1100, pad = 40, max = 1.9, ax = 0.5, ay = 0.5 } = {}) {
    let next = place(1, APP.w / 2, APP.h / 2);
    if (spec) {
      const b = typeof spec === "string" || Array.isArray(spec) ? box(spec) : spec;
      const fit = Math.min(APP.w / (b.w + 2 * pad), APP.h / (b.h + 2 * pad));
      next = place(z ?? Math.max(1, Math.min(max, fit)), b.x + b.w * ax, b.y + b.h * ay);
    }
    await move(next, ms);
  }
  async function move(next, ms) {
    Object.assign(view, next);
    zoomEl.style.transition = ms > 0 ? `transform ${ms}ms cubic-bezier(0.45, 0, 0.2, 1)` : "none";
    zoomEl.style.transform = `translate(${view.tx}px, ${view.ty}px) scale(${view.s})`;
    await sleep(ms + 40);
  }

  /**
   * The app without its sidebar, filling the picture: the usual shot. `y` is how far down the
   * app's window the shot starts; `around` centres it on an element instead.
   */
  async function main({ y = 0, ms = 900, around } = {}) {
    const side = doc().querySelector(".sidebar");
    const x = side ? side.getBoundingClientRect().right : 0;
    const w = APP.w - x;
    const h = (w * APP.h) / APP.w;
    let top = y;
    if (around) {
      const b = box(around);
      top = b.y + b.h / 2 - h / 2;
    }
    await zoom({ x, y: Math.max(0, Math.min(APP.h - h, top)), w, h }, { pad: 0, max: 3, ms });
  }

  /** Pans, as close as the camera is now, until an element is well inside the picture. */
  async function reveal(spec, { ms = 700, margin = 60 } = {}) {
    // Off the app's own window: the page scrolls to it first.
    const first = box(spec);
    if (first.y < 70 || first.y + first.h > APP.h - 30) await scroll(spec, { top: APP.h * 0.45, ms });
    // Out of the picture, or at its very edge: the camera moves over just far enough.
    const b = box(spec);
    const at = toScreen(b.x + b.w / 2, b.y + b.h / 2);
    const dx = Math.max(0, WIN.x + margin - at.x) - Math.max(0, at.x - (WIN.x + WIN.w - margin));
    const dy = Math.max(0, WIN.y + margin - at.y) - Math.max(0, at.y - (WIN.y + WIN.h - margin));
    if (dx === 0 && dy === 0) return;
    const clamp = (value, low) => Math.min(0, Math.max(low, value));
    await move({ s: view.s, tx: clamp(view.tx + dx, WIN.w - APP.w * view.s), ty: clamp(view.ty + dy, WIN.h - APP.h * view.s) }, ms);
  }

  // The pointer.
  async function cursorTo(spec, { ms, ax = 0.5, ay = 0.5, dx = 0, dy = 0 } = {}) {
    let to = spec;
    if (typeof spec === "string") {
      const b = box(spec);
      to = { x: b.x + b.w * ax + dx, y: b.y + b.h * ay + dy };
    }
    const far = Math.hypot(to.x - pointer.x, to.y - pointer.y);
    const time = ms ?? Math.round(Math.min(1100, 380 + far * 0.9));
    cursor.style.transition = `transform ${time}ms cubic-bezier(0.4, 0, 0.15, 1)`;
    cursor.style.transform = `translate(${to.x}px, ${to.y}px)`;
    Object.assign(pointer, to);
    await sleep(time + 30);
    const at = toScreen(to.x, to.y);
    if (at.x < WIN.x || at.x > WIN.x + WIN.w || at.y < WIN.y || at.y > WIN.y + WIN.h) throw new Error(`the pointer left the picture going to ${typeof spec === "string" ? spec : JSON.stringify(spec)}`);
    return at;
  }
  function press() {
    const el = $("press");
    el.classList.remove("on");
    void el.offsetWidth;
    el.classList.add("on");
  }
  const pointerOnScreen = () => toScreen(pointer.x, pointer.y);
  function cursorShown(on) {
    cursor.style.transition = "opacity 300ms ease";
    cursor.style.opacity = on ? "1" : "0";
  }

  // A ring around what the caption is about.
  function ring(spec, { pad = 6, radius = 10 } = {}) {
    if (!spec) {
      ringEl.style.opacity = "0";
      return;
    }
    const b = typeof spec === "string" || Array.isArray(spec) ? box(spec) : spec;
    // A ring that was not there arrives where it belongs; one that was moves there.
    const shown = ringEl.style.opacity === "1";
    ringEl.style.transition = shown ? "" : "opacity 320ms ease";
    void ringEl.offsetWidth;
    ringEl.style.transform = `translate(${b.x - pad}px, ${b.y - pad}px)`;
    ringEl.style.width = `${b.w + 2 * pad}px`;
    ringEl.style.height = `${b.h + 2 * pad}px`;
    ringEl.style.borderRadius = `${radius}px`;
    ringEl.style.opacity = "1";
  }

  // Scrolling, eased, in whatever part of the app scrolls the element.
  function scrollerOf(el) {
    const win = app.contentWindow;
    for (let one = el.parentElement; one; one = one.parentElement) {
      const style = win.getComputedStyle(one);
      if (/(auto|scroll)/.test(style.overflowY) && one.scrollHeight > one.clientHeight + 4) return one;
    }
    return doc().scrollingElement;
  }
  /** Brings an element to `top` pixels under the window's top edge (or scrolls by a number). */
  async function scroll(spec, { top = 90, ms = 1100, by } = {}) {
    const el = typeof spec === "string" ? find(spec) : null;
    const scroller = el ? scrollerOf(el) : doc().scrollingElement;
    const from = scroller.scrollTop;
    const ceiling = scroller === doc().scrollingElement ? 0 : scroller.getBoundingClientRect().top;
    const wanted = el ? from + el.getBoundingClientRect().top - ceiling - top : from + (by ?? 0);
    const to = Math.max(0, Math.min(scroller.scrollHeight - scroller.clientHeight, wanted));
    const began = performance.now();
    const ease = (t) => (t < 0.5 ? 2 * t * t : 1 - Math.pow(-2 * t + 2, 2) / 2);
    await new Promise((done) => {
      const step = (now) => {
        const t = Math.min(1, (now - began) / ms);
        scroller.scrollTop = from + (to - from) * ease(t);
        t < 1 ? requestAnimationFrame(step) : done();
      };
      requestAnimationFrame(step);
    });
    await sleep(60);
  }

  // Words.
  async function caption(title, sub = "") {
    const el = $("caption");
    if (el.classList.contains("on")) {
      el.classList.remove("on");
      await sleep(260);
    }
    if (!title) return;
    $("caption-title").innerHTML = title;
    $("caption-sub").innerHTML = sub;
    void el.offsetWidth;
    el.classList.add("on");
  }
  /** A title card over everything: a headline that arrives word by word, and what goes under it. */
  async function card({ title, small = false, line = "", chips = [], address = "", credit = "", brand = true }) {
    // Each word gets its own entrance; a <b> keeps its colour, and a comma stays with its word.
    const words = (html) => {
      let n = 0;
      const out = html.replace(/(<br>)|(<\/?b>)|([^\s<]+)/g, (all, br, tag, word) =>
        word ? `<span class="word" style="transition-delay:${120 + 70 * n++}ms">${word}</span>` : all,
      );
      return { html: out, count: n };
    };
    const head = words(title);
    const after = 120 + 70 * head.count;
    const inner = $("card-inner");
    inner.innerHTML =
      (brand ? `<div class="brand"><span class="mark"></span><span>Autopilot</span></div>` : "") +
      `<h1 class="${small ? "small" : ""}">${head.html}</h1>` +
      (line ? `<p class="line" style="transition-delay:${after + 80}ms">${line}</p>` : "") +
      (chips.length ? `<div class="chips">${chips.map((one, i) => `<span class="chip" style="transition-delay:${after + 160 + 130 * i}ms">${one}</span>`).join("")}</div>` : "") +
      (address ? `<div><span class="address" style="transition-delay:${after + 300 + 130 * chips.length}ms"></span></div>` : "");
    if (address) inner.querySelector(".address").textContent = address;
    // A mark of the app's, copied onto the card. The card is another document, so the copy
    // takes its colours with it.
    const copyOf = (own) => {
      const copy = own.cloneNode(true);
      const from = [own, ...own.querySelectorAll("*")];
      const to = [copy, ...copy.querySelectorAll("*")];
      from.forEach((el, i) => {
        const style = app.contentWindow.getComputedStyle(el);
        for (const name of ["fill", "stroke", "stroke-width", "stroke-linecap", "stroke-linejoin", "opacity", "fill-opacity", "stroke-opacity", "color"]) to[i].style.setProperty(name, style.getPropertyValue(name));
      });
      return copy;
    };
    // SkillHub's mark where the app shows it, else whatever leads the sidebar: the card follows
    // the app's branding.
    const skillhub = doc()?.querySelector(".skillhub-mark");
    const own = skillhub ?? doc()?.querySelector(".sidebar__brand svg, .sidebar__brand img, .sidebar svg, .sidebar img");
    const mark = inner.querySelector(".mark");
    if (mark && own) mark.appendChild(copyOf(own));
    else if (mark) mark.remove();
    if (credit) {
      const el = document.createElement("p");
      el.className = "credit";
      el.style.transitionDelay = `${after + 480 + 130 * chips.length}ms`;
      if (skillhub) {
        const small = document.createElement("span");
        small.className = "credit-mark";
        small.appendChild(copyOf(skillhub));
        el.appendChild(small);
      }
      el.appendChild(document.createTextNode(credit));
      inner.appendChild(el);
    }
    void inner.offsetWidth;
    $("card").classList.add("on");
    await sleep(450);
  }
  async function cardOff() {
    $("card").classList.remove("on");
    await sleep(470);
  }

  /** Gives the app a wider (or the usual) window, for a page whose tables need the room. Call it before `open`. */
  function size(w = 1280) {
    APP.w = w;
    APP.h = Math.round((w * 884) / 1664);
    BASE = 1664 / w;
    for (const el of [app, zoomEl]) {
      el.style.width = `${APP.w}px`;
      el.style.height = `${APP.h}px`;
    }
    Object.assign(view, place(1, APP.w / 2, APP.h / 2));
    zoomEl.style.transition = "none";
    zoomEl.style.transform = `translate(${view.tx}px, ${view.ty}px) scale(${view.s})`;
  }

  /** Opens an address of the app in the window and waits for the page to be drawn. */
  async function open(path) {
    await new Promise((done) => {
      app.addEventListener("load", done, { once: true });
      app.src = path;
    });
    const css = doc().createElement("style");
    // Nothing of the app is changed but this: its own scroll bars stay out of the picture.
    css.textContent = "::-webkit-scrollbar { display: none } html { scrollbar-width: none }";
    doc().head.appendChild(css);
    await doc().fonts.ready;
    await sleep(700);
    // The chip that marks the sample build is left out of the picture; the video says what it is filmed on.
    for (const chip of findAll("text=Sample data")) chip.style.visibility = "hidden";
  }
  /** Chooses an option of a select of the app, as picking it from its list does. */
  function pick(spec, label) {
    const el = find(spec);
    const option = [...el.options].find((one) => clean(one.textContent) === label);
    if (!option) throw new Error(`${spec} has no option ${label}`);
    const win = app.contentWindow;
    Object.getOwnPropertyDescriptor(win.HTMLSelectElement.prototype, "value").set.call(el, option.value);
    el.dispatchEvent(new win.Event("change", { bubbles: true }));
  }
  /** Goes to another page of the app the way its own links do, without loading it again. */
  async function go(path) {
    const win = app.contentWindow;
    win.history.pushState(null, "", path);
    win.dispatchEvent(new win.PopStateEvent("popstate"));
    await sleep(500);
  }
  const text = () => doc().body.innerText;
  const ready = async () => {
    await document.fonts.ready;
    return true;
  };

  window.stage = { open, go, pick, reveal, main, size, find, has, waitFor, waitGone, box, zoom, cursorTo, cursorShown, press, pointerOnScreen, ring, scroll, caption, card, cardOff, text, ready, sleep, toScreen };
})();
