// spec/os/browser/surface/commands.md, "Reading needs the shown, loaded page, and a paused page is never driven or observed"
// eslint-disable-next-line @typescript-eslint/no-unused-vars -- Native hosts evaluate this resource as a function expression.
function readPage(selector) {
  try {
    if (document.readyState === "loading") {
      return { error: "The native page is still loading." };
    }
    // [hidden] is left to computed style: author CSS can show such an
    // element, and what the user sees is what may be read. Editable state
    // is likewise read from the element, not from a selector (below).
    const excluded =
      "script,style,template,noscript,input,textarea,select,[aria-hidden=true]";
    const viewOf = (node) => node?.ownerDocument?.defaultView ?? window;
    const styleOf = (element) => viewOf(element).getComputedStyle(element);
    const parentAcrossRoots = (element) => {
      if (element.parentElement) return element.parentElement;
      const root = element.getRootNode?.();
      if (root && root.host) return root.host;
      const frame = element.ownerDocument?.defaultView?.frameElement;
      return frame && frame.nodeType === Node.ELEMENT_NODE ? frame : null;
    };
    const editableBoundary = (element) => {
      for (
        let ancestor = element;
        ancestor;
        ancestor = parentAcrossRoots(ancestor)
      ) {
        if (ancestor.hasAttribute && ancestor.hasAttribute("contenteditable")) {
          return (
            String(ancestor.getAttribute("contenteditable")).toLowerCase() !==
            "false"
          );
        }
      }
      return false;
    };
    const sameOriginDocument = (frame) => {
      try {
        const child = frame.contentDocument;
        return child && child.defaultView?.origin === location.origin
          ? child
          : null;
      } catch {
        return null;
      }
    };
    const visible = (element) => {
      if (!element || element.nodeType !== Node.ELEMENT_NODE) return false;
      if (editableBoundary(element)) return false;
      const own = styleOf(element);
      if (own.visibility === "hidden" || own.visibility === "collapse")
        return false;
      for (
        let ancestor = element;
        ancestor;
        ancestor = parentAcrossRoots(ancestor)
      ) {
        if (ancestor.matches && ancestor.matches(excluded)) return false;
        const style = styleOf(ancestor);
        if (style.display === "none" || style.opacity === "0") return false;
      }
      return element.getClientRects().length > 0;
    };
    const resolveRoot = (rawSelector) => {
      if (!rawSelector) return document.body ?? document.documentElement;
      // Split on the piercing " >>> " only where it joins selector steps:
      // the same text inside a quoted attribute value is part of that step.
      const steps = [];
      {
        const raw = String(rawSelector);
        let quoted = null;
        let brackets = 0;
        let start = 0;
        for (let index = 0; index < raw.length; index++) {
          const ch = raw[index];
          if (quoted) {
            if (ch === "\\") index++;
            else if (ch === quoted) quoted = null;
          } else if (ch === '"' || ch === "'") quoted = ch;
          else if (ch === "[") brackets++;
          else if (ch === "]") brackets = Math.max(0, brackets - 1);
          else if (
            brackets === 0 &&
            raw.startsWith(" >>> ", index)
          ) {
            steps.push(raw.slice(start, index));
            index += " >>> ".length - 1;
            start = index + 1;
          }
        }
        steps.push(raw.slice(start));
      }
      const trimmedSteps = steps.map((part) => part.trim()).filter(Boolean);
      if (trimmedSteps.length === 0) return document.body ?? document.documentElement;
      let scope = document;
      let found = null;
      for (let index = 0; index < trimmedSteps.length; index++) {
        found = scope.querySelector(trimmedSteps[index]);
        if (!found) return null;
        if (index < trimmedSteps.length - 1) {
          const next = found.shadowRoot ?? sameOriginDocument(found);
          if (!next) return null;
          scope = next;
        }
      }
      return found;
    };
    const root = resolveRoot(selector);
    if (!root) return { error: "No element matches the requested selector." };
    if (!visible(root))
      return {
        error: "The requested element is not readable visible page text.",
      };
    const parts = [];
    const seen = new WeakSet();
    const collect = (node) => {
      if (!node || seen.has(node)) return;
      seen.add(node);
      if (node.nodeType === Node.TEXT_NODE) {
        // Text directly under a shadow root has no parent element; its
        // host is the element whose visibility decides.
        const parent =
          node.parentElement ?? node.getRootNode?.()?.host ?? null;
        if (!parent || !visible(parent)) return;
        const text = node.textContent.replace(/\s+/g, " ").trim();
        if (text) parts.push(text);
        return;
      }
      if (node.nodeType !== Node.ELEMENT_NODE) return;
      if (node.matches(excluded)) return;
      if (node.isContentEditable) {
        // Editable text is not read, but a contenteditable="false" island
        // inside it is ordinary page text; descend to find such islands.
        // Their text still has to pass visible(), which editable text
        // cannot, so nothing editable leaks through this descent.
        for (const child of node.childNodes) {
          if (child.nodeType === Node.ELEMENT_NODE) collect(child);
        }
        return;
      }
      const style = styleOf(node);
      if (style.display === "none" || style.opacity === "0") return;
      if (node.localName === "details" && !node.open) {
        const summary = node.querySelector(":scope > summary");
        if (summary) collect(summary);
        return;
      }
      if (
        (node.localName === "iframe" || node.localName === "frame") &&
        node.namespaceURI === "http://www.w3.org/1999/xhtml"
      ) {
        if (!visible(node)) return;
        const inner = sameOriginDocument(node);
        if (inner) collect(inner.body ?? inner.documentElement);
        return;
      }
      const assigned =
        node.localName === "slot" && node.getRootNode?.()?.host
          ? node.assignedNodes({ flatten: true })
          : [];
      const children = node.shadowRoot
        ? node.shadowRoot.childNodes
        : assigned.length > 0
          ? assigned
          : node.childNodes;
      for (const child of children) collect(child);
    };
    collect(root);
    return {
      url: location.href,
      title: document.title,
      text: parts.join("\n"),
      truncated: false,
    };
  } catch (error) {
    return {
      error:
        error instanceof Error ? error.message : "Native page read failed.",
    };
  }
}
