import { spawn, execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { StringDecoder } from "node:string_decoder";

export class BusyError extends Error {
  constructor() { super("Workflow capacity reached. Try again later."); }
}

export class WorkerPool {
  readonly image?: string;
  private active = 0;
  private counts = new Map<string, number>();

  // Only keep counters for the current UTC minute. Never retain full target URLs.
  private outboundMinute = -1;
  private outbound = new Map<string, number>();

  allowOutbound(owner: string, url: string, now = Date.now()): boolean {
    const minute = Math.floor(now / 60_000);
    if (this.outboundMinute !== minute) {
      this.outbound.clear();
      this.outboundMinute = minute;
    }
    const host = new URL(url).hostname.replace(/\.$/, "");
    const key = owner + ":" + host;
    const total = this.outbound.get(owner) ?? 0;
    const targeted = this.outbound.get(key) ?? 0;
    if (total >= 120 || targeted >= 60 || (this.outbound.size >= 10000 && !targeted)) return false;
    this.outbound.set(owner, total + 1);
    this.outbound.set(key, targeted + 1);
    return true;
  }

  constructor(image?: string) {
    if (image && !/^[a-z0-9][a-z0-9._/:@-]+$/.test(image)) throw Error("Invalid worker image");
    this.image = image;
  }

  async run<T>(owner: string, task: () => Promise<T>): Promise<T> {
    const count = this.counts.get(owner) ?? 0;
    if (this.active >= 3 || count >= 2) throw new BusyError();
    this.active++;
    this.counts.set(owner, count + 1);
    try {
      return await task();
    } finally {
      this.active--;
      const remaining = this.counts.get(owner)! - 1;
      if (remaining) this.counts.set(owner, remaining);
      else this.counts.delete(owner);
    }
  }
}

// Use a dedicated worker engine. No host mounts, environment forwarding or daemon socket inside the job.
export function isolatedWorker(image: string, filePath: string) {
  const source = readFileSync(filePath, "utf8");
  const name = "slingrun-job-" + randomUUID();
  const proc = spawn("docker", [
    "run", "-i", "--rm", "--init", "--pull=never", "--name", name,
    "--network=none", "--read-only", "--cap-drop=ALL", "--security-opt=no-new-privileges",
    "--user=1000:1000", "--tmpfs=/job:rw,noexec,nosuid,nodev,size=1m,uid=1000,gid=1000,mode=0700",
    "--memory=192m", "--memory-swap=192m", "--cpus=0.5", "--pids-limit=40",
    "--ulimit", "nofile=128:128", "--log-driver=none", image,
  ], { stdio: ["pipe", "pipe", "pipe"] });
  let closed = false;
  let sent = 0;
  let received = 0;
  let pending = "";
  const decoder = new StringDecoder();
  function stop() {
    if (closed) return;
    closed = true;
    proc.stdin.end();
    execFile("docker", ["rm", "-f", name], { timeout: 5000 }, () => proc.kill("SIGKILL"));
  }
  proc.stdin.on("error", stop);
  proc.once("close", () => { closed = true; });
  proc.stdout.on("data", (chunk: Buffer) => {
    received += chunk.length;
    if (received > 4 * 1024 * 1024) return stop();
    pending += decoder.write(chunk);
    let end;
    while (!closed && (end = pending.indexOf("\n")) >= 0) {
      const line = pending.slice(0, end);
      pending = pending.slice(end + 1);
      let msg;
      try { msg = JSON.parse(line); } catch { return stop(); }
      if (!msg || typeof msg.type !== "string") return stop();
      proc.emit("message", msg);
    }
  });
  return Object.assign(proc, {
    send(msg: { type: string } & Record<string, unknown>) {
      if (closed) return false;
      const line = JSON.stringify(msg.type === "rpc_response" ? msg : { ...msg, source }) + "\n";
      sent += Buffer.byteLength(line);
      if (sent > 16 * 1024 * 1024) { stop(); return false; }
      proc.stdin.write(line);
      return true;
    },
    get connected() {
      return !closed;
    },
    terminate: stop,
  });
}
