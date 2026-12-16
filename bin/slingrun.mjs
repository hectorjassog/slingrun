#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const [major, minor] = process.versions.node.split(".").map((n) => Number.parseInt(n, 10));
const supported = (major === 22 && minor >= 15) || (major === 23 && minor >= 5) || major >= 24;
if (!supported) {
  console.error(
    `Slingrun requires Node.js >= 22.15.0 (or >= 23.5.0) for native SQLite & module hooks. Detected Node v${process.versions.node}.`,
  );
  process.exit(1);
}

const __dirname = dirname(fileURLToPath(import.meta.url));
const distEntry = resolve(__dirname, "../dist/cli/main.js");
const srcEntry = resolve(__dirname, "../src/cli/main.ts");

const useDist = existsSync(distEntry);
const nodeArgs = useDist
  ? ["--no-warnings", distEntry, ...process.argv.slice(2)]
  : ["--no-warnings", "--experimental-strip-types", srcEntry, ...process.argv.slice(2)];

const result = spawnSync(process.execPath, nodeArgs, { stdio: "inherit" });
process.exit(result.status ?? 1);
