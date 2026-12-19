# Slingrun security

Report suspected problems privately to hello@slingrun.com with the affected version, impact and sanitized evidence. Do not send credentials, customer data or live trigger URLs. Do not test against other users or the public service. Maintainers should acknowledge privately, assess scope, coordinate a fix, and publish an advisory after remediation.

## Execution policy

Local CLI and loopback development servers are for trusted workflows only. Never expose a development listener through a proxy. Production mode, a public URL, or a non-loopback listener requires an isolated worker image for tenant execution. Without it, tenant signups, deployments, MCP, triggers and cron are paused. The landing site, health check and built-in demos can still run. Existing data stays on disk. Unset SLINGRUN_ALLOW_INSTANT to keep public instant signup disabled. This alone does not stop existing jobs.

Tenant inspection and execution share a worker pool. The controller admits up to three jobs, two per tenant, without a backlog. Excess calls get 429. A busy cron tick is skipped and logged. The built-in demo uses a separate pool. Jobs use a fresh, unprivileged, read-only container with a temporary job directory, no host mounts, no direct network, no added capabilities, half a CPU, 192 MiB of memory and 40 tasks. The parent aborts outstanding work on completion. Inspection has five seconds. Execution defaults to fifteen seconds and is capped at sixty, including startup. The worker has a separate 65-second backstop. Effects already completed before a timeout are not rolled back.

The parent mediates workflow HTTP, notification and static browser requests. It checks all DNS answers, connects to a checked address, preserves the original TLS hostname, rejects redirects and limits response bodies to 2 MiB. Cloud rendering uses static HTML even if Playwright is installed. Local Playwright should only be used with trusted pages in an appropriate network environment.

## Webhook migration

Anonymous cloud POSTs are disabled. Existing URLs remain stable. Update clients before rollout. Owners can use their bearer token for testing. Never give a tenant token to an external integration.

1. With the owner's bearer token, POST /v1/webhook-key?workflowId=ID to generate or rotate a workflow-specific key. Store the returned secret securely. DELETE on the same endpoint revokes it. Rotation invalidates the old key immediately.
2. Sign the exact UTF-8 body. Use the returned secret string verbatim as the HMAC key, without hex decoding. Include the path and query exactly as sent. A fresh nonce is required for each delivery. Clocks must be within five minutes.
3. Send the three headers below without an Authorization header. Successful signed callers receive run status without workflow output. Identical replays return 409. Treat new nonces as new invocations. Implement application-level idempotency for retries.

```js
import { createHmac, randomUUID } from "node:crypto";
function deliveryHeaders(secret, pathAndQuery, body) {
  const time = String(Math.floor(Date.now() / 1000));
  const nonce = randomUUID();
  const message = [time, nonce, "POST", pathAndQuery, body].join("\n");
  return {
    "content-type": "application/json",
    "x-slingrun-timestamp": time,
    "x-slingrun-nonce": nonce,
    "x-slingrun-signature": createHmac("sha256", secret).update(message).digest("hex"),
  };
}
```

Workflow source is limited to 262,144 UTF-8 bytes, with a separate 278,528-byte serialized deployment limit. Webhook and MCP bodies are capped at 512,000 bytes. Size errors return 413 with limitBytes. Webhooks have a 60-per-minute per-workflow limit per controller. Rate and concurrency limits are process-local. Keep a single controller with the current SQLite design.

## Operations

See [deployment instructions](DEPLOY.md). Keep worker infrastructure separate from the control plane. Protect the database, backups and signing keys as secrets. Monitor server errors, resource limits, rejected jobs, timeouts and orphaned workers. Do not log request bodies, secrets or signatures. Rehearse pausing admission and restoring data on staging. Keep code execution paused during rollback unless the previous build enforces equivalent safeguards.
