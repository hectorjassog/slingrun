// Runs as PID 1's child inside a disposable worker. No mounts or runtime credentials.
import { fork } from "node:child_process";
import { writeFileSync } from "node:fs";
import { createInterface } from "node:readline";

const path = "/job/workflow.ts";
let child;
const lines = createInterface({ input: process.stdin });
lines.on("close", () => process.exit(1));
lines.on("line", line => {
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    process.exit(1);
    return;
  }
  if (!child) {
    writeFileSync(path, message.source, { flag: "wx", mode: 0o400 });
    delete message.source;
    message.filePath = path;
    child = fork("/worker/runtime/worker.js", [], {
      env: { NODE_ENV: "sandbox" },
      stdio: ["ignore", "ignore", "ignore", "ipc"],
      execArgv: [
        "--no-warnings", "--experimental-strip-types", "--permission",
        "--allow-fs-read=/worker", "--allow-fs-read=/job/workflow.ts",
        "--max-old-space-size=96",
      ],
    });
    child.on("message", reply => process.stdout.write(JSON.stringify(reply) + "\n"));
    child.on("exit", code => process.stdout.end(() => process.exit(code ?? 1)));
  }
  if (child.connected) child.send(message);
});
// Backstop independent of the host request and Docker client.
setTimeout(() => process.exit(1), 65_000);
