#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const [major, minor] = process.versions.node.split(".").map((n) => Number.parseInt(n, 10));
const supported = major > 22 || (major === 22 && minor >= 13);
if (!supported) {
  console.error(
    `Slingrun requires Node.js >= 22.13.0 (native TypeScript & SQLite). Detected Node v${process.versions.node}.`,
  );
  process.exit(1);
}

const __dirname = dirname(fileURLToPath(import.meta.url));
const cliEntry = resolve(__dirname, "../src/cli/main.ts");

const result = spawnSync(
  process.execPath,
  ["--no-warnings", "--experimental-strip-types", cliEntry, ...process.argv.slice(2)],
  { stdio: "inherit" },
);

process.exit(result.status ?? 1);
