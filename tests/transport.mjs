// Stub the built-in transport only in the test process. Never open a real socket.
import dns from "node:dns/promises";
import https from "node:https";
import { syncBuiltinESMExports } from "node:module";
import { PassThrough } from "node:stream";

export function fixture(response) {
  const original = { lookup: dns.lookup, request: https.request };
  dns.lookup = async () => [{ family: 4, address: "93.184.216.34" }];
  https.request = (url, options, callback) => {
    const req = new PassThrough();
    req.on("finish", () => {
      const { html, status } = response(url);
      const stream = Object.assign(new PassThrough(), { statusCode: status, rawHeaders: [] });
      callback(stream);
      stream.end(html);
    });
    return req;
  };
  syncBuiltinESMExports();
  return () => {
    dns.lookup = original.lookup;
    https.request = original.request;
    syncBuiltinESMExports();
  };
}
