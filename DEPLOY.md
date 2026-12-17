# Deploying Slingrun Cloud & `slingrun.com`

Slingrun Cloud serves **both** the `slingrun.com` landing page (`GET /`) and the multi-tenant Cloud API (`/v1/*`, `/t/:tenant/run/:id`, `/t/:tenant/mcp`) from a single zero-dependency Node container.

---

## Option 1: Fly.io (~$5–$10/mo, 5-minute deploy)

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
fly deploy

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
