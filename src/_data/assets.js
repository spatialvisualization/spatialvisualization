/* Content-hash first-party CSS/JS so deploys bust stale service-worker caches.
   Each key holds a 10-char sha1 slice of the source file's contents. If a CSS
   file uses @import partials, the parent hash folds in the imported partials
   so a change to any partial invalidates the parent. */
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const SRC = path.join(__dirname, "..");

function sha1(buf) {
  return crypto.createHash("sha1").update(buf).digest("hex").slice(0, 10);
}

// Resolve @import "..."/@import url(...) targets relative to a CSS file so a
// changed partial invalidates the parent's hash too.
function cssWithImports(absPath, seen = new Set()) {
  if (seen.has(absPath)) return "";
  seen.add(absPath);
  let css = "";
  try {
    css = fs.readFileSync(absPath, "utf8");
  } catch {
    return "";
  }
  const dir = path.dirname(absPath);
  const importRe = /@import\s+(?:url\(\s*)?["']([^"')]+)["']\s*\)?/g;
  let combined = css;
  let m;
  while ((m = importRe.exec(css)) !== null) {
    const ref = m[1];
    if (/^https?:\/\//i.test(ref) || ref.startsWith("//")) continue; // remote
    combined += "\n" + cssWithImports(path.resolve(dir, ref), seen);
  }
  return combined;
}

function hashFile(relFromSrc) {
  const abs = path.join(SRC, relFromSrc);
  const isCss = abs.endsWith(".css");
  const content = isCss ? cssWithImports(abs) : fs.readFileSync(abs, "utf8");
  return sha1(content);
}

module.exports = {
  mainCss: hashFile("assets/css/main.css"),
  mainJs: hashFile("assets/js/main.js"),
};
