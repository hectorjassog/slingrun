import { lookup } from "node:dns/promises";
import { BlockList, isIP } from "node:net";
import { request as http } from "node:http";
import { request as https } from "node:https";

const denied = new BlockList();
for (const range of [
  "0.0.0.0/8", "10.0.0.0/8", "100.64.0.0/10", "127.0.0.0/8",
  "169.254.0.0/16", "172.16.0.0/12", "192.0.0.0/24", "192.0.2.0/24",
  "192.88.99.0/24", "192.168.0.0/16", "198.18.0.0/15", "198.51.100.0/24",
  "203.0.113.0/24", "224.0.0.0/4", "240.0.0.0/4",
  "2001::/23", "2001:db8::/32", "2002::/16", "3fff::/20",
]) {
  const [ip, bits] = range.split("/");
  denied.addSubnet(ip, Number(bits), isIP(ip) === 6 ? "ipv6" : "ipv4");
}

function requirePublic(ip: string) {
  const family = isIP(ip);
  if (!family || (family === 6 && (!/^[23]/.test(ip) || ip.includes("%"))) ||
      denied.check(ip, family === 6 ? "ipv6" : "ipv4")) {
    throw Error("Blocked outbound request to private/loopback or reserved address");
  }
}

export function assertSafeHttpUrl(raw: string) {
  const url = new URL(raw);
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) {
    throw Error("Expected an HTTP(S) URL without credentials");
  }
  const host = url.hostname.replace(/^\[|\]$|\.$/g, "");
  if (isIP(host)) requirePublic(host);
  else if (!host.includes(".") || /(^|\.)(localhost|internal|local|home\.arpa)$/.test(host)) {
    throw Error("Blocked outbound request to private/loopback host");
  }
  return url;
}

export async function destination(url: URL, resolveAll = (name: string) => lookup(name, { all: true })) {
  const host = url.hostname.replace(/^\[|\]$/g, "");
  const answers = isIP(host) ? [{ address: host, family: isIP(host) }] : await resolveAll(host);
  if (!answers.length) throw Error("No public address found");
  for (const answer of answers) requirePublic(answer.address);
  return answers.find(a => a.family === 4) ?? answers[0];
}

const MAX_BYTES = 2 * 1024 * 1024;

// One validated destination per connection. Preserve the original authority for TLS and Host.
export async function publicFetch(raw: string, options: {
  method?: string; headers?: Record<string, string>; body?: string; signal: AbortSignal;
}) {
  const url = assertSafeHttpUrl(raw);
  const method = options.method ?? "GET";
  if (!/^(GET|HEAD|PUT|POST|PATCH|DELETE|OPTIONS)$/.test(method)) throw Error("Unsupported HTTP method");
  const headers = new Headers(options.headers);
  for (const key of ["host", "connection", "content-length", "transfer-encoding", "upgrade", "expect", "trailer", "te", "proxy-authorization"]) {
    headers.delete(key);
  }
  headers.set("accept-encoding", "identity");
  if (!headers.has("user-agent")) headers.set("user-agent", "Slingrun (+https://slingrun.com)");
  options.signal.throwIfAborted();
  const target = await destination(url);
  options.signal.throwIfAborted();
  return new Promise<Response>((resolve, reject) => {
    const request = url.protocol === "https:" ? https : http;
    const req = request(url, {
      agent: false, method, headers: Object.fromEntries(headers), signal: options.signal,
      family: target.family, lookup: (_host, _opts, done) => done(null, target.address, target.family),
    }, (res) => {
      const chunks: Buffer[] = [];
      let size = 0;
      const status = res.statusCode ?? 0;
      res.on("error", reject);
      if ([301, 302, 303, 307, 308].includes(status)) {
        reject(Error("Outbound redirects are disabled"));
        res.destroy();
        return;
      }
      res.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size > MAX_BYTES) res.destroy(Error("Outbound response exceeds 2 MiB"));
        else chunks.push(chunk);
      });
      res.on("end", () => {
        try {
          const body = method === "HEAD" || [204, 205, 304].includes(status) ? null : Buffer.concat(chunks);
          const fields = new Headers();
          for (let i = 0; i < res.rawHeaders.length; i += 2) fields.append(res.rawHeaders[i], res.rawHeaders[i + 1]);
          resolve(new Response(body, { status, headers: fields }));
        } catch (err) { reject(err); }
      });
    });
    req.on("error", reject);
    req.end(options.body);
  });
}
