/* SpatialVisualization.org — client runtime
   - Copy-to-clipboard on code blocks
   - Interactive task-list checkboxes (with line-through)
   - Lazy-load Mermaid only when a .mermaid block exists
   - Lazy-load KaTeX auto-render only when math content exists
   - Convert "FAQ" / "Frequently Asked Questions" sections into accordions
   - Register service worker for PWA
*/

(function () {
  "use strict";

  // ---------- 1. Code copy buttons ----------
  function bindCopyButtons() {
    document.querySelectorAll(".code-block").forEach((block) => {
      const btn = block.querySelector(".code-copy");
      const pre = block.querySelector("pre");
      if (!btn || !pre) return;
      btn.addEventListener("click", async () => {
        const text = pre.innerText;
        try {
          if (navigator.clipboard && navigator.clipboard.writeText) {
            await navigator.clipboard.writeText(text);
          } else {
            const ta = document.createElement("textarea");
            ta.value = text;
            ta.setAttribute("readonly", "");
            ta.style.position = "absolute";
            ta.style.left = "-9999px";
            document.body.appendChild(ta);
            ta.select();
            document.execCommand("copy");
            document.body.removeChild(ta);
          }
          const original = btn.textContent;
          btn.textContent = "Copied!";
          btn.classList.add("is-copied");
          setTimeout(() => {
            btn.textContent = original;
            btn.classList.remove("is-copied");
          }, 1500);
        } catch (err) {
          btn.textContent = "Failed";
          setTimeout(() => (btn.textContent = "Copy"), 1500);
        }
      });
    });
  }

  // ---------- 2. Interactive task checkboxes ----------
  function bindTaskCheckboxes() {
    document.querySelectorAll(".task-list-item-checkbox").forEach((cb) => {
      cb.disabled = false;
      cb.removeAttribute("disabled");
      const item = cb.closest("li");
      const sync = () => {
        if (cb.checked) item && item.classList.add("is-checked");
        else item && item.classList.remove("is-checked");
      };
      cb.addEventListener("change", sync);
      sync();
    });
  }

  // ---------- 3. Lazy load Mermaid ----------
  function maybeLoadMermaid() {
    const blocks = document.querySelectorAll(".mermaid");
    if (!blocks.length) return;
    const s = document.createElement("script");
    s.src = "https://cdn.jsdelivr.net/npm/mermaid@10/dist/mermaid.min.js";
    s.async = true;
    s.onload = () => {
      if (window.mermaid) {
        window.mermaid.initialize({
          startOnLoad: false,
          theme: "base",
          themeVariables: {
            primaryColor: "#ecf5f4",
            primaryTextColor: "#0c4951",
            primaryBorderColor: "#156a73",
            lineColor: "#7a8a92",
            secondaryColor: "#f1ebdd",
            tertiaryColor: "#ffffff",
            fontFamily: "Inter, system-ui, sans-serif",
            fontSize: "14px",
          },
        });
        window.mermaid.run({ nodes: blocks });
      }
    };
    document.head.appendChild(s);
  }

  // ---------- 4. Load KaTeX stylesheet for server-rendered math ----------
  // Math is rendered to HTML at build time; the browser only needs the KaTeX
  // stylesheet (glyph metrics + fonts) to lay the pre-rendered markup out.
  function maybeLoadKatex() {
    if (!document.querySelector(".katex")) return;
    const css = document.createElement("link");
    css.rel = "stylesheet";
    css.href = "https://cdn.jsdelivr.net/npm/katex@0.16.11/dist/katex.min.css";
    document.head.appendChild(css);
  }

  // ---------- 5. FAQ → accordion ----------
  function convertFaqToAccordion() {
    const article = document.querySelector("article");
    if (!article) return;

    const headings = article.querySelectorAll("h2, h3");
    headings.forEach((h) => {
      const txt = (h.textContent || "").trim().toLowerCase();
      if (!/^(faq|frequently asked questions?)\b/.test(txt)) return;

      // The block following this heading is a series of Q/A pairs.
      // We collect siblings until the next same-or-higher heading.
      const stopAt = ["H1"];
      if (h.tagName === "H2") stopAt.push("H2");
      if (h.tagName === "H3") stopAt.push("H2", "H3");

      let node = h.nextElementSibling;
      const items = [];
      while (node && !stopAt.includes(node.tagName)) {
        items.push(node);
        node = node.nextElementSibling;
      }

      // Group consecutive (heading, body...) pairs into <details>
      const wrapper = document.createElement("div");
      wrapper.className = "faq-list";
      let i = 0;
      while (i < items.length) {
        const el = items[i];
        if (/^H[3-6]$/.test(el.tagName)) {
          const details = document.createElement("details");
          details.className = "faq";
          const summary = document.createElement("summary");
          summary.textContent = el.textContent;
          details.appendChild(summary);
          let j = i + 1;
          while (j < items.length && !/^H[3-6]$/.test(items[j].tagName)) {
            details.appendChild(items[j]);
            j++;
          }
          wrapper.appendChild(details);
          i = j;
        } else {
          // stray content before first Q
          wrapper.appendChild(el);
          i++;
        }
      }
      if (wrapper.childElementCount) h.after(wrapper);
    });
  }

  // ---------- 6. Theme toggle ----------
  // The <head> script has already applied any stored choice. This only has to
  // keep the button's label honest and flip the attribute on click. With no
  // stored choice the attribute is absent and the stylesheet's
  // prefers-color-scheme block is in charge, so "current" is read from the
  // media query rather than assumed to be light.
  function bindThemeToggle() {
    const btn = document.querySelector("[data-theme-toggle]");
    if (!btn) return;
    const root = document.documentElement;
    const prefersDark = () =>
      window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)").matches;
    const current = () => root.getAttribute("data-theme") || (prefersDark() ? "dark" : "light");

    function label() {
      const dark = current() === "dark";
      const text = dark ? "Switch to light theme" : "Switch to dark theme";
      btn.setAttribute("aria-label", text);
      btn.setAttribute("title", text);
      btn.setAttribute("aria-pressed", dark ? "true" : "false");
    }

    btn.addEventListener("click", () => {
      const next = current() === "dark" ? "light" : "dark";
      root.setAttribute("data-theme", next);
      try { localStorage.setItem("theme", next); } catch (e) { /* private mode */ }
      label();
    });

    // Follow the OS while the reader has not expressed a preference.
    if (window.matchMedia) {
      const mq = window.matchMedia("(prefers-color-scheme: dark)");
      const onChange = () => { if (!root.hasAttribute("data-theme")) label(); };
      if (mq.addEventListener) mq.addEventListener("change", onChange);
      else if (mq.addListener) mq.addListener(onChange);
    }
    label();
  }

  // ---------- 7. Service worker ----------
  function registerSW() {
    if (!("serviceWorker" in navigator)) return;
    if (location.protocol !== "https:" && location.hostname !== "localhost") return;
    window.addEventListener("load", () => {
      navigator.serviceWorker
        .register("/service-worker.js", { scope: "/" })
        .catch(() => {});
    });
  }

  // ---------- run ----------
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init);
  } else {
    init();
  }

  function init() {
    bindCopyButtons();
    bindThemeToggle();
    bindTaskCheckboxes();
    convertFaqToAccordion();
    maybeLoadMermaid();
    maybeLoadKatex();
    registerSW();
  }
})();
