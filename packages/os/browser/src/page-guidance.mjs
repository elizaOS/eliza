// spec/os/browser/pageCommands.md, "Story: See where to tap while the page keeps changing"
/** Fixed isolated-world renderer. Call only from the trusted browser task host. */
export function pageGuidance(request, hostOptions = undefined) {
  const key = "__elizaPageGuidanceV1";
  const previous = globalThis[key];
  const fail = (reason) => {
    if (previous?.showOnly !== true) previous?.destroy();
    return { visible: false, reason };
  };
  if (!request || typeof request !== "object") return fail("invalid-context");
  if (request.kind === "action-status")
    return {
      ready:
        previous?.actionReady?.(
          request.id,
          request.snapshotId,
          request.nodeId,
          request.action,
        ) === true,
      cancelled:
        !previous ||
        previous.id !== request.id ||
        previous.dismissed ||
        previous.disposed ||
        previous.invalidated ||
        previous.paused,
    };
  if (request.kind === "hide") {
    previous?.destroy();
    return { visible: false };
  }
  // Pause removes the ring, label and answers. Only the show-only cursor
  // stays, grey, where it was last seen. A new document has nothing to pause.
  if (request.kind === "pause") {
    if (!previous || previous.disposed)
      return { visible: false, paused: false };
    previous.pause();
    return { visible: false, paused: true };
  }
  const invalidHost =
    hostOptions !== undefined &&
    (!hostOptions ||
      typeof hostOptions !== "object" ||
      Array.isArray(hostOptions) ||
      (hostOptions.embeddedRoot !== undefined &&
        typeof hostOptions.embeddedRoot !== "boolean"));
  const isRoot =
    !invalidHost &&
    (hostOptions?.embeddedRoot === true
      ? Boolean(window.top) && window.parent === window.top
      : window === window.top);
  const answers = request.answers ?? [];
  const showOnly = request.action === undefined && answers.length === 0;
  const keepClear = request.keepClear ?? [];
  if (
    request.kind !== "show" ||
    (request.dismissed !== undefined &&
      typeof request.dismissed !== "boolean") ||
    !Array.isArray(keepClear) ||
    keepClear.length > 8 ||
    keepClear.some((id) => typeof id !== "string" || !/^\d+$/.test(id)) ||
    (request.action !== undefined &&
      !["click", "fill", "select", "scroll", "follow"].includes(
        request.action,
      )) ||
    (request.restore !== undefined && typeof request.restore !== "boolean") ||
    !isRoot ||
    request.origin !== location.origin ||
    typeof request.id !== "string" ||
    !request.id ||
    request.id.length > 256 ||
    typeof request.text !== "string" ||
    (!request.text.trim() && (!showOnly || request.detail !== undefined)) ||
    request.text.length > 600 ||
    (request.detail !== undefined &&
      (typeof request.detail !== "string" ||
        !request.detail.trim() ||
        request.detail.length > 300)) ||
    (request.tone !== undefined &&
      !["instruction", "active", "offer", "success"].includes(request.tone)) ||
    (request.assistantName !== undefined &&
      (typeof request.assistantName !== "string" ||
        !request.assistantName.trim() ||
        request.assistantName.length > 32)) ||
    !Array.isArray(answers) ||
    answers.length > 5 ||
    answers.some(
      (answer) =>
        !answer ||
        typeof answer.id !== "string" ||
        typeof answer.text !== "string" ||
        !["card", "primary", "secondary"].includes(answer.kind) ||
        (answer.tag !== undefined && typeof answer.tag !== "string"),
    ) ||
    answers.length > 0 !== (request.tone === "offer") ||
    (answers.length > 0 &&
      (request.action !== undefined ||
        typeof request.answerKey !== "string" ||
        !request.answerKey)) ||
    (request.fonts !== undefined &&
      (!Array.isArray(request.fonts) ||
        request.fonts.some(
          (font) => !font || typeof font.data !== "string" || !font.weight,
        ))) ||
    !Number.isSafeInteger(request.expiresAt) ||
    request.expiresAt <= Date.now() ||
    request.expiresAt > Date.now() + 300000
  )
    return fail("invalid-context");
  const snapshot = globalThis.__elizaBrowserControlV1;
  const monitor = globalThis.__elizaBrowserObservationV1;
  if (monitor && typeof monitor.recordMutations !== "function")
    return fail("stale-observation");
  monitor?.recordMutations(monitor.observer.takeRecords());
  const pageOf = (url) => (showOnly ? url.replace(/[?#].*$/s, "") : url);
  const addressChanged = () => pageOf(location.href) !== pageOf(snapshot.url);
  if (
    !snapshot ||
    !monitor ||
    snapshot.snapshotId !== request.snapshotId ||
    snapshot.document !== document ||
    addressChanged() ||
    (!showOnly &&
      (snapshot.domRevision !== monitor.domRevision ||
        snapshot.inputRevision !== monitor.inputRevision))
  )
    return fail("stale-observation");
  const observed = snapshot.nodes.get(request.nodeId);
  const target = observed?.node;
  const scrollGuide =
    request.action === "scroll" ||
    snapshot.nodes.get(request.nodeId)?.scrollOnly === true;
  const chain = (node) => {
    const roots = [];
    const frames = [];
    let anchor = node;
    for (let root = node.getRootNode(); root !== document; ) {
      roots.push(root);
      if (root.host) anchor = root.host;
      else {
        const element = root.defaultView?.frameElement ?? null;
        if (
          !element?.isConnected ||
          element.contentDocument !== root ||
          root.defaultView.origin !== location.origin
        )
          return null;
        frames.push(element);
        anchor = element;
      }
      root = anchor.getRootNode();
    }
    return { roots, frames, anchor };
  };
  const path = target?.isConnected ? chain(target) : null;
  if (!path) return fail("missing-target");
  const unchanged = () => {
    const now = snapshot.identityOf(observed);
    return (
      now.words === observed.identity.words &&
      now.form === observed.identity.form &&
      (!now.disabled || observed.identity.disabled)
    );
  };
  if (showOnly && !unchanged()) return fail("stale-observation");
  const styleOf = (node) =>
    (node?.ownerDocument?.defaultView ?? window).getComputedStyle(node);
  const contentBoxOf = (node) => {
    if (node === node.ownerDocument.scrollingElement) {
      return new DOMRect(
        0,
        0,
        node.ownerDocument.defaultView.innerWidth,
        node.ownerDocument.defaultView.innerHeight,
      );
    }
    const rect = node.getBoundingClientRect();
    if (
      rect.width === 0 &&
      rect.height === 0 &&
      node.shadowRoot &&
      styleOf(node).display === "contents"
    ) {
      let left = Number.POSITIVE_INFINITY;
      let top = Number.POSITIVE_INFINITY;
      let right = Number.NEGATIVE_INFINITY;
      let bottom = Number.NEGATIVE_INFINITY;
      for (const child of node.shadowRoot.children) {
        if (child.localName === "style" || child.localName === "script")
          continue;
        const box = child.getBoundingClientRect();
        if (box.width <= 0 || box.height <= 0) continue;
        left = Math.min(left, box.left);
        top = Math.min(top, box.top);
        right = Math.max(right, box.right);
        bottom = Math.max(bottom, box.bottom);
      }
      if (right > left && bottom > top)
        return new DOMRect(left, top, right - left, bottom - top);
    }
    return rect;
  };
  const locate = (node, frames) => {
    const local = contentBoxOf(node);
    let { x, y, width, height } = local;
    let inside = true;
    for (const element of frames) {
      const view = element.contentDocument.defaultView;
      inside &&=
        x >= 0 &&
        y >= 0 &&
        x + width <= view.innerWidth &&
        y + height <= view.innerHeight;
      const box = element.getBoundingClientRect();
      const style = styleOf(element);
      const scaleX =
        element.offsetWidth > 0 ? box.width / element.offsetWidth : 1;
      const scaleY =
        element.offsetHeight > 0 ? box.height / element.offsetHeight : scaleX;
      x =
        box.x +
        (element.clientLeft + Number.parseFloat(style.paddingLeft || "0")) *
          scaleX +
        x * scaleX;
      y =
        box.y +
        (element.clientTop + Number.parseFloat(style.paddingTop || "0")) *
          scaleY +
        y * scaleY;
      width *= scaleX;
      height *= scaleY;
    }
    return { rect: new DOMRect(x, y, width, height), inside };
  };
  const covered = (rect) => {
    if (scrollGuide) return false;
    const views = [...path.frames].reverse();
    let x = rect.left + rect.width / 2;
    let y = rect.top + rect.height / 2;
    let scope = document;
    let hit = null;
    for (let depth = 0; depth < 32; depth++) {
      const next = scope
        .elementsFromPoint(x, y)
        .find((node) => !monitor.ownedHosts.has(node));
      if (!next || next === hit) break;
      hit = next;
      if (hit === views[0]) {
        const box = hit.getBoundingClientRect();
        const style = styleOf(hit);
        const scale = hit.offsetWidth > 0 ? box.width / hit.offsetWidth : 1;
        x =
          (x - box.x) / scale -
          hit.clientLeft -
          Number.parseFloat(style.paddingLeft || "0");
        y =
          (y - box.y) / scale -
          hit.clientTop -
          Number.parseFloat(style.paddingTop || "0");
        scope = hit.contentDocument;
        views.shift();
      } else if (hit.shadowRoot) scope = hit.shadowRoot;
      else break;
    }
    const inside = (outer, node) => {
      for (let item = node; item; item = item.parentNode ?? item.host ?? null)
        if (item === outer) return true;
      return false;
    };
    return (
      hit !== null &&
      !inside(target, hit) &&
      !inside(hit, target) &&
      ![...(target.labels ?? [])].some((label) => inside(label, hit))
    );
  };
  // Controls the label must not cover, for example the button she presses
  // next. A control that is gone is simply not avoided.
  const clear = keepClear
    .map((id) => snapshot.nodes.get(id)?.node)
    .filter((node) => node?.isConnected && node !== target)
    .map((node) => ({ node, path: chain(node) }))
    .filter(({ path }) => path !== null);
  const clearRects = () =>
    clear.map(({ node, path }) => locate(node, path.frames).rect);
  // The person's Dismiss holds for this step, also after a reload of the
  // page (the extension remembers it), until she asks to see it again.
  const dismissed =
    !request.restore &&
    (request.dismissed === true ||
      (previous?.id === request.id && previous.dismissed));
  // A later revision of a shown step at the same target (for example its
  // success tone) replaces the words in place: no cursor travel or slide.
  const continued =
    previous?.id === request.id &&
    previous.nodeId === request.nodeId &&
    previous.appeared === true &&
    !previous.paused;
  previous?.destroy();
  // A step whose control is outside the visible page brings it into view, so
  // the guide never waits unseen. An action guide never scrolls: the action
  // needs the page exactly as observed.
  const targetRect = () => {
    if (target !== document.scrollingElement)
      return locate(target, path.frames).rect;
    // Native panes and page zoom can make the visible viewport fractional.
    // Rounded layout bounds would center the tall document as an off-screen
    // target, scrolling before the separately authorized action.
    const view = window.visualViewport;
    return new DOMRect(
      view?.offsetLeft ?? 0,
      view?.offsetTop ?? 0,
      view?.width ?? innerWidth,
      view?.height ?? innerHeight,
    );
  };
  const insideFrames = () =>
    path.frames.length === 0 || locate(target, path.frames).inside;
  const placed = targetRect();
  const view0 = window.visualViewport;
  const placement =
    placed.width <= 0 ||
    placed.height <= 0 ||
    styleOf(target).visibility !== "visible"
      ? "hidden"
      : insideFrames() &&
          placed.left >= (view0?.offsetLeft ?? 0) &&
          placed.top >= (view0?.offsetTop ?? 0) &&
          placed.right <=
            (view0?.offsetLeft ?? 0) + (view0?.width ?? innerWidth) &&
          placed.bottom <=
            (view0?.offsetTop ?? 0) + (view0?.height ?? innerHeight)
        ? "in-view"
        : request.action || dismissed
          ? "off-screen"
          : "scrolled";
  if (placement === "scrolled") {
    for (let index = path.frames.length - 1; index >= 0; index--) {
      path.frames[index].scrollIntoView({
        block: "nearest",
        inline: "nearest",
        behavior: "instant",
      });
    }
    target.scrollIntoView({
      block: "center",
      inline: "nearest",
      // Finish the host-owned reveal before acknowledging it. A later task
      // snapshot must not race a smooth scroll after guidance is cleared.
      behavior: "instant",
    });
  }
  // The page shares document.fonts. Each document gets an unguessable family
  // added from bytes (no network or page CSP); any other face that claims it
  // makes the overlay use the generic system font for the rest of the document.
  const fontKey = "__elizaGuideFontV1";
  if (!globalThis[fontKey] && request.fonts?.length) {
    const family = `eliza-guide-${crypto.randomUUID()}`;
    const faces = request.fonts.map(
      (font) =>
        new FontFace(
          family,
          Uint8Array.from(atob(font.data), (c) => c.charCodeAt(0)),
          { weight: String(font.weight) },
        ),
    );
    for (const face of faces) document.fonts.add(face);
    globalThis[fontKey] = { family, faces, foreign: false };
  }
  const font = globalThis[fontKey];
  const fontFamily = () => {
    if (font && !font.foreign)
      for (const face of document.fonts)
        if (
          face.family.replace(/^["']|["']$/g, "").toLowerCase() ===
            font.family &&
          !font.faces.includes(face)
        )
          font.foreign = true;
    return font && !font.foreign
      ? `"${font.family}",system-ui,sans-serif`
      : "system-ui,sans-serif";
  };
  globalThis.__elizaGuideCursorV1 ??= {};
  const cursor = globalThis.__elizaGuideCursorV1;
  const reduced = matchMedia("(prefers-reduced-motion: reduce)").matches;
  const name = request.assistantName?.trim() || "Eliza";
  const initial = Array.from(name)[0].toLocaleUpperCase();
  const tone = request.action ? "active" : request.tone || "instruction";
  const host = document.createElement("div");
  host.style.cssText =
    "all:initial!important;position:fixed!important;inset:0!important;z-index:2147483647!important;pointer-events:none!important;";
  const shadow = host.attachShadow({ mode: "closed" });
  // Host-owned CSS must render on sites that disallow inline style elements.
  const style = new CSSStyleSheet();
  style.replaceSync(
    ".ring{position:fixed;box-sizing:border-box;border-radius:8px;pointer-events:none;box-shadow:0 0 0 3px #fff,0 0 0 6px #4a3428}.ring.pulse{animation:ring .9s ease-in-out 3}@keyframes ring{50%{box-shadow:0 0 0 3px #fff,0 0 0 7px #4a34288c}}" +
      ".label{font:500 20px/1.4 var(--face);position:fixed;box-sizing:border-box;display:flex;flex-direction:column;gap:14px;background:#fff;color:#141414;border:2px solid #b3aad3;border-radius:16px;padding:18px;box-shadow:0 8px 24px #14141324;pointer-events:none;opacity:0;transform:translateY(-8px);transition:opacity .3s ease-out,transform .3s ease-out}.label.shown{opacity:1;transform:none;pointer-events:auto}.label.tone-success{border-color:#265b19}" +
      ".label.compact{flex-direction:row;align-items:center;gap:12px;padding:0 12px}.label.compact .row{flex:1;min-width:0}.label.compact .mark{display:none}.label.compact .title{font-size:20px;line-height:24px}.label.compact .close{flex:none;min-width:92px;height:48px;padding:0 16px}" +
      ".tail{position:absolute;left:28px;top:-10px;width:16px;height:16px;box-sizing:border-box;background:#fff;border:2px solid;border-color:inherit;border-right:0;border-bottom:0;transform:rotate(45deg)}.tail.up{top:auto;bottom:-10px;border:2px solid;border-color:inherit;border-left:0;border-top:0}" +
      ".row{display:flex;gap:12px;align-items:flex-start}.mark{flex:none;display:flex;align-items:center;justify-content:center;width:34px;height:34px;border-radius:10px;background:#d4ceea;color:#141414;font:700 20px/1 var(--face)}.tone-active .mark{background:#b3aad3}.tone-success .mark{border-radius:17px;background:#265b19;color:#fff}" +
      ".words{display:flex;flex-direction:column;gap:4px;min-width:0}.title{margin:0;font:700 22px/28px var(--face);overflow-wrap:anywhere}.detail{margin:0;font:500 17px/22px var(--face);color:#4a3428;overflow-wrap:anywhere}" +
      "button{font:700 22px/1 var(--face);color:#141414;border:0;border-radius:20px;background:#fff;box-shadow:inset 0 0 0 1.5px #4a342899;cursor:pointer;margin:0}button:focus-visible{outline:3px solid #141414;outline-offset:3px}.answered button{cursor:default}" +
      ".cards{display:flex;flex-direction:column;gap:10px}.card{display:flex;flex-direction:column;align-items:flex-start;gap:2px;width:100%;min-height:64px;padding:12px 20px;border-radius:16px;text-align:left}.value{font:700 22px/28px var(--face);overflow-wrap:anywhere}.purpose{font:500 17px/22px var(--face);color:#4a3428}" +
      ".actions{display:flex;gap:10px}.actions button{flex:1 1 0}.actions button,.close{height:64px;padding:0 28px;white-space:nowrap}.actions .primary{background:#b3aad3;box-shadow:none}[hidden]{display:none!important}" +
      ".inset{position:fixed;left:0;bottom:0;width:0;height:0;padding-bottom:env(safe-area-inset-bottom,0px);visibility:hidden;pointer-events:none}" +
      ".spoken{position:fixed;left:0;top:0;width:1px;height:1px;margin:0;overflow:hidden;clip-path:inset(50%);white-space:nowrap;pointer-events:none}" +
      ".pointer{position:fixed;left:0;top:0;width:28px;height:32px;pointer-events:none;transition:left 1.4s cubic-bezier(.45,0,.25,1),top 1.4s cubic-bezier(.45,0,.25,1)}.pointer svg{display:block;fill:#141414;filter:drop-shadow(0 2px 3px #14141359)}" +
      ".tag{position:absolute;left:24px;top:28px;display:flex;align-items:center;gap:8px;min-height:34px;width:max-content;box-sizing:border-box;padding:4px 12px 4px 8px;border-radius:9px;background:#b3aad3;color:#141414;box-shadow:0 3px 10px #14141340;font:700 18px/1 var(--face);white-space:normal}.name{min-width:0;overflow-wrap:anywhere}.initial{flex-shrink:0;display:flex;align-items:center;justify-content:center;width:20px;height:20px;border-radius:5px;background:#141414;color:#b3aad3;font-size:12px}" +
      ".pointer.paused{transition:none}.paused svg{fill:#73726c}.paused .tag{background:#4a4a47;color:#fff}.paused .initial{background:#fff;color:#4a4a47}" +
      ".tap{position:fixed;width:36px;height:36px;border:4px solid #141414;border-radius:50%;box-sizing:border-box;pointer-events:none;animation:tap .7s ease-out forwards}@keyframes tap{0%{transform:scale(.4);opacity:1}to{transform:scale(1.6);opacity:0}}" +
      "@media (prefers-reduced-motion:reduce){.ring.pulse,.tap{animation:none}.label,.pointer{transition:none}.label{transform:none}}",
  );
  const element = (tag, className, text) => {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  };
  const root = element("div", "root");
  const pointer = element("div", "pointer");
  pointer.setAttribute("aria-hidden", "true");
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("viewBox", "0 0 28 32");
  svg.setAttribute("width", "28");
  svg.setAttribute("height", "32");
  const arrow = document.createElementNS("http://www.w3.org/2000/svg", "path");
  arrow.setAttribute("d", "M3 2 L3 26 L9 20 L14 30 L18 28 L13 18 L22 18 Z");
  arrow.setAttribute("stroke", "#fff");
  arrow.setAttribute("stroke-width", "2");
  arrow.setAttribute("stroke-linejoin", "round");
  svg.append(arrow);
  const nameTag = element("span", "name", name);
  const tag = element("span", "tag");
  tag.append(element("span", "initial", initial), nameTag);
  pointer.append(svg, tag);
  const tap = element("div", "tap");
  tap.setAttribute("aria-hidden", "true");
  // Reduced motion and in-place updates show everything without movement.
  const instant = reduced || continued;
  const ring = element("div", instant ? "ring" : "ring pulse");
  ring.setAttribute("aria-hidden", "true");
  const label = element(
    "section",
    `label tone-${tone}${instant ? " shown" : ""}`,
  );
  label.setAttribute(
    "aria-label",
    request.action ? `Pending ${name} action` : "Website guidance",
  );
  const tail = element("span", "tail");
  tail.setAttribute("aria-hidden", "true");
  const mark = element("span", "mark", tone === "success" ? "✓" : initial);
  mark.setAttribute("aria-hidden", "true");
  const words = element("div", "words");
  const worded = Boolean(request.text.trim());
  words.append(element("p", "title", request.text));
  if (request.detail) words.append(element("p", "detail", request.detail));
  const row = element("div", "row");
  row.append(mark, words);
  label.append(tail, row);
  // Personal values stay as text in this closed tree. A tap returns only the
  // host's answer ID to the extension; the page sees a click on the host node.
  let answered = false,
    unobscured = false,
    unobscuredSince = 0;
  const choose = (id) => (event) => {
    if (
      !event.isTrusted ||
      !unobscured ||
      answered ||
      state.paused ||
      state.disposed ||
      dirty ||
      state.dismissed ||
      !state.visible ||
      !label.classList.contains("shown") ||
      Date.now() - unobscuredSince < 800 ||
      Date.now() - visibleSince < 800 ||
      Date.now() >= request.expiresAt
    )
      return;
    // At most once: the extension consumes the offer whether or not the host
    // receives it, and the host replaces this label with its next guide.
    answered = true;
    label.classList.add("answered");
    void chrome.runtime
      .sendMessage({
        type: "task-guide-answer",
        guideId: request.id,
        answerKey: request.answerKey,
        answerId: id,
      })
      .catch(() => {});
  };
  const cards = answers.filter((answer) => answer.kind === "card");
  const buttons = answers.filter((answer) => answer.kind !== "card");
  const offered = [];
  if (cards.length) {
    const list = element("div", "cards");
    for (const answer of cards) {
      const card = element("button", "card");
      card.type = "button";
      card.append(element("span", "value", answer.text));
      if (answer.tag) card.append(element("span", "purpose", answer.tag));
      card.onclick = choose(answer.id);
      list.append(card);
    }
    offered.push(list);
  }
  if (buttons.length) {
    const list = element("div", "actions");
    for (const answer of buttons) {
      const button = element("button", answer.kind, answer.text);
      button.type = "button";
      button.onclick = choose(answer.id);
      list.append(button);
    }
    offered.push(list);
  }
  // An offer's secondary answer is its decline; other labels keep Dismiss.
  const close = element(
    "button",
    "close",
    request.action ? "Cancel this action" : "Dismiss guidance",
  );
  close.type = "button";
  if (request.action) close.setAttribute("aria-label", "Cancel this action");
  close.hidden =
    !request.action && buttons.some((answer) => answer.kind === "secondary");
  label.append(...offered, close);
  const spokenName = observed.identity.name
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 120);
  const spoken = element("p", "spoken");
  spoken.setAttribute("role", "status");
  // Measures the bottom inset the page is drawn under (the navigation bar on Android).
  const inset = element("div", "inset");
  // The cursor shadow must not paint over the preview or its Cancel button.
  root.append(ring, pointer, label, tap, inset, spoken);
  shadow.adoptedStyleSheets = [style];
  shadow.append(root);
  pointer.style.display = "none";
  tap.hidden = true;
  ring.hidden = true;
  label.hidden = true;
  monitor.ownedHosts.add(host);
  // Keep guidance above a website modal and inside its non-inert subtree.
  // A manual popover does not dismiss the site's dialog or steal its modality.
  const parent =
    path.anchor.closest("dialog:modal") ?? document.documentElement;
  if (typeof host.showPopover === "function")
    host.setAttribute("popover", "manual");
  parent.append(host);
  if (typeof host.showPopover === "function") host.showPopover();
  // Taps count only while Chromium reports the label as fully visible: not
  // covered by page content (including the top layer), transformed or faded.
  const visibility = new IntersectionObserver(
    (entries) => {
      for (const entry of entries) {
        const visible = entry.isVisible === true;
        if (visible && !unobscured) unobscuredSince = Date.now();
        if (!visible) unobscuredSince = 0;
        unobscured = visible;
      }
    },
    { trackVisibility: true, delay: 100 },
  );
  visibility.observe(label);
  let frame,
    face = "",
    disposed = false,
    dirty = false,
    recheck = false,
    openAt = null,
    coveredAt = 0,
    lastGeometry = "",
    stable = 0,
    visibleSince = 0,
    appearedAt = 0,
    acted = false,
    lapsed = false,
    travel = instant ? "done" : "idle",
    travelAt = 0;
  // The pointer's time is up. The host shows it again only after a fresh
  // look at the page. Until then a show-only step keeps its words readable,
  // without the ring, the tail, the cursor or answers.
  const lapse = () => {
    lapsed = true;
    travel = "done";
    pointer.style.display = "none";
    ring.hidden = true;
    tail.hidden = true;
    for (const list of offered) list.hidden = true;
    close.hidden = false;
  };
  const place = (point) => {
    pointer.style.left = `${point[0] - 3}px`;
    pointer.style.top = `${point[1] - 2}px`;
  };
  const fitTag = () => {
    if (pointer.style.display !== "block") return;
    const left = (viewport?.offsetLeft ?? 0) + 8;
    const top = (viewport?.offsetTop ?? 0) + 8;
    const width = Math.max(0, (viewport?.width ?? innerWidth) - 16);
    const height = Math.max(0, (viewport?.height ?? innerHeight) - 16);
    tag.style.maxWidth = `${width}px`;
    const cursorRect = pointer.getBoundingClientRect();
    const tagRect = tag.getBoundingClientRect();
    const x = Math.max(
      left,
      Math.min(cursorRect.left + 24, left + width - tagRect.width),
    );
    // Keep the identity readable without covering the preview or its target.
    // Either may be above or below the cursor in a compact viewport.
    const avoid = [
      targetRect(),
      ...(label.hidden ? [] : [label.getBoundingClientRect()]),
    ];
    const positions = [
      { x, y: cursorRect.top + 28 },
      { x, y: cursorRect.top - tagRect.height - 4 },
      ...avoid.flatMap((rect) => [
        { x, y: rect.bottom + 8 },
        { x, y: rect.top - tagRect.height - 8 },
        { x: rect.right + 8, y: cursorRect.top },
        { x: rect.left - tagRect.width - 8, y: cursorRect.top },
      ]),
    ].map((point) => ({
      x: Math.max(left, Math.min(point.x, left + width - tagRect.width)),
      y: Math.max(top, Math.min(point.y, top + height - tagRect.height)),
    }));
    const position =
      positions.find((point) =>
        avoid.every(
          (rect) =>
            point.x + tagRect.width <= rect.left - 4 ||
            point.x >= rect.right + 4 ||
            point.y + tagRect.height <= rect.top - 4 ||
            point.y >= rect.bottom + 4,
        ),
      ) ?? positions[0];
    tag.style.left = `${position.x - cursorRect.left}px`;
    tag.style.top = `${position.y - cursorRect.top}px`;
  };
  const hide = () => {
    ring.hidden = true;
    label.hidden = true;
    if (!instant) label.classList.remove("shown");
    tap.hidden = true;
    visibleSince = 0;
    appearedAt = 0;
    if (!state.paused) {
      pointer.style.display = "none";
      if (travel !== "done") travel = "idle";
    }
  };
  const moving = () => {
    if (showOnly) return;
    hide();
    stable = 0;
  };
  const invalidate = () => {
    dirty = true;
    state.invalidated = true;
    hide();
  };
  const end = (reason) => {
    state.ended = reason;
    invalidate();
  };
  const pageChanged = () => {
    if (showOnly) recheck = true;
    else invalidate();
  };
  const pageLeft = () => {
    if (showOnly) end("moved");
    else invalidate();
  };
  const observer = new MutationObserver((records) => {
    if (
      records.some(
        (record) => record.target !== host && !host.contains(record.target),
      )
    )
      pageChanged();
  });
  const watch = (root) =>
    observer.observe(root, {
      subtree: true,
      childList: true,
      attributes: true,
      characterData: true,
    });
  const watchInside = (node) => {
    for (const { shadowRoot } of [node, ...node.querySelectorAll("*")]) {
      if (!shadowRoot) continue;
      watch(shadowRoot);
      watchInside(shadowRoot);
    }
  };
  watchInside(target);
  for (const root of [document, ...path.roots]) {
    watch(root);
    root.addEventListener("beforeinput", pageChanged, true);
    root.addEventListener("change", pageChanged, true);
  }
  const viewport = window.visualViewport;
  const frameViews = path.frames
    .map((frameEl) => frameEl.contentDocument?.defaultView)
    .filter((frameView) => frameView && frameView !== window);
  window.addEventListener("scroll", moving, true);
  for (const frameView of frameViews)
    frameView.addEventListener("scroll", moving, true);
  window.addEventListener("resize", moving);
  viewport?.addEventListener("resize", moving);
  viewport?.addEventListener("scroll", moving);
  window.addEventListener("pagehide", pageLeft);
  // The navigation bar's inset last seen without a keyboard, kept for this document in the
  // isolated world: a guide shown after the keyboard opened (each show is a new renderer) still
  // knows it.
  const insetKey = "__elizaGuideBarInsetV1";
  const state = {
    id: request.id,
    nodeId: request.nodeId,
    dismissed,
    showOnly,
    ended: null,
    host,
    shadow,
    visible: false,
    appeared: false,
    paused: false,
    disposed: false,
    actionReady: (id, snapshotId, nodeId, action) =>
      Boolean(
        request.action &&
          !acted &&
          !disposed &&
          !dirty &&
          !state.paused &&
          !state.dismissed &&
          state.visible &&
          unobscured &&
          Date.now() - unobscuredSince >= 800 &&
          visibleSince &&
          Date.now() - visibleSince >= 800 &&
          Date.now() < request.expiresAt &&
          request.id === id &&
          request.snapshotId === snapshotId &&
          request.nodeId === nodeId &&
          request.action === action,
      ),
    markActed: () => {
      acted = true;
      tap.hidden = false;
    },
    pause: () => {
      const shown =
        pointer.style.display !== "none" && pointer.getBoundingClientRect();
      const point = shown ? [shown.left + 3, shown.top + 2] : cursor.point;
      state.paused = true;
      state.visible = false;
      hide();
      if (!point) return;
      cursor.point = point;
      pointer.classList.add("paused");
      place(point);
      nameTag.textContent = `${name} · paused`;
      pointer.style.display = "block";
      fitTag();
    },
    destroy: () => {
      disposed = true;
      state.disposed = true;
      cancelAnimationFrame(frame);
      observer.disconnect();
      visibility.disconnect();
      window.removeEventListener("scroll", moving, true);
      for (const frameView of frameViews)
        frameView.removeEventListener("scroll", moving, true);
      window.removeEventListener("resize", moving);
      viewport?.removeEventListener("resize", moving);
      viewport?.removeEventListener("scroll", moving);
      window.removeEventListener("pagehide", pageLeft);
      for (const root of [document, ...path.roots]) {
        root.removeEventListener("beforeinput", pageChanged, true);
        root.removeEventListener("change", pageChanged, true);
      }
      host.remove();
      state.visible = false;
    },
  };
  close.onclick = (event) => {
    state.dismissed = true;
    state.visible = false;
    hide();
    // Value-free: only this guide's ID returns, so a reload keeps it hidden.
    if (event.isTrusted && !request.action)
      try {
        void chrome.runtime
          .sendMessage({ type: "task-guide-dismissed", guideId: request.id })
          .catch(() => {});
      } catch {
        // Without the extension transport the dismissal lasts for this page.
      }
  };
  globalThis[key] = state;
  const update = () => {
    if (disposed) return;
    state.visible = false;
    const family = fontFamily();
    if (family !== face) {
      face = family;
      root.style.setProperty("--face", face);
    }
    // Follow the rendered cursor during travel and keep the full name readable
    // at viewport edges, including the longer paused label and keyboard resize.
    fitTag();
    if (acted || state.paused) {
      if (acted) {
        label.hidden = true;
        pointer.style.display = "none";
        tap.hidden = false;
      }
      if (
        Date.now() >= request.expiresAt ||
        addressChanged() ||
        !host.isConnected
      ) {
        state.destroy();
        return;
      }
      frame = requestAnimationFrame(update);
      return;
    }
    if (
      (request.action && Date.now() >= request.expiresAt) ||
      addressChanged() ||
      !host.isConnected ||
      !target.isConnected ||
      (path.roots.length > 0 && !chain(target))
    ) {
      if (showOnly)
        end(
          addressChanged() ? "moved" : host.isConnected ? "gone" : "removed",
        );
      state.destroy();
      return;
    }
    if (!lapsed && Date.now() >= request.expiresAt) lapse();
    if (
      recheck &&
      !dirty &&
      target.checkVisibility({ checkVisibilityCSS: true })
    ) {
      recheck = false;
      watchInside(target);
      if (!unchanged()) end("changed");
    }
    if (dirty || state.dismissed) {
      hide();
      frame = requestAnimationFrame(update);
      return;
    }
    const rect = targetRect();
    const view = {
      left: viewport?.offsetLeft ?? 0,
      top: viewport?.offsetTop ?? 0,
      width: viewport?.width ?? innerWidth,
      height: viewport?.height ?? innerHeight,
      scale: viewport?.scale ?? 1,
    };
    // Chromium on Android draws the page under the navigation bar and, when the keyboard opens,
    // shrinks the visual viewport by the keyboard's height less that bar. The reported bottom is
    // then under the keyboard by the bar's inset, which env(safe-area-inset-bottom) no longer
    // reports. The inset last seen without a keyboard in this document is taken off again.
    const bottomInset =
      Number.parseFloat(getComputedStyle(inset).paddingBottom) || 0;
    const keyboard = view.height * view.scale < innerHeight - 1;
    if (!keyboard) globalThis[insetKey] = bottomInset;
    const barInset = Number.isFinite(globalThis[insetKey])
      ? globalThis[insetKey]
      : 0;
    view.height = Math.max(
      0,
      view.height -
        (keyboard ? Math.max(bottomInset, barInset) : bottomInset) / view.scale,
    );
    // A split-screen or keyboard viewport must still show the action and its
    // full-size cancel target. Keep the target unobscured and the preview dwell.
    const compact = Boolean(request.action && view.height < 320);
    label.classList.toggle("compact", compact);
    const cancelText = compact ? "Cancel" : "Cancel this action";
    if (request.action && close.textContent !== cancelText)
      close.textContent = cancelText;
    const followed = showOnly && (state.appeared || travel !== "idle");
    const geometry = JSON.stringify([
      rect.x,
      rect.y,
      rect.width,
      rect.height,
      view,
    ]);
    if (geometry !== lastGeometry) {
      lastGeometry = geometry;
      stable = 0;
      coveredAt = 0;
      if (!followed) hide();
    } else stable++;
    const css = styleOf(target);
    if (
      (stable >= 2 || followed) &&
      rect.width > 0 &&
      rect.height > 0 &&
      css.visibility === "visible" &&
      css.display !== "none" &&
      insideFrames() &&
      rect.left >= view.left &&
      rect.top >= view.top &&
      rect.right <= view.left + view.width &&
      rect.bottom <= view.top + view.height
    ) {
      const spot = JSON.stringify([rect.x, rect.y, rect.width, rect.height]);
      if (showOnly && !lapsed && covered(rect)) {
        hide();
        if (openAt !== null && openAt !== spot) coveredAt = 0;
        else if (stable >= 2) coveredAt ||= Date.now();
        if (coveredAt && Date.now() - coveredAt >= 250) end("covered");
        frame = requestAnimationFrame(update);
        return;
      }
      coveredAt = 0;
      openAt = spot;
      label.hidden = !worded;
      label.style.width = `${Math.min(compact ? view.width - 16 : answers.length ? 440 : 360, view.width - (compact ? 16 : 24))}px`;
      const height = label.getBoundingClientRect().height,
        width = label.getBoundingClientRect().width;
      const candidates = [
        ...(scrollGuide ? [{ x: view.left + 8, y: view.top + 8 }] : []),
        { x: rect.left, y: rect.bottom + 22, tail: "" },
        { x: rect.left, y: rect.top - height - 22, tail: "up" },
        { x: rect.right + 22, y: rect.top },
        { x: rect.left - width - 22, y: rect.top },
      ];
      const position = !worded
        ? { x: rect.left, y: rect.top }
        : candidates
            .map((p) => ({
              ...p,
              x: Math.max(
                view.left + 8,
                Math.min(p.x, view.left + view.width - width - 8),
              ),
              y: Math.max(
                view.top + 8,
                Math.min(p.y, view.top + view.height - height - 8),
              ),
            }))
            .find(
              (p) =>
                p.y >= view.top + 8 &&
                p.y + height <= view.top + view.height - 8 &&
                [...(scrollGuide ? [] : [rect]), ...clearRects()].every(
                  (avoid) =>
                    p.x + width <= avoid.left - 8 ||
                    p.x >= avoid.right + 8 ||
                    p.y + height <= avoid.top - 8 ||
                    p.y >= avoid.bottom + 8,
                ),
            );
      Object.assign(ring.style, {
        left: `${rect.left}px`,
        top: `${rect.top}px`,
        width: `${rect.width}px`,
        height: `${rect.height}px`,
        borderRadius: css.borderRadius,
      });
      if (position) {
        label.style.left = `${position.x}px`;
        label.style.top = `${position.y}px`;
        tail.hidden = position.tail === undefined || lapsed;
        tail.className = position.tail ? "tail up" : "tail";
        tail.style.left = `${Math.max(14, Math.min(rect.left + 28 - position.x, width - 32))}px`;
        const point = [
          rect.left + Math.min(rect.width / 2, 120),
          rect.top + rect.height / 2,
        ];
        const now = Date.now();
        // Travel from where the cursor was last seen, then hide. A show-only
        // guide never plays a tap: the person presses this control, not Eliza.
        // An action pointer stays on its target instead.
        if (travel === "idle") {
          pointer.style.transition = "none";
          place(
            cursor.point ?? [
              view.left + view.width * 0.78,
              view.top + view.height * 0.67,
            ],
          );
          pointer.style.display = "block";
          fitTag();
          pointer.getBoundingClientRect();
          pointer.style.transition = "";
          place(point);
          cursor.point = point;
          travel = "moving";
          travelAt = now;
        } else if (travel === "moving" && now - travelAt >= 1400) {
          travel = "done";
          if (!request.action) pointer.style.display = "none";
        } else if (
          travel === "moving" &&
          JSON.stringify(point) !== JSON.stringify(cursor.point)
        ) {
          place(point);
          cursor.point = point;
        }
        if (travel !== "done") {
          label.hidden = true;
          frame = requestAnimationFrame(update);
          return;
        }
        ring.hidden = Boolean(request.action) || lapsed;
        cursor.point = point;
        if (!appearedAt) appearedAt = now;
        if (now - appearedAt >= 250) label.classList.add("shown");
        if (request.action) {
          pointer.style.transition = "none";
          place(point);
          pointer.style.display = "block";
          fitTag();
          tap.style.left = `${point[0] - 18}px`;
          tap.style.top = `${point[1] - 18}px`;
          tap.hidden = !acted;
        }
        if (!worded && !lapsed && !spoken.textContent)
          spoken.textContent = `${name} is pointing at ${spokenName || "this place"}.`;
        state.visible = worded || !lapsed;
        state.appeared = true;
        if (!visibleSince) visibleSince = now;
      } else {
        hide();
        // Only the label needs room. A show-only step keeps its ring on the
        // control; an action still needs its label and Cancel.
        ring.hidden = Boolean(request.action) || lapsed;
      }
    } else {
      coveredAt = 0;
      hide();
    }
    frame = requestAnimationFrame(update);
  };
  frame = requestAnimationFrame(update);
  return {
    accepted: true,
    visible: false,
    dismissed: state.dismissed,
    placement,
  };
}

/**
 * Self-contained isolated-world visual guidance overlay for walkthroughs and
 * video recordings. Renders a closed-Shadow-DOM target highlight ring and a
 * calm, high-contrast senior HUD card matching `pageGuidance` design tokens.
 * Registered in `monitor.ownedHosts` and `__elizaWalkthroughHudHostsV1` so
 * `pageCommand` snapshots, blockers, and DOM-revision tracking never see it.
 */
export function walkthroughGuidanceHud(request, hostOptions = undefined) {
  const hudKey = "__elizaWalkthroughHudV1";
  const hostsKey = "__elizaWalkthroughHudHostsV1";
  const existing = globalThis[hudKey];
  const destroyExisting = () => {
    if (!existing) return;
    existing.disposed = true;
    try {
      if (existing.raf) cancelAnimationFrame(existing.raf);
    } catch {}
    try {
      existing.host?.remove?.();
    } catch {}
    delete globalThis[hudKey];
  };
  if (!request || typeof request !== "object" || request.kind === "hide") {
    destroyExisting();
    return { visible: false };
  }
  const invalidHost =
    hostOptions !== undefined &&
    (!hostOptions ||
      typeof hostOptions !== "object" ||
      Array.isArray(hostOptions) ||
      (hostOptions.embeddedRoot !== undefined &&
        typeof hostOptions.embeddedRoot !== "boolean"));
  const isRoot =
    !invalidHost &&
    (hostOptions?.embeddedRoot === true
      ? Boolean(window.top) && window.parent === window.top
      : window === window.top);
  if (request.kind !== "show" || !isRoot) {
    return { visible: false };
  }

  const hudHosts =
    globalThis[hostsKey] instanceof WeakSet
      ? globalThis[hostsKey]
      : (globalThis[hostsKey] = new WeakSet());
  const monitor = globalThis.__elizaBrowserObservationV1;
  const snapshot = globalThis.__elizaBrowserControlV1;

  const sameOriginDoc = (frameEl) => {
    try {
      const child = frameEl.contentDocument;
      return child && child.defaultView?.origin === location.origin
        ? child
        : null;
    } catch {
      return null;
    }
  };
  const isOwnedHost = (el) =>
    hudHosts.has(el) || Boolean(monitor?.ownedHosts?.has?.(el));
  const styleOf = (node) =>
    (node?.ownerDocument?.defaultView ?? window).getComputedStyle(node);

  const querySelectorDeep = (root, selector) => {
    if (!root || typeof selector !== "string" || !selector.trim()) return null;
    const trimmed = selector.trim();
    if (trimmed.includes(" >>> ")) {
      const steps = trimmed
        .split(" >>> ")
        .map((step) => step.trim())
        .filter(Boolean);
      if (steps.length === 0) return null;
      let scope = root;
      for (let index = 0; index < steps.length; index++) {
        let hit = null;
        try {
          hit = scope.querySelector?.(steps[index]) ?? null;
        } catch {
          return null;
        }
        if (!hit || isOwnedHost(hit)) return null;
        if (index === steps.length - 1) return hit;
        const next = hit.shadowRoot ?? sameOriginDoc(hit);
        if (!next) return null;
        scope = next;
      }
      return null;
    }
    try {
      const direct = root.querySelector?.(trimmed);
      if (direct && !isOwnedHost(direct)) return direct;
    } catch {
      return null;
    }
    const elements = root.querySelectorAll ? [...root.querySelectorAll("*")] : [];
    for (const el of elements) {
      if (isOwnedHost(el)) continue;
      if (el.shadowRoot) {
        const hit = querySelectorDeep(el.shadowRoot, trimmed);
        if (hit) return hit;
      }
      if (el.localName === "iframe" || el.localName === "frame") {
        const childDoc = sameOriginDoc(el);
        if (childDoc) {
          const hit = querySelectorDeep(childDoc, trimmed);
          if (hit) return hit;
        }
      }
    }
    return null;
  };

  const resolveTarget = () => {
    if (request.targetNodeId != null && snapshot?.nodes?.get) {
      const entry = snapshot.nodes.get(String(request.targetNodeId));
      if (entry?.node?.isConnected) return entry.node;
    }
    if (typeof request.targetSelector === "string" && request.targetSelector) {
      const found = querySelectorDeep(document, request.targetSelector);
      if (found?.isConnected) return found;
    }
    return null;
  };

  const frameChainOf = (node) => {
    const frames = [];
    let anchor = node;
    for (let root = node.getRootNode(); root !== document; ) {
      if (root.host) {
        anchor = root.host;
      } else {
        const frameEl = root.defaultView?.frameElement ?? null;
        if (
          !frameEl?.isConnected ||
          frameEl.contentDocument !== root ||
          root.defaultView?.origin !== location.origin
        )
          return null;
        frames.push(frameEl);
        anchor = frameEl;
      }
      root = anchor.getRootNode();
    }
    return { frames, anchor };
  };

  const contentBoxOf = (node) => {
    const rect = node.getBoundingClientRect();
    if (
      rect.width === 0 &&
      rect.height === 0 &&
      node.shadowRoot &&
      styleOf(node).display === "contents"
    ) {
      let left = Number.POSITIVE_INFINITY;
      let top = Number.POSITIVE_INFINITY;
      let right = Number.NEGATIVE_INFINITY;
      let bottom = Number.NEGATIVE_INFINITY;
      for (const child of node.shadowRoot.children) {
        if (child.localName === "style" || child.localName === "script")
          continue;
        const box = child.getBoundingClientRect();
        if (box.width <= 0 || box.height <= 0) continue;
        left = Math.min(left, box.left);
        top = Math.min(top, box.top);
        right = Math.max(right, box.right);
        bottom = Math.max(bottom, box.bottom);
      }
      if (right > left && bottom > top)
        return new DOMRect(left, top, right - left, bottom - top);
    }
    return rect;
  };

  const locateInViewport = (node, frames) => {
    const local = contentBoxOf(node);
    let { x, y, width, height } = local;
    for (const frameEl of frames) {
      const box = frameEl.getBoundingClientRect();
      const style = styleOf(frameEl);
      const scaleX =
        frameEl.offsetWidth > 0 ? box.width / frameEl.offsetWidth : 1;
      const scaleY =
        frameEl.offsetHeight > 0 ? box.height / frameEl.offsetHeight : scaleX;
      x =
        box.x +
        (frameEl.clientLeft + Number.parseFloat(style.paddingLeft || "0")) *
          scaleX +
        x * scaleX;
      y =
        box.y +
        (frameEl.clientTop + Number.parseFloat(style.paddingTop || "0")) *
          scaleY +
        y * scaleY;
      width *= scaleX;
      height *= scaleY;
    }
    return {
      left: x,
      top: y,
      width,
      height,
      right: x + width,
      bottom: y + height,
    };
  };

  const target = request.showHighlightRing !== false ? resolveTarget() : null;
  const path = target ? frameChainOf(target) : null;
  let targetRect = null;
  if (target && path) {
    let rect = locateInViewport(target, path.frames);
    if (
      request.scrollIntoView !== false &&
      rect.width > 0 &&
      rect.height > 0 &&
      (rect.top < 12 ||
        rect.bottom > innerHeight - 12 ||
        rect.left < 12 ||
        rect.right > innerWidth - 12)
    ) {
      try {
        for (let index = path.frames.length - 1; index >= 0; index--) {
          path.frames[index].scrollIntoView({
            block: "nearest",
            inline: "nearest",
            behavior: "instant",
          });
        }
        target.scrollIntoView({
          block: "center",
          inline: "nearest",
          behavior: "instant",
        });
        rect = locateInViewport(target, path.frames);
      } catch {}
    }
    if (rect.width > 0 && rect.height > 0) targetRect = rect;
  }

  const desiredParent =
    path?.anchor?.closest?.("dialog:modal") ??
    document.querySelector("dialog:modal") ??
    document.documentElement;

  const ensureMounted = () => {
    if (
      existing &&
      !existing.disposed &&
      existing.document === document &&
      existing.host?.isConnected &&
      existing.parent === desiredParent
    ) {
      hudHosts.add(existing.host);
      monitor?.ownedHosts?.add?.(existing.host);
      return existing;
    }
    destroyExisting();
    const host = document.createElement("div");
    host.setAttribute("data-eliza-guidance-hud", "true");
    host.setAttribute("aria-hidden", "true");
    host.inert = true;
    host.style.cssText =
      "all:initial!important;position:fixed!important;inset:0!important;z-index:2147483647!important;pointer-events:none!important;background:transparent!important;border:0!important;margin:0!important;padding:0!important;";
    const shadow = host.attachShadow({ mode: "closed" });
    const css =
      ":host{all:initial;position:fixed;inset:0;pointer-events:none;font-family:system-ui,-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;}" +
      ".ring{position:fixed;box-sizing:border-box;border-radius:10px;pointer-events:none;box-shadow:0 0 0 3px #fff,0 0 0 6px #4a3428,0 8px 26px rgba(74,52,40,.28);transition:left .18s ease,top .18s ease,width .18s ease,height .18s ease;animation:eliza-ring-pulse 1.1s ease-in-out infinite;}" +
      ".ring.tone-success{box-shadow:0 0 0 3px #fff,0 0 0 6px #265b19,0 8px 26px rgba(38,91,25,.28);}" +
      ".ring.tone-warning,.ring.tone-blocked{box-shadow:0 0 0 3px #fff,0 0 0 6px #a41927,0 8px 26px rgba(164,25,39,.28);}" +
      "@keyframes eliza-ring-pulse{0%,100%{transform:scale(1)}50%{transform:scale(1.015)}}" +
      ".action-tag{position:fixed;box-sizing:border-box;padding:5px 12px;border-radius:999px;background:#4a3428;color:#fff;font:700 13px/1.2 system-ui,-apple-system,sans-serif;letter-spacing:.01em;box-shadow:0 4px 14px rgba(20,20,19,.28);white-space:nowrap;pointer-events:none;}" +
      ".action-tag.tone-success{background:#265b19;}" +
      ".action-tag.tone-warning,.action-tag.tone-blocked{background:#a41927;}" +
      ".ripple{position:fixed;width:36px;height:36px;border-radius:50%;border:3px solid #4a3428;background:rgba(179,170,211,.35);box-sizing:border-box;pointer-events:none;animation:eliza-tap .55s ease-out forwards;}" +
      "@keyframes eliza-tap{0%{transform:scale(.35);opacity:.95}100%{transform:scale(1.85);opacity:0}}" +
      ".hud{position:fixed;left:50%;transform:translateX(-50%);width:min(760px,calc(100vw - 32px));box-sizing:border-box;display:flex;align-items:center;gap:14px;padding:12px 18px;border-radius:18px;background:rgba(255,255,255,.97);color:#141414;border:2px solid #b3aad3;box-shadow:0 12px 32px rgba(20,20,19,.20);pointer-events:none;transition:top .2s ease,bottom .2s ease;}" +
      ".hud.pos-bottom{bottom:16px;top:auto;}" +
      ".hud.pos-top{top:16px;bottom:auto;}" +
      ".hud.tone-handoff,.hud.tone-approval{border-color:#4a3428;}" +
      ".hud.tone-success{border-color:#265b19;}" +
      ".hud.tone-warning,.hud.tone-blocked{border-color:#a41927;}" +
      ".mark{flex:none;width:36px;height:36px;border-radius:11px;display:flex;align-items:center;justify-content:center;background:#d4ceea;color:#141414;font:700 18px/1 system-ui,-apple-system,sans-serif;}" +
      ".tone-handoff .mark,.tone-approval .mark{background:#f3ead8;color:#4a3428;}" +
      ".tone-success .mark{background:#265b19;color:#fff;border-radius:18px;}" +
      ".tone-warning .mark,.tone-blocked .mark{background:#fde8ea;color:#a41927;}" +
      ".body{flex:1;min-width:0;display:flex;flex-direction:column;gap:4px;}" +
      ".meta{display:flex;align-items:center;flex-wrap:wrap;gap:8px;font:700 12px/1.2 system-ui,-apple-system,sans-serif;color:#4a3428;}" +
      ".pill{display:inline-flex;align-items:center;padding:3px 9px;border-radius:999px;background:#f3f1fa;color:#141414;font-weight:700;}" +
      ".pill.status-success{background:#e7f3e4;color:#265b19;}" +
      ".pill.status-handoff,.pill.status-approval{background:#f3ead8;color:#4a3428;}" +
      ".pill.status-warning,.pill.status-blocked{background:#fde8ea;color:#a41927;}" +
      ".pill.trap{background:#a41927;color:#fff;}" +
      ".narration{margin:0;font:700 17px/1.3 system-ui,-apple-system,sans-serif;color:#141414;overflow-wrap:anywhere;}" +
      ".goal{margin:0;font:500 13px/1.3 system-ui,-apple-system,sans-serif;color:#4a3428;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;}" +
      "[hidden]{display:none!important;}";
    try {
      const sheet = new CSSStyleSheet();
      sheet.replaceSync(css);
      shadow.adoptedStyleSheets = [sheet];
    } catch {
      const styleEl = document.createElement("style");
      styleEl.textContent = css;
      shadow.append(styleEl);
    }

    const el = (tag, className) => {
      const node = document.createElement(tag);
      if (className) node.className = className;
      return node;
    };
    const ring = el("div", "ring");
    ring.hidden = true;
    const actionTag = el("div", "action-tag");
    actionTag.hidden = true;
    const ripple = el("div", "ripple");
    ripple.hidden = true;

    const hud = el("section", "hud pos-bottom tone-active");
    const mark = el("div", "mark");
    const body = el("div", "body");
    const meta = el("div", "meta");
    const assistantSpan = el("span", "assistant");
    const stepPill = el("span", "pill");
    const statusPill = el("span", "pill");
    statusPill.hidden = true;
    const trapPill = el("span", "pill trap");
    trapPill.hidden = true;
    meta.append(assistantSpan, stepPill, statusPill, trapPill);
    const narration = el("p", "narration");
    const goal = el("p", "goal");
    goal.hidden = true;
    body.append(meta, narration, goal);
    hud.append(mark, body);

    shadow.append(ring, actionTag, ripple, hud);

    hudHosts.add(host);
    monitor?.ownedHosts?.add?.(host);
    if (typeof host.showPopover === "function") {
      try {
        host.setAttribute("popover", "manual");
      } catch {}
    }
    desiredParent.append(host);
    if (typeof host.showPopover === "function") {
      try {
        host.showPopover();
      } catch {}
    }

    const mounted = {
      document,
      parent: desiredParent,
      host,
      shadow,
      ring,
      actionTag,
      ripple,
      hud,
      mark,
      assistantSpan,
      stepPill,
      statusPill,
      trapPill,
      narration,
      goal,
      disposed: false,
      raf: 0,
    };
    globalThis[hudKey] = mounted;
    return mounted;
  };

  const state = ensureMounted();
  const tone = [
    "active",
    "handoff",
    "approval",
    "warning",
    "success",
    "blocked",
  ].includes(request.tone)
    ? request.tone
    : "active";
  const assistantName =
    typeof request.assistantName === "string" && request.assistantName.trim()
      ? request.assistantName.trim().slice(0, 32)
      : "Grace";
  const initial = Array.from(assistantName)[0]?.toLocaleUpperCase() || "G";

  let hudPosition = request.position === "top" ? "top" : "bottom";
  if (targetRect) {
    const bottomZoneTop = innerHeight - 132;
    const topZoneBottom = 132;
    if (hudPosition === "bottom" && targetRect.bottom > bottomZoneTop && targetRect.top > topZoneBottom) {
      hudPosition = "top";
    } else if (hudPosition === "top" && targetRect.top < topZoneBottom && targetRect.bottom < bottomZoneTop) {
      hudPosition = "bottom";
    }
  }

  if (request.showHud !== false) {
    state.hud.hidden = false;
    state.hud.className = `hud pos-${hudPosition} tone-${tone}`;
    state.mark.textContent = tone === "success" ? "✓" : initial;
    state.assistantSpan.textContent = assistantName;
    const stepNum = Number.isInteger(request.stepIndex)
      ? request.stepIndex + 1
      : 1;
    state.stepPill.textContent =
      Number.isInteger(request.maxSteps) && request.maxSteps > 0
        ? `Step ${stepNum} of ${request.maxSteps}`
        : `Step ${stepNum}`;
    if (typeof request.statusBadge === "string" && request.statusBadge.trim()) {
      state.statusPill.textContent = request.statusBadge.trim().slice(0, 48);
      state.statusPill.className = `pill status-${tone}`;
      state.statusPill.hidden = false;
    } else {
      state.statusPill.hidden = true;
    }
    if (
      typeof request.darkPatternBadge === "string" &&
      request.darkPatternBadge.trim()
    ) {
      state.trapPill.textContent = `⚠ ${request.darkPatternBadge.trim().slice(0, 64)}`;
      state.trapPill.hidden = false;
    } else {
      state.trapPill.hidden = true;
    }
    state.narration.textContent =
      typeof request.narration === "string" && request.narration.trim()
        ? request.narration.trim().slice(0, 200)
        : "Working on your request…";
    if (typeof request.goalSummary === "string" && request.goalSummary.trim()) {
      state.goal.textContent = `Goal: ${request.goalSummary.trim().slice(0, 140)}`;
      state.goal.hidden = false;
    } else {
      state.goal.hidden = true;
    }
  } else {
    state.hud.hidden = true;
  }

  let highlighted = false;
  if (request.showHighlightRing !== false && targetRect) {
    highlighted = true;
    const pad = 4;
    const left = Math.max(2, targetRect.left - pad);
    const top = Math.max(2, targetRect.top - pad);
    const width = Math.min(innerWidth - left - 2, targetRect.width + pad * 2);
    const height = Math.min(innerHeight - top - 2, targetRect.height + pad * 2);
    state.ring.className = `ring tone-${tone}`;
    Object.assign(state.ring.style, {
      left: `${left}px`,
      top: `${top}px`,
      width: `${Math.max(12, width)}px`,
      height: `${Math.max(12, height)}px`,
    });
    state.ring.hidden = false;
    if (typeof request.actionTag === "string" && request.actionTag.trim()) {
      state.actionTag.textContent = request.actionTag.trim().slice(0, 36);
      state.actionTag.className = `action-tag tone-${tone}`;
      const tagTop = top >= 36 ? top - 32 : Math.min(innerHeight - 32, top + height + 8);
      const tagLeft = Math.max(8, Math.min(left, innerWidth - 180));
      Object.assign(state.actionTag.style, {
        left: `${tagLeft}px`,
        top: `${tagTop}px`,
      });
      state.actionTag.hidden = false;
    } else {
      state.actionTag.hidden = true;
    }
    if (request.ripple === true) {
      const cx = targetRect.left + targetRect.width / 2;
      const cy = targetRect.top + targetRect.height / 2;
      state.ripple.hidden = true;
      void state.ripple.offsetWidth;
      Object.assign(state.ripple.style, {
        left: `${cx - 18}px`,
        top: `${cy - 18}px`,
      });
      state.ripple.hidden = false;
    } else {
      state.ripple.hidden = true;
    }
  } else {
    state.ring.hidden = true;
    state.actionTag.hidden = true;
    state.ripple.hidden = true;
  }

  return {
    visible: request.showHud !== false || highlighted,
    highlighted,
    position: hudPosition,
  };
}
