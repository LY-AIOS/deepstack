import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SKIP_DIRS = new Set([".git", "node_modules"]);

function markdownFiles(directory) {
  const files = [];
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (!SKIP_DIRS.has(entry.name)) files.push(...markdownFiles(path.join(directory, entry.name)));
    } else if (entry.isFile() && entry.name.endsWith(".md")) {
      files.push(path.join(directory, entry.name));
    }
  }
  return files;
}

// Keep newline count stable so reported line numbers still match the source file.
function stripCodeFences(text) {
  return text
    .replace(/```[\s\S]*?```/g, (block) => "\n".repeat((block.match(/\n/g) || []).length))
    .replace(/`[^`\n]*`/g, "");
}

function lineNumber(text, index) {
  return text.slice(0, index).split("\n").length;
}

test("relative markdown links resolve to existing files", () => {
  const broken = [];
  for (const file of markdownFiles(root)) {
    const text = stripCodeFences(fs.readFileSync(file, "utf8"));
    const links = /\[[^\]]*\]\(\s*(<[^>]+>|[^)\s]+)(?:\s+["'][^)]*["'])?\s*\)/g;
    for (const match of text.matchAll(links)) {
      const target = match[1].replace(/^<|>$/g, "");
      if (!target || target.startsWith("#") || /^(https?:|mailto:|tel:|file:)/i.test(target)) continue;
      const withoutAnchor = decodeURIComponent(target.split("#")[0].split("?")[0]);
      if (!withoutAnchor.toLowerCase().endsWith(".md")) continue;
      const absolute = path.resolve(path.dirname(file), withoutAnchor);
      if (!fs.existsSync(absolute) || !fs.statSync(absolute).isFile()) {
        broken.push(`${path.relative(root, file)}:${lineNumber(text, match.index)} -> ${target}`);
      }
    }
  }
  assert.deepEqual(broken, []);
});
