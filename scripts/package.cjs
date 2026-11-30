#!/usr/bin/env node
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { execFileSync } = require("node:child_process");

const root = path.resolve(__dirname, "..");
const manifest = JSON.parse(fs.readFileSync(path.join(root, "manifest.json"), "utf8"));
const dist = path.join(root, "dist");
fs.mkdirSync(dist, { recursive: true });

const entries = [
  "manifest.json",
  "background.js",
  "devtools.html",
  "devtools.js",
  "panel.html",
  "source.html",
  "css",
  "js",
  "content",
  "icons"
];

const missing = entries.filter((entry) => !fs.existsSync(path.join(root, entry)));
if (missing.length) {
  console.error("Missing extension files:", missing.join(", "));
  process.exit(1);
}

const output = path.join(dist, "cross-messaging-" + manifest.version + ".zip");
try { fs.rmSync(output, { force: true }); } catch { /* ignore */ }
execFileSync("zip", ["-qr", output, ...entries], { cwd: root, stdio: "inherit" });
console.log("Created", path.relative(root, output));
