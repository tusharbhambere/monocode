(() => {
  if (window.top !== window.self) return;
  if (window.__pulsePreviewInitialized) return;
  window.__pulsePreviewInitialized = true;

  const NONCE = "__PULSE_NONCE__";
  const STYLE_KEYS = [
    "display",
    "position",
    "width",
    "height",
    "padding",
    "margin",
    "gap",
    "fontFamily",
    "fontSize",
    "fontWeight",
    "color",
    "backgroundColor",
    "border",
    "borderRadius",
    "zIndex",
  ];

  const post = (type, payload) => {
    const packet = JSON.stringify({ __pulseNonce: NONCE, type, payload });
    try {
      if (window.chrome && window.chrome.webview && typeof window.chrome.webview.postMessage === "function") {
        window.chrome.webview.postMessage(packet);
        return;
      }
      if (
        window.webkit &&
        window.webkit.messageHandlers &&
        window.webkit.messageHandlers.__pulsePreview &&
        typeof window.webkit.messageHandlers.__pulsePreview.postMessage === "function"
      ) {
        window.webkit.messageHandlers.__pulsePreview.postMessage(packet);
        return;
      }
      if (window.parent && window.parent !== window) {
        window.parent.postMessage({ __pulsePreview: true, type, payload }, "*");
      }
    } catch {
      // Ignore bridge delivery failures cleanly inside target pages.
    }
  };

  let inspectEnabled = false;
  let hostEl = null;
  let boxEl = null;
  let badgeEl = null;
  let currentTarget = null;

  const ensureOverlay = () => {
    if (hostEl && document.documentElement.contains(hostEl)) return;
    hostEl = document.createElement("div");
    hostEl.setAttribute("data-pulse-preview-overlay", "true");
    hostEl.style.cssText =
      "position:fixed;inset:0;z-index:2147483647;pointer-events:none;margin:0;padding:0;border:0;";
    const shadow = hostEl.attachShadow({ mode: "closed" });
    const style = document.createElement("style");
    style.textContent = `
      .box {
        position: fixed;
        display: none;
        box-sizing: border-box;
        border: 2px solid #10b981;
        background: rgba(16, 185, 129, 0.12);
        border-radius: 3px;
        pointer-events: none;
        transition: all 40ms ease-out;
      }
      .badge {
        position: fixed;
        display: none;
        max-width: 360px;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
        padding: 3px 7px;
        border-radius: 5px;
        background: #09090b;
        color: #f4f4f5;
        border: 1px solid rgba(16, 185, 129, 0.65);
        font: 600 11px/1.3 ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
        box-shadow: 0 4px 12px rgba(0, 0, 0, 0.45);
        pointer-events: none;
      }
    `;
    boxEl = document.createElement("div");
    boxEl.className = "box";
    badgeEl = document.createElement("div");
    badgeEl.className = "badge";
    shadow.append(style, boxEl, badgeEl);
    (document.documentElement || document.body).appendChild(hostEl);
  };

  const hideOverlay = () => {
    currentTarget = null;
    if (boxEl) boxEl.style.display = "none";
    if (badgeEl) badgeEl.style.display = "none";
  };

  const escapeIdent = (value) => {
    if (typeof CSS !== "undefined" && typeof CSS.escape === "function") {
      return CSS.escape(value);
    }
    return String(value).replace(/[^a-zA-Z0-9_-]/g, "\\$&");
  };

  const uniqueSelector = (el) => {
    if (!(el instanceof Element)) return "";
    if (el.id) {
      const idSel = "#" + escapeIdent(el.id);
      try {
        if (document.querySelectorAll(idSel).length === 1) return idSel;
      } catch {
        // Ignore invalid query selector edge cases.
      }
    }
    const testId = el.getAttribute("data-testid") || el.getAttribute("data-test-id");
    if (testId) {
      const attrSel = `[data-testid="${String(testId).replace(/"/g, '\\"')}"]`;
      try {
        if (document.querySelectorAll(attrSel).length === 1) return attrSel;
      } catch {
        // Fallback below.
      }
    }
    const parts = [];
    let node = el;
    while (node && node.nodeType === Node.ELEMENT_NODE && parts.length < 5) {
      let part = node.tagName.toLowerCase();
      if (node.id) {
        parts.unshift("#" + escapeIdent(node.id));
        break;
      }
      const classes = Array.from(node.classList || [])
        .filter((cls) => cls && !cls.startsWith("__") && cls.length <= 40)
        .slice(0, 2);
      if (classes.length > 0) {
        part += "." + classes.map(escapeIdent).join(".");
      }
      const parent = node.parentElement;
      if (parent) {
        const siblings = Array.from(parent.children).filter(
          (child) => child.tagName === node.tagName
        );
        if (siblings.length > 1) {
          part += `:nth-of-type(${siblings.indexOf(node) + 1})`;
        }
      }
      parts.unshift(part);
      node = parent;
    }
    return parts.join(" > ");
  };

  const componentHint = (el) => {
    try {
      const keys = Object.keys(el);
      const reactKey = keys.find(
        (key) => key.startsWith("__reactFiber$") || key.startsWith("__reactInternalInstance$")
      );
      if (reactKey) {
        let fiber = el[reactKey];
        for (let depth = 0; fiber && depth < 12; depth++) {
          const type = fiber.type;
          if (typeof type === "function" || (type && typeof type === "object")) {
            const name = type.displayName || type.name;
            if (name && /^[A-Z]/.test(name)) return String(name).slice(0, 120);
          }
          fiber = fiber.return;
        }
      }
      const vue = el.__vueParentComponent;
      const vueName = vue && vue.type && (vue.type.name || vue.type.__name);
      if (vueName) return String(vueName).slice(0, 120);
    } catch {
      // Ignore framework inspection issues.
    }
    return undefined;
  };

  const curatedStyles = (el) => {
    const computed = window.getComputedStyle(el);
    const out = {};
    for (const key of STYLE_KEYS) {
      const val = computed[key];
      if (typeof val === "string" && val.length > 0) {
        out[key] = val.slice(0, 160);
      }
    }
    return out;
  };

  const renderHighlight = (el) => {
    if (!inspectEnabled || !(el instanceof Element)) return;
    if (hostEl && (el === hostEl || hostEl.contains(el))) return;
    ensureOverlay();
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) {
      hideOverlay();
      return;
    }
    currentTarget = el;
    boxEl.style.display = "block";
    boxEl.style.left = `${rect.left}px`;
    boxEl.style.top = `${rect.top}px`;
    boxEl.style.width = `${rect.width}px`;
    boxEl.style.height = `${rect.height}px`;

    const tag = el.tagName.toLowerCase();
    const id = el.id ? `#${el.id}` : "";
    const firstClass =
      el.classList && el.classList.length > 0 ? `.${el.classList[0]}` : "";
    const comp = componentHint(el);
    const labelPrefix = comp ? `<${comp}> ` : "";
    badgeEl.textContent = `${labelPrefix}${tag}${id}${firstClass} • ${Math.round(rect.width)}×${Math.round(rect.height)}`;
    badgeEl.style.display = "block";
    const badgeTop = rect.top >= 28 ? rect.top - 24 : Math.min(window.innerHeight - 26, rect.bottom + 4);
    const badgeLeft = Math.max(4, Math.min(window.innerWidth - 220, rect.left));
    badgeEl.style.top = `${badgeTop}px`;
    badgeEl.style.left = `${badgeLeft}px`;
  };

  const buildPickPayload = (el) => {
    const rect = el.getBoundingClientRect();
    const rawHtml = String(el.outerHTML || "");
    const outerHtml = rawHtml.length > 4096 ? rawHtml.slice(0, 4093) + "..." : rawHtml;
    return {
      url: String(window.location.href || ""),
      selector: uniqueSelector(el).slice(0, 1024),
      tag: el.tagName.toLowerCase(),
      componentName: componentHint(el),
      outerHtml,
      styles: curatedStyles(el),
      rect: {
        x: Math.max(0, rect.left),
        y: Math.max(0, rect.top),
        width: Math.max(1, rect.width),
        height: Math.max(1, rect.height),
      },
      viewport: {
        width: Math.max(1, window.innerWidth || document.documentElement.clientWidth || 1),
        height: Math.max(1, window.innerHeight || document.documentElement.clientHeight || 1),
        dpr: window.devicePixelRatio || 1,
      },
    };
  };

  document.addEventListener(
    "pointermove",
    (event) => {
      if (!inspectEnabled) return;
      const target = document.elementFromPoint(event.clientX, event.clientY);
      if (target) renderHighlight(target);
    },
    true
  );

  document.addEventListener(
    "click",
    (event) => {
      if (!inspectEnabled) return;
      event.preventDefault();
      event.stopPropagation();
      event.stopImmediatePropagation();
      const target =
        currentTarget ||
        document.elementFromPoint(event.clientX, event.clientY) ||
        event.target;
      if (!(target instanceof Element)) return;
      // Hide highlight before host snapshots so the picked PNG shows clean UI pixels.
      hideOverlay();
      inspectEnabled = false;
      const payload = buildPickPayload(target);
      window.requestAnimationFrame(() => {
        post("pick", payload);
      });
    },
    true
  );

  window.__pulsePreviewSetInspect = (enabled) => {
    inspectEnabled = Boolean(enabled);
    if (!inspectEnabled) {
      hideOverlay();
    } else {
      ensureOverlay();
    }
  };

  window.__pulsePreviewMeasureSelector = (requestId, selector) => {
    let rect = null;
    try {
      const el = selector ? document.querySelector(selector) : null;
      if (el instanceof Element) {
        const r = el.getBoundingClientRect();
        rect = {
          x: Math.max(0, r.left),
          y: Math.max(0, r.top),
          width: Math.max(1, r.width),
          height: Math.max(1, r.height),
        };
      }
    } catch {
      rect = null;
    }
    post("measure", {
      requestId: String(requestId || ""),
      rect,
      viewport: {
        width: Math.max(1, window.innerWidth || document.documentElement.clientWidth || 1),
        height: Math.max(1, window.innerHeight || document.documentElement.clientHeight || 1),
        dpr: window.devicePixelRatio || 1,
      },
    });
  };

  let lastErrorAt = 0;
  const reportError = (message, source, line) => {
    const now = Date.now();
    if (now - lastErrorAt < 250) return;
    lastErrorAt = now;
    const text = String(message || "Runtime error").replace(/\s+/g, " ").trim().slice(0, 512);
    if (!text) return;
    post("consoleError", {
      message: text,
      source: source ? String(source).slice(0, 256) : undefined,
      line: typeof line === "number" && Number.isFinite(line) ? line : undefined,
    });
  };

  window.addEventListener("error", (event) => {
    reportError(event.message || (event.error && event.error.message), event.filename, event.lineno);
  });

  window.addEventListener("unhandledrejection", (event) => {
    const reason = event.reason;
    const msg =
      reason && typeof reason === "object" && "message" in reason
        ? reason.message
        : String(reason || "Unhandled promise rejection");
    reportError(msg);
  });
})();
