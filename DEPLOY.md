# Deploying Slingrun Cloud & `slingrun.com`

**Read [SECURITY.md](SECURITY.md) before upgrading.** Existing anonymous webhook clients need signing. The examples below deploy a paused control plane. A worker engine is required to run tenant workflows. Take and verify a backup first.

## Local isolated worker test on macOS

Use Colima. Build the worker from the same commit as the controller. Run these commands from the repository root.

```sh
npm ci
npm run typecheck
npm run build
docker --context colima build -f Dockerfile.worker -t slingrun-worker:local .
DOCKER_CONTEXT=colima SLINGRUN_WORKER_IMAGE=slingrun-worker:local npm test
```

## Enabling hosted jobs

Provision a dedicated worker engine in a separate trust domain. Build the worker for its architecture and preload the exact image there. Configure the controller Docker client with an authenticated private endpoint using mutual TLS (DOCKER_HOST, DOCKER_TLS_VERIFY=1 and DOCKER_CERT_PATH pointing to securely provisioned client certificates). Do not mount a shared host socket or expose an unauthenticated daemon. Restrict the controller to that dedicated engine. Apply network-level egress restrictions for the controller, including metadata, local and private networks, with explicit exceptions for required management services.

Set SLINGRUN_WORKER_IMAGE to the preloaded immutable image reference. At startup the public controller inspects a bundled workflow and reports hosting as isolated or paused in the health response. Jobs never pull images automatically. Validate deployment, webhook, MCP and cron in staging with synthetic tenants. A green health check only establishes HTTP availability. Confirm worker cleanup and telemetry before admitting users. SLINGRUN_ALLOW_INSTANT=1 separately enables self-service signup. For an emergency pause, remove both worker and instant-signup settings and restart the controller. Verify a 503 on tenant execution and healthy static pages. Inspect outstanding workers on the dedicated engine.

---

## Production upgrade and rollback

Before upgrading, inventory active webhook clients, move owner-controlled callers to bearer authentication and arrange a maintenance window for signing-only senders. Back up both SQLite databases and workflow files. Take a volume snapshot, confirm its completion and retain the last image digest. Do not reuse staging certificates or state.

Deploy the private engine first using engine.toml and Dockerfile.engine. Provide WORKER_CA, WORKER_CERT and WORKER_KEY as base64-encoded Fly secrets on each service. Use different server and client leaf certificates with the same private CA. The server certificate must match the engine internal DNS name. The engine imports the worker on boot. Wait for its ready log before starting the controller. Configure DOCKER_HOST, DOCKER_TLS_VERIFY and SLINGRUN_WORKER_IMAGE to match the engine. The checked-in production config targets the Slingrun organization. Replace the app names, worker endpoint, public URL and volume settings for your own deployment.

Check isolated hosting and a synthetic owner invocation before enabling integrations. To roll back, first pause tenant execution and preserve updated data. Reverting to 0.6.1 restores unsigned webhook behavior, so keep public tenant routes closed on that version. Restore a verified backup to a separate volume only if data repair is needed. Reconcile writes since the backup before switching volumes.

## Option 1 — Fly.io control plane

```bash
# 1. Create the app & persistent volume for SQLite + tenant bundles
fly launch --no-deploy --copy-config
fly volumes create slingrun_data --region iad --size 3

# 2. Set required secrets (signup gate + optional Resend email key)
fly secrets set \
  SLINGRUN_CLOUD_SIGNUP_SECRET="$(openssl rand -hex 24)" \
  RESEND_API_KEY="re_your_key_here" \
  SLINGRUN_EMAIL_FROM="Slingrun <alerts@slingrun.com>"

# 3. Deploy
fly deploy --remote-only

# 4. Point slingrun.com DNS to Fly
fly certs add slingrun.com
```

---

## Option 2: Hetzner VPS / Any Docker Host (~$5–$15/mo)

```bash
docker build -t slingrun-cloud .
docker run -d \
  --name slingrun-cloud \
  --restart unless-stopped \
  -p 4200:4200 \
  -v slingrun_data:/data \
  -e SLINGRUN_PUBLIC_URL="https://slingrun.com" \
  -e SLINGRUN_CLOUD_SIGNUP_SECRET="your-strong-secret" \
  -e RESEND_API_KEY="re_your_key_here" \
  slingrun-cloud
```

Put Caddy or Nginx in front of port `4200` for automatic Let's Encrypt HTTPS.

---

## Publishing the CLI to npm (`npx slingrun`)

```bash
npm run build
npm test
npm login
npm publish --access public
```

Once published, anyone can run `npx slingrun demo` from any machine without cloning the repo.
