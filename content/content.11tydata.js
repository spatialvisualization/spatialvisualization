const fs = require("fs");

function readRaw(inputPath) {
  if (!inputPath) return "";
  try {
    // 11ty's inputPath is relative to project root with a leading "./"
    const p = inputPath.startsWith("./") ? inputPath.slice(2) : inputPath;
    return fs.readFileSync(p, "utf8");
  } catch (e) {
    return "";
  }
}

module.exports = {
  eleventyComputed: {
    layout: (data) => {
      const input = (data.page && data.page.inputPath) || "";
      const rel = input.split("/content/")[1] || "";
      const parts = rel.split("/").filter(Boolean);
      if (parts.length === 2 && parts[1] === "index.md") return "section.njk";
      return "article.njk";
    },
    permalink: (data) => {
      const input = (data.page && data.page.inputPath) || "";
      const rel = input.split("/content/")[1] || "";
      const cleaned = rel.replace(/index\.md$/, "");
      return "/" + cleaned;
    },
    title: (data) => {
      if (data.title) return data.title;
      const raw = readRaw(data.page && data.page.inputPath);
      const m = raw.match(/^#\s+(.+)$/m);
      return m ? m[1].trim() : "";
    },
    description: (data) => {
      if (data.description) return data.description;
      const raw = readRaw(data.page && data.page.inputPath);
      const lines = raw.split(/\n+/);
      let inFence = false;
      let para = "";
      for (const line of lines) {
        const t = line.trim();
        if (t.startsWith("```")) { inFence = !inFence; continue; }
        if (inFence) continue;
        if (!t || t.startsWith("#") || t.startsWith("|") || t.startsWith("-") || t.startsWith("*")) continue;
        para = t;
        break;
      }
      if (!para) return "";
      const cleaned = para
        .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
        .replace(/`([^`]+)`/g, "$1")
        .replace(/[*_~]/g, "")
        .replace(/\s+/g, " ")
        .trim();
      // Target ~155 chars; cut at the last sentence end that fits, else at a
      // word boundary, and append an ellipsis only if we actually truncated.
      const MAX = 158;
      if (cleaned.length <= MAX) return cleaned;
      const window = cleaned.slice(0, MAX);
      const sentenceEnd = Math.max(
        window.lastIndexOf(". "),
        window.lastIndexOf("! "),
        window.lastIndexOf("? ")
      );
      if (sentenceEnd >= 80) return window.slice(0, sentenceEnd + 1).trim();
      const lastSpace = window.lastIndexOf(" ");
      return (lastSpace > 80 ? window.slice(0, lastSpace) : window).trim() + "…";
    },
    section: (data) => {
      const input = (data.page && data.page.inputPath) || "";
      const rel = input.split("/content/")[1] || "";
      const parts = rel.split("/").filter(Boolean);
      return parts.length ? parts[0] : "";
    },
  },
};
