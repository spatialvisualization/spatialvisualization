const markdownIt = require("markdown-it");
const markdownItAnchor = require("markdown-it-anchor");
const markdownItAttrs = require("markdown-it-attrs");
const markdownItTaskLists = require("markdown-it-task-lists");

// KaTeX: render math server-side so subscripts/asterisks in $...$ survive the
// markdown emphasis pass (client-side auto-render sees already-mangled markup).
const katex = require("katex");

// Prism: load core + components for the languages used in content.
const Prism = require("prismjs");
const loadLanguages = require("prismjs/components/");
loadLanguages([
  "clike", "javascript", "typescript", "jsx", "tsx",
  "python", "bash", "shell", "json", "yaml", "toml",
  "css", "scss", "markdown", "diff",
  "glsl", "hlsl", "wgsl",
  "c", "cpp", "rust", "go", "sql",
]);

// Language aliases (so ```js maps to javascript, etc.)
const LANG_ALIASES = {
  js: "javascript",
  ts: "typescript",
  py: "python",
  sh: "bash",
  yml: "yaml",
  md: "markdown",
  "c++": "cpp",
  rs: "rust",
};

function highlightWithPrism(code, lang) {
  if (!lang) return null;
  const resolved = LANG_ALIASES[lang] || lang;
  const grammar = Prism.languages[resolved];
  if (!grammar) return null;
  try {
    return Prism.highlight(code, grammar, resolved);
  } catch (e) {
    return null;
  }
}

module.exports = function (eleventyConfig) {
  // Markdown engine
  const md = markdownIt({
    html: true,
    linkify: true,
    typographer: true,
    breaks: false,
  })
    .use(markdownItAttrs)
    .use(markdownItAnchor, {
      permalink: markdownItAnchor.permalink.headerLink({
        safariReaderFix: true,
      }),
      slugify: (s) =>
        String(s)
          .trim()
          .toLowerCase()
          .replace(/[^\w\s-]/g, "")
          .replace(/\s+/g, "-"),
    })
    .use(markdownItTaskLists, { enabled: true, label: false });

  // Code fence renderer: copy button + mermaid passthrough + KaTeX block
  md.renderer.rules.fence = function (tokens, idx) {
    const token = tokens[idx];
    const info = (token.info || "").trim();
    const lang = info.split(/\s+/)[0] || "";

    if (lang === "mermaid") {
      return `<div class="mermaid">${md.utils.escapeHtml(token.content)}</div>\n`;
    }
    if (lang === "math" || lang === "katex") {
      return `<div class="math-display">${renderKatex(token.content, true)}</div>\n`;
    }

    const highlighted = highlightWithPrism(token.content, lang);
    const body = highlighted !== null ? highlighted : md.utils.escapeHtml(token.content);
    const resolvedLang = lang ? (LANG_ALIASES[lang] || lang) : "";
    const langClass = resolvedLang ? ` language-${resolvedLang}` : "";
    const langLabel = lang
      ? `<span class="code-lang">${md.utils.escapeHtml(lang)}</span>`
      : `<span class="code-lang">code</span>`;
    return `<figure class="code-block" data-lang="${md.utils.escapeHtml(lang)}">
  <figcaption class="code-block__bar">${langLabel}<button class="code-copy" type="button" aria-label="Copy code to clipboard">Copy</button></figcaption>
  <pre class="code-block__pre${langClass}" tabindex="0"><code class="${langClass.trim()}">${body}</code></pre>
</figure>\n`;
  };

  // Wrap tables in a horizontal-scroll container
  const defaultTableOpen = md.renderer.rules.table_open || function (tokens, idx, options, env, self) { return self.renderToken(tokens, idx, options); };
  md.renderer.rules.table_open = function (tokens, idx, options, env, self) {
    return '<div class="table-wrap">' + defaultTableOpen(tokens, idx, options, env, self);
  };
  const defaultTableClose = md.renderer.rules.table_close || function (tokens, idx, options, env, self) { return self.renderToken(tokens, idx, options); };
  md.renderer.rules.table_close = function (tokens, idx, options, env, self) {
    return defaultTableClose(tokens, idx, options, env, self) + '</div>';
  };

  // ---- Server-side KaTeX (inline $…$ and block $$…$$) --------------------
  function renderKatex(src, display) {
    try {
      return katex.renderToString(src.trim(), {
        displayMode: display,
        throwOnError: false,
        output: "html", // no MathML → no hidden-tree width blowout
      });
    } catch (e) {
      return md.utils.escapeHtml(src);
    }
  }

  function isValidDelim(state, pos) {
    const max = state.posMax;
    let canOpen = true;
    let canClose = true;
    const prevChar = pos > 0 ? state.src.charCodeAt(pos - 1) : -1;
    const nextChar = pos + 1 <= max ? state.src.charCodeAt(pos + 1) : -1;
    if (prevChar === 0x20 || prevChar === 0x09 ||
        (nextChar >= 0x30 && nextChar <= 0x39)) {
      canClose = false;
    }
    if (nextChar === 0x20 || nextChar === 0x09) {
      canOpen = false;
    }
    return { canOpen, canClose };
  }

  function mathInline(state, silent) {
    if (state.src[state.pos] !== "$") return false;
    let res = isValidDelim(state, state.pos);
    if (!res.canOpen) {
      if (!silent) state.pending += "$";
      state.pos += 1;
      return true;
    }
    const start = state.pos + 1;
    let match = start;
    while ((match = state.src.indexOf("$", match)) !== -1) {
      let pos = match - 1;
      while (state.src[pos] === "\\") pos -= 1;
      if ((match - pos) % 2 === 1) break;
      match += 1;
    }
    if (match === -1) {
      if (!silent) state.pending += "$";
      state.pos = start;
      return true;
    }
    if (match - start === 0) {
      if (!silent) state.pending += "$$";
      state.pos = start + 1;
      return true;
    }
    res = isValidDelim(state, match);
    if (!res.canClose) {
      if (!silent) state.pending += "$";
      state.pos = start;
      return true;
    }
    if (!silent) {
      const token = state.push("math_inline", "math", 0);
      token.markup = "$";
      token.content = state.src.slice(start, match);
    }
    state.pos = match + 1;
    return true;
  }

  function mathBlock(state, start, end, silent) {
    let firstLine;
    let lastLine;
    let next;
    let lastPos;
    let found = false;
    let pos = state.bMarks[start] + state.tShift[start];
    let max = state.eMarks[start];
    if (pos + 2 > max) return false;
    if (state.src.slice(pos, pos + 2) !== "$$") return false;
    pos += 2;
    firstLine = state.src.slice(pos, max);
    if (silent) return true;
    if (firstLine.trim().slice(-2) === "$$") {
      firstLine = firstLine.trim().slice(0, -2);
      found = true;
    }
    for (next = start; !found;) {
      next += 1;
      if (next >= end) break;
      pos = state.bMarks[next] + state.tShift[next];
      max = state.eMarks[next];
      if (pos < max && state.tShift[next] < state.blkIndent) break;
      if (state.src.slice(pos, max).trim().slice(-2) === "$$") {
        lastPos = state.src.slice(0, max).lastIndexOf("$$");
        lastLine = state.src.slice(pos, lastPos);
        found = true;
      }
    }
    state.line = next + 1;
    const token = state.push("math_block", "math", 0);
    token.block = true;
    token.content =
      (firstLine && firstLine.trim() ? firstLine + "\n" : "") +
      state.getLines(start + 1, next, state.tShift[start], true) +
      (lastLine && lastLine.trim() ? lastLine : "");
    token.map = [start, state.line];
    token.markup = "$$";
    return true;
  }

  md.inline.ruler.after("escape", "math_inline", mathInline);
  md.block.ruler.after("blockquote", "math_block", mathBlock, {
    alt: ["paragraph", "reference", "blockquote", "list"],
  });
  md.renderer.rules.math_inline = (tokens, idx) =>
    renderKatex(tokens[idx].content, false);
  md.renderer.rules.math_block = (tokens, idx) =>
    `<div class="math-display">${renderKatex(tokens[idx].content, true)}</div>\n`;

  eleventyConfig.setLibrary("md", md);

  // Pass-through static assets
  eleventyConfig.addPassthroughCopy({ "src/assets": "assets" });
  eleventyConfig.addPassthroughCopy({ "src/manifest.webmanifest": "manifest.webmanifest" });
  eleventyConfig.addPassthroughCopy({ "src/service-worker.js": "service-worker.js" });
  eleventyConfig.addPassthroughCopy({ "src/robots.txt": "robots.txt" });

  // Filters
  eleventyConfig.addFilter("readableDate", function (date) {
    if (!date) return "";
    return new Date(date).toLocaleDateString("en-US", {
      year: "numeric", month: "long", day: "numeric"
    });
  });

  eleventyConfig.addFilter("titleize", function (slug) {
    if (!slug) return "";
    return String(slug)
      .replace(/[-_/]+/g, " ")
      .replace(/\b\w/g, (c) => c.toUpperCase());
  });

  eleventyConfig.addFilter("stripFirstH1", function (html) {
    if (!html) return "";
    return html.replace(/<h1[^>]*>[\s\S]*?<\/h1>/, "");
  });

  eleventyConfig.addFilter("extractH1", function (html) {
    if (!html) return "";
    const m = html.match(/<h1[^>]*>([\s\S]*?)<\/h1>/);
    if (!m) return "";
    return m[1].replace(/<[^>]+>/g, "").trim();
  });

  eleventyConfig.addFilter("firstParagraph", function (html) {
    if (!html) return "";
    const stripped = html.replace(/<h1[^>]*>[\s\S]*?<\/h1>/, "");
    const m = stripped.match(/<p[^>]*>([\s\S]*?)<\/p>/);
    if (!m) return "";
    return m[1].replace(/<[^>]+>/g, "").trim();
  });

  eleventyConfig.addFilter("breadcrumbs", function (url) {
    if (!url || url === "/") return [];
    const parts = url.split("/").filter(Boolean);
    const crumbs = [];
    let acc = "";
    for (const p of parts) {
      acc += "/" + p;
      crumbs.push({
        slug: p,
        url: acc + "/",
        title: p.replace(/[-_]+/g, " ").replace(/\b\w/g, (c) => c.toUpperCase()),
      });
    }
    return crumbs;
  });

  // Collection: pages from content/ folder
  eleventyConfig.addCollection("contentPages", function (collectionApi) {
    return collectionApi
      .getAll()
      .filter((item) => item.inputPath && item.inputPath.includes("/content/"))
      .sort((a, b) => a.url.localeCompare(b.url));
  });

  // Collection: top-level sections (content/<section>/index.md)
  eleventyConfig.addCollection("sections", function (collectionApi) {
    return collectionApi
      .getAll()
      .filter((item) => {
        if (!item.inputPath || !item.inputPath.includes("/content/")) return false;
        const rel = item.inputPath.split("/content/")[1] || "";
        const parts = rel.split("/").filter(Boolean);
        return parts.length === 2 && parts[1] === "index.md";
      })
      .sort((a, b) => a.url.localeCompare(b.url));
  });

  eleventyConfig.addFilter("childrenOf", function (collection, url) {
    if (!url) return [];
    return collection.filter((item) => {
      if (item.url === url) return false;
      if (!item.url.startsWith(url)) return false;
      const remainder = item.url.slice(url.length).replace(/\/$/, "");
      if (!remainder) return false;
      return !remainder.includes("/");
    });
  });

  eleventyConfig.addFilter("siblingsOf", function (collection, url) {
    if (!url || url === "/") return [];
    const parentUrl = url.replace(/[^/]+\/$/, "");
    return collection.filter((item) => {
      if (item.url === url) return false;
      if (!item.url.startsWith(parentUrl)) return false;
      const remainder = item.url.slice(parentUrl.length).replace(/\/$/, "");
      return remainder && !remainder.includes("/");
    });
  });

  eleventyConfig.addFilter("parentUrl", function (url) {
    if (!url || url === "/") return null;
    const stripped = url.replace(/\/$/, "");
    const parent = stripped.replace(/\/[^/]+$/, "/");
    return parent === "" ? "/" : parent;
  });

  return {
    dir: {
      input: ".",
      includes: "src/_includes",
      data: "src/_data",
      output: "_site",
    },
    markdownTemplateEngine: "njk",
    htmlTemplateEngine: "njk",
    templateFormats: ["md", "njk", "html"],
  };
};
