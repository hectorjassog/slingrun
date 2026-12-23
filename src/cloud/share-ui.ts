import type { WorkflowMetadata } from "../runtime/sandbox.ts";

export interface ShareRecord {
  id: string;
  ownerTenant: string;
  workflowId: string;
  title: string;
  description: string;
  source: string;
  metadata: WorkflowMetadata;
  sampleOutput: unknown;
  createdAt: string;
  revoked: boolean;
}

function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function safeJsonForScript(value: unknown): string {
  return JSON.stringify(value).replace(/</g, "\\u003c").replace(/>/g, "\\u003e").replace(/&/g, "\\u0026");
}

function describeCron(cron?: string): string {
  if (!cron) return "On demand (manual or webhook)";
  const norm = cron.trim();
  if (norm === "* * * * *") return "Every minute";
  if (norm === "*/5 * * * *") return "Every 5 minutes";
  if (norm === "*/15 * * * *") return "Every 15 minutes";
  if (norm === "0 * * * *") return "Every hour";
  if (norm === "0 9 * * *") return "Every day at 9:00 AM UTC";
  if (norm === "0 9 * * 1-5") return "Weekdays at 9:00 AM UTC";
  if (norm === "0 9 * * 1") return "Every Monday at 9:00 AM UTC";
  return `Scheduled (${norm} UTC)`;
}

const SHARED_STYLES = `
    :root {
      color-scheme: dark;
      --bg:#09090b; --surface:#0e0e11; --panel:#131317; --border:#232329; --border-strong:#34343e;
      --fg:#f4f4f5; --dim:#a1a1aa; --muted:#71717a; --green:#4ade80; --amber:#f59e0b; --red:#f87171;
      --display: "Space Grotesk", Inter, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
      --mono: "JetBrains Mono", ui-monospace, SFMono-Regular, Menlo, monospace;
      --sans: Inter, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
    }
    * { box-sizing: border-box; }
    body { margin:0; background:var(--bg); color:var(--fg); font-family:var(--sans); -webkit-font-smoothing:antialiased; }
    a { color: inherit; text-decoration: none; }
    .wrap { max-width: 720px; margin: 0 auto; padding: 0 20px; }
    nav { display:flex; align-items:center; justify-content:space-between; height:60px; border-bottom:1px solid var(--border); font-family:var(--mono); font-size:12.5px; }
    .brand { display:flex; align-items:center; gap:10px; font-family:var(--display); font-size:16px; font-weight:700; letter-spacing:-0.04em; }
    .nav-links { display:flex; gap:16px; color:var(--dim); align-items:center; }
    .nav-links a:hover { color:var(--fg); }
    main { padding: 36px 0 60px; }
    .kicker { font-family:var(--mono); font-size:11px; color:var(--green); letter-spacing:0.06em; margin-bottom:10px; }
    h1 { margin:0 0 12px; font-family:var(--display); font-size:clamp(26px, 5vw, 36px); line-height:1.1; letter-spacing:-0.035em; }
    h2 { margin:0 0 14px; font-family:var(--display); font-size:18px; letter-spacing:-0.02em; }
    .lead { margin:0 0 24px; font-size:15.5px; line-height:1.6; color:var(--dim); }
    .card { background:var(--surface); border:1px solid var(--border); border-radius:8px; padding:20px; margin-bottom:16px; }
    .card-hi { border-color:var(--border-strong); }
    .meta-row { display:flex; flex-wrap:wrap; gap:8px; margin-bottom:20px; }
    .pill { font-family:var(--mono); font-size:11.5px; padding:4px 9px; border-radius:4px; background:var(--panel); border:1px solid var(--border); color:var(--dim); }
    .pill.ok { color:var(--green); border-color:rgba(74,222,128,0.3); }
    .pill.warn { color:var(--amber); border-color:rgba(245,158,11,0.3); }
    .pill.err { color:var(--red); border-color:rgba(248,113,113,0.3); }
    .field { margin-bottom:16px; }
    .field label { display:block; font-size:13px; font-weight:600; margin-bottom:6px; color:var(--fg); }
    .field .hint { font-size:12px; color:var(--muted); margin-top:4px; line-height:1.45; }
    input[type="text"], input[type="email"], input[type="url"], input[type="number"], select {
      width:100%; background:var(--bg); color:var(--fg); border:1px solid var(--border-strong);
      border-radius:6px; padding:11px 12px; font-size:14px; font-family:var(--sans);
    }
    input:focus, select:focus { outline:none; border-color:var(--green); }
    .check-row { display:flex; align-items:center; gap:10px; }
    .check-row input[type="checkbox"] { width:18px; height:18px; accent-color:var(--green); }
    .btn {
      display:inline-flex; align-items:center; justify-content:center; gap:8px;
      font-family:var(--mono); font-size:13px; font-weight:600; padding:12px 18px;
      border-radius:6px; border:1px solid var(--border-strong); cursor:pointer;
      background:var(--fg); color:#09090b; min-height:44px;
    }
    .btn:hover { background:var(--green); border-color:var(--green); }
    .btn:disabled { opacity:0.55; cursor:not-allowed; }
    .btn.secondary { background:var(--panel); color:var(--fg); }
    .btn.secondary:hover { border-color:var(--green); color:var(--green); background:var(--panel); }
    .btn.danger { background:transparent; color:var(--red); border-color:rgba(248,113,113,0.4); }
    .btn.danger:hover { background:rgba(248,113,113,0.12); border-color:var(--red); }
    .btn.sm { padding:7px 12px; font-size:12px; min-height:34px; }
    .btn.full { width:100%; }
    pre { background:var(--bg); border:1px solid var(--border); border-radius:6px; padding:14px; overflow-x:auto; font-family:var(--mono); font-size:12px; line-height:1.55; color:#d4d4d8; margin:0; }
    .status-box { font-family:var(--mono); font-size:12.5px; margin-top:12px; padding:10px 12px; border-radius:6px; display:none; line-height:1.5; }
    .status-box.ok { display:block; background:rgba(74,222,128,0.08); border:1px solid rgba(74,222,128,0.35); color:var(--green); }
    .status-box.err { display:block; background:rgba(248,113,113,0.08); border:1px solid rgba(248,113,113,0.35); color:var(--red); }
    .status-box.info { display:block; background:var(--panel); border:1px solid var(--border-strong); color:var(--dim); }
    .row { display:flex; gap:10px; flex-wrap:wrap; align-items:center; }
    footer { padding:20px 0 40px; border-top:1px solid var(--border); display:flex; justify-content:space-between; flex-wrap:wrap; gap:10px; font-family:var(--mono); font-size:11.5px; color:var(--muted); }
`;

const BRAND_LOGO = `<svg width="24" height="18" viewBox="0 0 260 196" fill="none" aria-hidden="true">
  <polygon points="8,28 36,28 60,56 32,56" fill="#52525b"/>
  <polygon points="54,28 210,28 256,82 100,82" fill="#f4f4f5"/>
  <polygon points="0,114 156,114 202,168 46,168" fill="#4ade80"/>
</svg>`;

export function renderSharePageHtml(share: ShareRecord): string {
  const schema = share.metadata.inputSchema as {
    properties?: Record<
      string,
      {
        type?: string;
        description?: string;
        default?: unknown;
        enum?: unknown[];
        minimum?: number;
        maximum?: number;
        format?: string;
      }
    >;
    required?: string[];
  };
  const properties = schema?.properties ?? {};
  const requiredSet = new Set(schema?.required ?? []);
  const defaultInput = (share.metadata.trigger.defaultInput ?? {}) as Record<string, unknown>;
  const scheduleLabel = describeCron(share.metadata.trigger.cron);
  const sampleJson =
    share.sampleOutput !== null && share.sampleOutput !== undefined
      ? JSON.stringify(share.sampleOutput, null, 2)
      : null;

  const formFieldsHtml = Object.entries(properties)
    .map(([key, prop]) => {
      const val = defaultInput[key] !== undefined ? defaultInput[key] : prop.default;
      const req = requiredSet.has(key);
      const labelText = key.replace(/([A-Z])/g, " $1").replace(/[_-]+/g, " ").replace(/^./, (c) => c.toUpperCase());
      const desc = prop.description ? `<div class="hint">${escapeHtml(prop.description)}</div>` : "";
      const reqTag = req ? ` <span style="color:var(--green);font-family:var(--mono);font-size:11px;">*</span>` : "";

      if (Array.isArray(prop.enum) && prop.enum.length > 0) {
        const opts = prop.enum
          .map((opt) => {
            const sVal = String(opt);
            const sel = String(val ?? "") === sVal ? " selected" : "";
            return `<option value="${escapeHtml(sVal)}"${sel}>${escapeHtml(sVal)}</option>`;
          })
          .join("");
        return `<div class="field">
          <label for="f-${escapeHtml(key)}">${escapeHtml(labelText)}${reqTag}</label>
          <select id="f-${escapeHtml(key)}" name="${escapeHtml(key)}" data-type="${escapeHtml(prop.type ?? "string")}">${opts}</select>
          ${desc}
        </div>`;
      }

      if (prop.type === "boolean") {
        const checked = val === true ? " checked" : "";
        return `<div class="field">
          <label class="check-row" for="f-${escapeHtml(key)}">
            <input id="f-${escapeHtml(key)}" name="${escapeHtml(key)}" type="checkbox" data-type="boolean"${checked} />
            <span>${escapeHtml(labelText)}${reqTag}</span>
          </label>
          ${desc}
        </div>`;
      }

      if (prop.type === "number" || prop.type === "integer") {
        const minAttr = typeof prop.minimum === "number" ? ` min="${prop.minimum}"` : "";
        const maxAttr = typeof prop.maximum === "number" ? ` max="${prop.maximum}"` : "";
        const stepAttr = prop.type === "integer" ? ` step="1"` : ` step="any"`;
        return `<div class="field">
          <label for="f-${escapeHtml(key)}">${escapeHtml(labelText)}${reqTag}</label>
          <input id="f-${escapeHtml(key)}" name="${escapeHtml(key)}" type="number" data-type="number" value="${val !== undefined && val !== null ? escapeHtml(String(val)) : ""}"${minAttr}${maxAttr}${stepAttr}${req ? " required" : ""} />
          ${desc}
        </div>`;
      }

      const inputType = prop.format === "uri" || key.toLowerCase().includes("url") ? "url" : "text";
      return `<div class="field">
        <label for="f-${escapeHtml(key)}">${escapeHtml(labelText)}${reqTag}</label>
        <input id="f-${escapeHtml(key)}" name="${escapeHtml(key)}" type="${inputType}" data-type="string" value="${val !== undefined && val !== null ? escapeHtml(String(val)) : ""}"${req ? " required" : ""} />
        ${desc}
      </div>`;
    })
    .join("");

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <meta name="robots" content="noindex, nofollow" />
  <title>${escapeHtml(share.title)} | slingrun</title>
  <link rel="icon" type="image/svg+xml" href="/favicon.ico" />
  <link rel="preconnect" href="https://fonts.googleapis.com" />
  <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin />
  <link href="https://fonts.googleapis.com/css2?family=JetBrains+Mono:wght@400;500;600&family=Space+Grotesk:wght@500;600;700&display=swap" rel="stylesheet" />
  <style>${SHARED_STYLES}</style>
</head>
<body>
  <div class="wrap">
    <nav>
      <a class="brand" href="/">${BRAND_LOGO}<span>slingrun</span></a>
      <div class="nav-links">
        <a href="/app">my automations</a>
        <a href="/recipes">recipes</a>
      </div>
    </nav>
    <main>
      <div class="kicker">SHARED AUTOMATION · FREE TIER · 0 AI TOKENS</div>
      <h1>${escapeHtml(share.title)}</h1>
      <p class="lead">${escapeHtml(share.description)}</p>

      <div class="meta-row">
        <span class="pill ok">${escapeHtml(scheduleLabel)}</span>
        <span class="pill">Isolated copy · Your own private state</span>
        <span class="pill">Pause or delete anytime</span>
      </div>

      ${
        sampleJson
          ? `<div class="card">
        <div class="kicker" style="margin-bottom:8px;">EXAMPLE OUTPUT (SAMPLE)</div>
        <pre>${escapeHtml(sampleJson)}</pre>
      </div>`
          : ""
      }

      <div class="card card-hi">
        <h2>1. Configure your copy</h2>
        <form id="config-form">
          ${formFieldsHtml || `<p style="color:var(--dim);font-size:14px;">This automation needs no custom parameters — just choose your schedule below.</p>`}

          <div class="field">
            <label for="f-schedule">Run schedule</label>
            <select id="f-schedule" name="__cron">
              <option value="${escapeHtml(share.metadata.trigger.cron ?? "")}">Keep default (${escapeHtml(scheduleLabel)})</option>
              <option value="0 * * * *">Every hour</option>
              <option value="0 9 * * *">Daily at 9:00 AM UTC</option>
              <option value="0 9 * * 1-5">Weekdays (Mon–Fri) at 9:00 AM UTC</option>
              <option value="0 9 * * 1">Weekly (Monday) at 9:00 AM UTC</option>
              <option value="">Manual only (no automatic schedule)</option>
            </select>
          </div>

          ${
            share.source.includes("SLACK_WEBHOOK_URL") || share.source.includes("DISCORD_WEBHOOK_URL")
              ? `<div class="field">
            <label for="f-slack">Optional Slack or Discord alert webhook</label>
            <input id="f-slack" name="__webhook" type="url" placeholder="https://hooks.slack.com/services/... or https://discord.com/api/webhooks/..." />
            <div class="hint">Stored in your own account only. Inspect the workflow source below before entering a webhook — only activate links from creators you trust.</div>
          </div>`
              : `<input id="f-slack" name="__webhook" type="hidden" value="" />`
          }
          <div class="row" style="margin-top:14px;">
            <button class="btn secondary" id="preview-btn" type="button">Preview with my settings</button>
            <span style="font-family:var(--mono);font-size:11.5px;color:var(--muted);">dry-run · zero side effects</span>
          </div>
          <div id="preview-wrap" style="display:none;margin-top:12px;">
            <div class="kicker" id="preview-meta" style="margin-bottom:6px;">LIVE DRY-RUN PREVIEW</div>
            <pre id="preview-out"></pre>
          </div>
        </form>
      </div>

      <div class="card" id="auth-card">
        <h2>2. Sign in to activate your own copy</h2>
        <p style="font-size:13.5px;color:var(--dim);margin:0 0 14px;" id="auth-subtitle">
          Enter your email to get a 6-digit sign-in code. Your settings above are preserved automatically.
        </p>
        <div id="auth-step-email" class="row">
          <input id="auth-email" type="email" placeholder="you@company.com" style="flex:1;min-width:200px;" />
          <button class="btn secondary" id="send-code-btn" type="button">Send code</button>
        </div>
        <div id="auth-step-code" class="row" style="display:none;margin-top:10px;">
          <input id="auth-code" type="text" inputmode="numeric" maxlength="6" placeholder="6-digit code" style="flex:1;min-width:140px;font-family:var(--mono);letter-spacing:0.2em;" />
          <button class="btn" id="verify-code-btn" type="button">Verify &amp; sign in</button>
        </div>
        <div class="status-box" id="auth-status"></div>
      </div>

      <div class="card card-hi" id="activate-card" style="display:none;">
        <div class="row" style="justify-content:space-between;margin-bottom:14px;">
          <h2 style="margin:0;">2. Activate your copy</h2>
          <span class="pill ok" id="signed-in-pill"></span>
        </div>
        <button class="btn full" id="activate-btn" type="button">Start my automation →</button>
        <div class="status-box" id="activate-status"></div>
      </div>

      <details style="margin-top:20px;">
        <summary style="cursor:pointer;font-family:var(--mono);font-size:12px;color:var(--muted);">Inspect frozen workflow source (${escapeHtml(share.workflowId)}.ts)</summary>
        <pre style="margin-top:10px;">${escapeHtml(share.source)}</pre>
      </details>
    </main>
    <footer>
      <span>slingrun.com · Frozen snapshot · Editing creator code never alters your copy</span>
      <span><a href="/terms">terms</a> · <a href="/privacy">privacy</a> · <a href="/aup">acceptable use</a></span>
    </footer>
  </div>

  <script>
    const SHARE_ID = ${safeJsonForScript(share.id)};
    const STORAGE_KEY = "sr_share_draft_" + SHARE_ID;
    let activationKey = crypto.randomUUID ? crypto.randomUUID() : String(Date.now()) + "-" + Math.random().toString(16).slice(2);

    const form = document.getElementById("config-form");
    const authCard = document.getElementById("auth-card");
    const activateCard = document.getElementById("activate-card");
    const signedInPill = document.getElementById("signed-in-pill");
    const authStatus = document.getElementById("auth-status");
    const activateStatus = document.getElementById("activate-status");

    function showStatus(el, kind, msg) {
      el.className = "status-box " + kind;
      el.textContent = msg;
    }

    function collectDraft() {
      const input = {};
      for (const el of form.elements) {
        if (!el.name || el.name.startsWith("__")) continue;
        const t = el.dataset.type;
        if (t === "boolean") input[el.name] = Boolean(el.checked);
        else if (t === "number") input[el.name] = el.value === "" ? undefined : Number(el.value);
        else input[el.name] = el.value;
      }
      return {
        input,
        cron: document.getElementById("f-schedule").value,
        webhook: document.getElementById("f-slack").value.trim(),
      };
    }

    function restoreDraft() {
      try {
        const raw = sessionStorage.getItem(STORAGE_KEY);
        if (!raw) return;
        const draft = JSON.parse(raw);
        if (draft.input) {
          for (const el of form.elements) {
            if (!el.name || el.name.startsWith("__") || !(el.name in draft.input)) continue;
            if (el.dataset.type === "boolean") el.checked = Boolean(draft.input[el.name]);
            else if (draft.input[el.name] !== undefined) el.value = String(draft.input[el.name]);
          }
        }
        if (typeof draft.cron === "string") document.getElementById("f-schedule").value = draft.cron;
        if (typeof draft.webhook === "string") document.getElementById("f-slack").value = draft.webhook;
      } catch {}
    }

    form.addEventListener("input", () => {
      try { sessionStorage.setItem(STORAGE_KEY, JSON.stringify(collectDraft())); } catch {}
    });
    restoreDraft();

    async function checkAuth() {
      const res = await fetch("/v1/auth/me");
      if (res.ok) {
        const data = await res.json();
        authCard.style.display = "none";
        activateCard.style.display = "block";
        signedInPill.textContent = "Signed in as " + data.email;
      }
    }
    checkAuth();

    document.getElementById("send-code-btn").addEventListener("click", async () => {
      const email = document.getElementById("auth-email").value.trim();
      if (!email) return showStatus(authStatus, "err", "Enter a valid email address.");
      try { sessionStorage.setItem(STORAGE_KEY, JSON.stringify(collectDraft())); } catch {}
      const btn = document.getElementById("send-code-btn");
      btn.disabled = true;
      try {
        const res = await fetch("/v1/auth/email/start", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ email }),
        });
        const data = await res.json();
        if (!res.ok) return showStatus(authStatus, "err", data.error || "Could not send code.");
        document.getElementById("auth-step-code").style.display = "flex";
        showStatus(
          authStatus,
          "ok",
          data.devCode
            ? "Local dev mode code: " + data.devCode + " (enter below to sign in)"
            : "Check your inbox for a 6-digit code and enter it below.",
        );
      } finally {
        btn.disabled = false;
      }
    });

    document.getElementById("verify-code-btn").addEventListener("click", async () => {
      const email = document.getElementById("auth-email").value.trim();
      const code = document.getElementById("auth-code").value.trim();
      const btn = document.getElementById("verify-code-btn");
      btn.disabled = true;
      try {
        const res = await fetch("/v1/auth/email/verify", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ email, code }),
        });
        const data = await res.json();
        if (!res.ok) return showStatus(authStatus, "err", data.error || "Invalid code.");
        await checkAuth();
      } finally {
        btn.disabled = false;
      }
    });

    document.getElementById("preview-btn").addEventListener("click", async () => {
      if (!form.reportValidity()) return;
      const btn = document.getElementById("preview-btn");
      const wrap = document.getElementById("preview-wrap");
      const meta = document.getElementById("preview-meta");
      const out = document.getElementById("preview-out");
      btn.disabled = true;
      wrap.style.display = "block";
      meta.textContent = "RUNNING SAFE DRY-RUN PREVIEW...";
      out.textContent = "Executing with your settings (no alerts or state changes)...";
      try {
        const draft = collectDraft();
        const res = await fetch("/v1/shares/" + encodeURIComponent(SHARE_ID) + "/preview", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ input: draft.input }),
        });
        const data = await res.json();
        if (!res.ok || !data.ok) {
          meta.textContent = "PREVIEW ERROR";
          out.textContent = data.error || "Preview failed.";
          return;
        }
        meta.textContent = "LIVE PREVIEW · " + data.durationMs + "ms · 0 AI TOKENS · DRY-RUN";
        out.textContent = JSON.stringify(data.output, null, 2);
      } catch (err) {
        meta.textContent = "PREVIEW ERROR";
        out.textContent = String(err);
      } finally {
        btn.disabled = false;
      }
    });

    document.getElementById("activate-btn").addEventListener("click", async () => {
      if (!form.reportValidity()) return;
      const btn = document.getElementById("activate-btn");
      btn.disabled = true;
      showStatus(activateStatus, "info", "Creating your isolated copy...");
      try {
        const draft = collectDraft();
        const res = await fetch("/v1/shares/" + encodeURIComponent(SHARE_ID) + "/activate", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            input: draft.input,
            cron: draft.cron || null,
            alertWebhookUrl: draft.webhook || null,
            idempotencyKey: activationKey,
          }),
        });
        const data = await res.json();
        if (!res.ok) {
          showStatus(activateStatus, "err", data.error || "Activation failed.");
          btn.disabled = false;
          return;
        }
        try { sessionStorage.removeItem(STORAGE_KEY); } catch {}
        showStatus(activateStatus, "ok", "Activated! Redirecting to your dashboard...");
        window.location.href = "/app";
      } catch (err) {
        showStatus(activateStatus, "err", String(err));
        btn.disabled = false;
      }
    });
  </script>
</body>
</html>`;
}

export function renderDashboardHtml(): string {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <meta name="robots" content="noindex, nofollow" />
  <title>My Automations | slingrun</title>
  <link rel="icon" type="image/svg+xml" href="/favicon.ico" />
  <link rel="preconnect" href="https://fonts.googleapis.com" />
  <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin />
  <link href="https://fonts.googleapis.com/css2?family=JetBrains+Mono:wght@400;500;600&family=Space+Grotesk:wght@500;600;700&display=swap" rel="stylesheet" />
  <style>${SHARED_STYLES} [hidden]{display:none!important} #draft{border-color:#42745c;border-radius:15px} #draft pre{white-space:pre-wrap;overflow-wrap:anywhere} #draft-status{color:#83f5b5} #draft p{font-size:15px;line-height:1.55} .btn:not(.secondary,.danger){background:#83f5b5} </style>
</head>
<body>
  <div class="wrap">
    <nav>
      <a class="brand" href="/">${BRAND_LOGO}<span>slingrun</span></a>
      <div class="nav-links">
        <a href="/recipes">recipes</a>
        <button id="logout-btn" class="btn secondary sm" type="button" style="display:none;">Sign out</button>
      </div>
    </nav>
    <main>
      <div class="kicker">SLINGRUN // YOUR AUTOMATIONS</div>
      <h1>My Automations</h1>
      <p class="lead" id="dash-lead">Run, pause, or delete your active workflows from any device.</p>

      <section id="draft" class="card card-hi" hidden>
        <h2 id="draft-name">Your example</h2>
        <p id="draft-summary" style="line-height:1.6;overflow-wrap:anywhere"></p>
        <details id="draft-details" hidden>
          <summary style="cursor:pointer">Review TypeScript source</summary>
          <pre id="draft-source"></pre>
        </details>
        <p id="draft-status" role="status"></p>
        <pre id="draft-output" hidden></pre>
        <div class="row">
          <button class="btn" id="deploy-starter" hidden>Deploy and run now</button>
          <a class="btn secondary sm" href="/#examples" id="revise">Edit example</a>
          <a class="btn secondary sm" href="/app" id="dismiss">Discard</a>
        </div>
        <div id="publish" hidden>
          <p>Anyone with this link can see the calculator source and default values above. Check for private data before publishing. Recipients can activate independent copies.</p>
          <button class="btn" id="publish-btn">Publish public link</button>
          <p role="status" id="publish-status" style="overflow-wrap:anywhere"></p>
        </div>
      </section>
      <div class="card card-hi" id="login-card" style="display:none;">
        <h2>Sign in with email</h2>
        <div class="row">
          <input id="login-email" type="email" placeholder="you@company.com" style="flex:1;min-width:200px;" />
          <button id="login-send" class="btn secondary" type="button">Send code</button>
        </div>
        <div id="login-code-row" class="row" style="display:none;margin-top:10px;">
          <input id="login-code" type="text" inputmode="numeric" maxlength="6" placeholder="6-digit code" style="flex:1;min-width:140px;font-family:var(--mono);letter-spacing:0.2em;" />
          <button id="login-verify" class="btn" type="button">Sign in</button>
        </div>
        <div class="status-box" id="login-status"></div>
      </div>

      <div id="dash-content" style="display:none;">
        <div id="wf-list"></div>
        <div class="card" style="margin-top:20px;">
          <div class="row" style="justify-content:space-between;margin-bottom:12px;">
            <h2 style="margin:0;">Recent Runs</h2>
            <button id="refresh-btn" class="btn secondary sm" type="button">Refresh</button>
          </div>
          <div id="runs-list" style="font-size:13px;color:var(--dim);">Loading...</div>
        </div>
      </div>
    </main>
    <footer>
      <span>slingrun.com · Fair Source (FSL-1.1-ALv2)</span>
      <span><a href="/terms">terms</a> · <a href="/privacy">privacy</a> · <a href="/aup">acceptable use</a></span>
    </footer>
  </div>

  <script>
    const loginCard = document.getElementById("login-card");
    const loginStatus = document.getElementById("login-status");
    const dashContent = document.getElementById("dash-content");
    const logoutBtn = document.getElementById("logout-btn");
    const wfList = document.getElementById("wf-list");
    const runsList = document.getElementById("runs-list");
    let currentTenant = null;

    function el(tag, attrs, text) {
      const node = document.createElement(tag);
      if (attrs) Object.assign(node, attrs);
      if (text !== undefined) node.textContent = text;
      return node;
    }

    function showStatus(box, kind, msg) {
      box.className = "status-box " + kind;
      box.textContent = msg;
    }

    const byId = id => document.getElementById(id);
    const requested = new URLSearchParams(location.search).get("starter");
    const deploy = byId("deploy-starter");
    const feedback = byId("draft-status");
    let starter, draft;
    async function send(path, body, headers = {}) {
      const response = await fetch(path, {
        method: "POST", headers: { "content-type": "application/json", ...headers },
        body: JSON.stringify(body)
      });
      const result = await response.json();
      if (!response.ok) throw Error(result.error || "Request failed. Please try again.");
      return result;
    }
    async function reviewDraft() {
      if (!requested) return;
      byId("draft").hidden = false;
      document.querySelector("h1").textContent = "Review your workflow";
      byId("dash-lead").textContent = "Sign in to save your settings. You decide when to deploy.";
      try {
        draft = JSON.parse(sessionStorage.getItem("sr.draft"));
        if (!draft || draft.kind !== requested) throw Error("This draft is unavailable. Choose an example in this tab.");
        starter = (await send("/v1/demo/starter",draft)).recipe;
        const input = starter.defaultInput;
        byId("draft-name").textContent = starter.name;
        byId("draft-summary").textContent = requested === "schedule"
          ? input.report + " · Every day at " + String(draft.hour).padStart(2,"0") + ":00 UTC. Returns yesterday’s UTC boundaries."
          : requested === "share"
          ? input.hours + " hours × " + input.hourlyRate + " · " + input.depositPercent + "% deposit. Runs on demand. Sharing is optional."
          : input.url + " · " + input.selector + " · Reads this public page now and hourly. Alerts require a configured webhook.";
        byId("draft-details").hidden = false;
        byId("draft-source").textContent = starter.source;
        feedback.textContent = "Uses one workflow slot. You can delete it from your dashboard.";
      } catch (error) {
        feedback.textContent = error.message;
      }
    }
    byId("dismiss").onclick = () => sessionStorage.removeItem("sr.draft");
    deploy.onclick = async () => {
      deploy.disabled = true;
      feedback.textContent = "Deploying…";
      let created = false;
      try {
        await send("/v1/deploy", { source: starter.source }, { "if-none-match":"*" });
        created = true;
        deploy.hidden = true;
        byId("revise").hidden = true;
        byId("dismiss").textContent = "Done";
        feedback.textContent = "Deployed. Running your workflow…";
        const result = await send("/t/" + encodeURIComponent(currentTenant) + "/run/" + starter.slug, starter.defaultInput);
        feedback.textContent = "First run succeeded · " + result.durationMs + " ms";
        byId("draft-output").textContent = JSON.stringify(result.output, null, 2);
        byId("draft-output").hidden = false;
      } catch (error) {
        feedback.textContent = (created ? "Deployed. Check Recent Runs and retry with Run now. " : "") + error.message;
        deploy.disabled = false;
      }
      if (created) await loadDashboard();
    };
    byId("publish-btn").onclick = async event => {
      const button = event.currentTarget;
      button.disabled = true;
      const status = byId("publish-status");
      status.textContent = "Publishing…";
      try {
        const link = await send("/v1/shares", { source: starter.source, title: starter.name });
        const anchor = el("a", {href:link.shareUrl, style:"text-decoration:underline"},link.shareUrl);
        status.replaceChildren(anchor);
        const copy = el("button",{className:"btn secondary sm"},"Copy link");
        copy.onclick = async () => {
          try { await navigator.clipboard.writeText(link.shareUrl); copy.textContent = "Copied"; }
          catch { copy.textContent = "Select the link above to copy"; }
        };
        button.replaceWith(copy);
      } catch (error) {
        status.textContent = error.message;
        button.disabled = false;
      }
    };
    async function refreshRunsOnly() {
      const runsRes = await fetch("/v1/runs?limit=20");
      if (!runsRes.ok) return;
      const runsData = await runsRes.json();
      renderRuns(runsData.runs || []);
    }

    function renderRuns(runs) {
      runsList.textContent = "";
      if (!runs.length) {
        runsList.textContent = "No runs recorded yet.";
        return;
      }
      for (const run of runs) {
        const item = el("div", { style: "padding:10px 0;border-bottom:1px solid var(--border);" });
        const top = el("div", { className: "row", style: "justify-content:space-between;" });
        const st = el("span", { className: run.status === "ok" ? "pill ok" : "pill err" }, String(run.status).toUpperCase());
        top.appendChild(el("span", { style: "font-family:var(--mono);font-size:12.5px;color:var(--fg);" }, run.workflowId + " · " + run.trigger + " · " + run.durationMs + "ms"));
        top.appendChild(st);
        item.appendChild(top);
        item.appendChild(el("div", { style: "font-family:var(--mono);font-size:11px;color:var(--muted);margin-top:4px;" }, run.createdAt));
        if (run.error) item.appendChild(el("div", { style: "color:var(--red);font-size:12px;margin-top:4px;" }, run.error));
        runsList.appendChild(item);
      }
    }

    async function loadDashboard() {
      const me = await fetch("/v1/auth/me");
      if (!me.ok) {
        loginCard.style.display = "block";
        dashContent.style.display = "none";
        logoutBtn.style.display = "none";
        return;
      }
      const user = await me.json();
      currentTenant = user.tenant;
      loginCard.style.display = "none";
      dashContent.style.display = "block";
      logoutBtn.style.display = "inline-flex";
      document.getElementById("dash-lead").textContent = "Signed in as " + user.email + " (" + user.tenant + ").";

      const [wfRes, runsRes] = await Promise.all([fetch("/v1/workflows"), fetch("/v1/runs?limit=20")]);
      const wfData = await wfRes.json();
      const runsData = await runsRes.json();

      wfList.textContent = "";
      if (!wfRes.ok || !Array.isArray(wfData.workflows)) {
        wfList.appendChild(el("p", {}, "Could not load your workflows. Refresh to try again."));
        return;
      }
      if (starter) {
        const exists = wfData.workflows.some(w => w.id === starter.slug);
        deploy.hidden = exists;
        if (exists && !deploy.disabled) feedback.textContent = "This workflow ID already exists. Your existing copy is unchanged.";
        byId("publish").hidden = requested !== "share";
      }
      if (wfData.workflows.length === 0 && !requested) {
        const empty = el("div", { className: "card" });
        empty.appendChild(el("strong", {}, "Schedule your first report"));
        empty.appendChild(el("p", {}, "Daily reporting window calculates yesterday’s UTC dates at 08:00 UTC each day. It uses one workflow slot and makes no network calls. You can pause or delete it here."));
        empty.appendChild(el("p", {}, "After deployment choose Run now to see the dates immediately."));
        const start = el("button", { className: "btn sm", type: "button" }, "Deploy daily report");
        const actions = el("div", { className: "row" });
        actions.appendChild(start);
        actions.appendChild(el("a", { href: "/r/daily-window" }, "Review source"));
        actions.appendChild(el("a", { href: "/recipes" }, "Other recipes"));
        empty.appendChild(actions);
        const feedback = el("p", { role: "status" });
        empty.appendChild(feedback);
        start.addEventListener("click", async () => {
          start.disabled = true;
          feedback.textContent = "Deploying daily report…";
          try {
            const recipeResponse = await fetch("/v1/recipes/daily-window");
            if (!recipeResponse.ok) throw Error("Could not load the recipe.");
            const { recipe } = await recipeResponse.json();
            const response = await fetch("/v1/deploy", {
              method: "POST",
              headers: { "content-type": "application/json", "if-none-match": "*" },
              body: JSON.stringify({ source: recipe.source }),
            });
            if (!response.ok) throw Error((await response.json()).error || "Deployment failed.");
            await loadDashboard();
          } catch (error) {
            feedback.textContent = error.message + " Refresh to check your workflows before retrying.";
            start.disabled = false;
          }
        });
        wfList.appendChild(empty);
      } else {
        for (const wf of wfData.workflows) {
          const card = el("div", { className: "card card-hi" });
          const head = el("div", { className: "row", style: "justify-content:space-between;margin-bottom:8px;" });
          head.appendChild(el("strong", { style: "font-family:var(--display);font-size:17px;" }, wf.id));
          head.appendChild(el("span", { className: wf.paused ? "pill warn" : "pill ok" }, wf.paused ? "PAUSED" : (wf.trigger?.cron ? "ACTIVE · " + wf.trigger.cron : "ACTIVE")));
          card.appendChild(head);
          card.appendChild(el("p", { style: "margin:0 0 8px;font-size:13.5px;color:var(--dim);" }, wf.description || ""));
          if (wf.nextRunAt && !wf.paused) {
            card.appendChild(el("div", { style: "font-family:var(--mono);font-size:11.5px;color:var(--muted);margin-bottom:12px;" }, "Next run: " + new Date(wf.nextRunAt).toLocaleString()));
          }

          const actions = el("div", { className: "row" });
          const runBtn = el("button", { className: "btn sm", type: "button" }, "Run now");
          const editBtn = el("button", { className: "btn secondary sm", type: "button" }, "Edit settings");
          const toggleBtn = el("button", { className: "btn secondary sm", type: "button" }, wf.paused ? "Resume schedule" : "Pause schedule");
          const delBtn = el("button", { className: "btn danger sm", type: "button" }, "Delete");
          const outBox = el("pre", { style: "display:none;margin-top:12px;" });

          const editPanel = el("div", { style: "display:none;margin-top:14px;padding-top:14px;border-top:1px solid var(--border);" });
          const editForm = el("form");
          const props = (wf.inputSchema && wf.inputSchema.properties) || {};
          const curDefaults = (wf.trigger && wf.trigger.defaultInput) || {};
          for (const [k, prop] of Object.entries(props)) {
            const fieldWrap = el("div", { className: "field" });
            const curVal = curDefaults[k] !== undefined ? curDefaults[k] : prop.default;
            if (prop.type === "boolean") {
              const lbl = el("label", { className: "check-row" });
              const cb = el("input", { type: "checkbox", name: k, checked: Boolean(curVal) });
              cb.dataset.type = "boolean";
              lbl.appendChild(cb);
              lbl.appendChild(el("span", {}, k));
              fieldWrap.appendChild(lbl);
            } else {
              fieldWrap.appendChild(el("label", {}, k));
              const inp = el("input", {
                type: prop.type === "number" || prop.type === "integer" ? "number" : "text",
                name: k,
                value: curVal !== undefined && curVal !== null ? String(curVal) : "",
              });
              if (prop.type === "number") inp.step = "any";
              inp.dataset.type = prop.type === "number" || prop.type === "integer" ? "number" : "string";
              fieldWrap.appendChild(inp);
            }
            editForm.appendChild(fieldWrap);
          }
          const schedWrap = el("div", { className: "field" });
          schedWrap.appendChild(el("label", {}, "Schedule (5-field cron, or leave blank for manual)"));
          const schedInp = el("input", { type: "text", name: "__cron", value: (wf.trigger && wf.trigger.cron) || "", placeholder: "0 9 * * 1-5" });
          schedWrap.appendChild(schedInp);
          editForm.appendChild(schedWrap);

          const saveBtn = el("button", { className: "btn sm", type: "submit" }, "Save changes");
          editForm.appendChild(saveBtn);
          editForm.addEventListener("submit", async (e) => {
            e.preventDefault();
            saveBtn.disabled = true;
            const nextInput = {};
            for (const f of editForm.elements) {
              if (!f.name || f.name.startsWith("__")) continue;
              if (f.dataset.type === "boolean") nextInput[f.name] = Boolean(f.checked);
              else if (f.dataset.type === "number") nextInput[f.name] = f.value === "" ? undefined : Number(f.value);
              else nextInput[f.name] = f.value;
            }
            const r = await fetch("/v1/workflows/" + encodeURIComponent(wf.id) + "/config", {
              method: "PATCH",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ input: nextInput, cron: schedInp.value.trim() || null }),
            });
            const j = await r.json().catch(() => ({}));
            if (!r.ok) {
              outBox.style.display = "block";
              outBox.textContent = "Error saving: " + (j.error || r.status);
              saveBtn.disabled = false;
              return;
            }
            loadDashboard();
          });
          editPanel.appendChild(editForm);

          editBtn.addEventListener("click", () => {
            editPanel.style.display = editPanel.style.display === "none" ? "block" : "none";
          });

          runBtn.addEventListener("click", async () => {
            runBtn.disabled = true;
            outBox.style.display = "block";
            outBox.textContent = "Running in isolated container...";
            const r = await fetch("/t/" + encodeURIComponent(currentTenant) + "/run/" + encodeURIComponent(wf.id), {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify(wf.trigger?.defaultInput ?? {}),
            });
            const j = await r.json();
            outBox.textContent = JSON.stringify(j.output ?? j.error ?? j, null, 2);
            runBtn.disabled = false;
            refreshRunsOnly();
          });

          toggleBtn.addEventListener("click", async () => {
            toggleBtn.disabled = true;
            const action = wf.paused ? "resume" : "pause";
            const r = await fetch("/v1/workflows/" + encodeURIComponent(wf.id) + "/" + action, { method: "POST" });
            if (!r.ok) {
              const j = await r.json().catch(() => ({}));
              outBox.style.display = "block";
              outBox.textContent = "Error: " + (j.error || "Request failed (sign in again if session expired).");
              toggleBtn.disabled = false;
              return;
            }
            loadDashboard();
          });

          delBtn.addEventListener("click", async () => {
            if (!confirm("Delete " + wf.id + " permanently?")) return;
            delBtn.disabled = true;
            const r = await fetch("/v1/workflows/" + encodeURIComponent(wf.id), { method: "DELETE" });
            if (!r.ok) {
              const j = await r.json().catch(() => ({}));
              outBox.style.display = "block";
              outBox.textContent = "Error: " + (j.error || "Delete failed.");
              delBtn.disabled = false;
              return;
            }
            loadDashboard();
          });

          actions.appendChild(runBtn);
          actions.appendChild(editBtn);
          actions.appendChild(toggleBtn);
          actions.appendChild(delBtn);
          card.appendChild(actions);
          card.appendChild(editPanel);
          card.appendChild(outBox);
          wfList.appendChild(card);
        }
      }

      renderRuns(runsData.runs || []);
    }

    document.getElementById("login-send").addEventListener("click", async () => {
      const email = document.getElementById("login-email").value.trim();
      const res = await fetch("/v1/auth/email/start", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ email }),
      });
      const data = await res.json();
      if (!res.ok) return showStatus(loginStatus, "err", data.error || "Could not send code.");
      document.getElementById("login-code-row").style.display = "flex";
      showStatus(loginStatus, "ok", data.devCode ? "Dev code: " + data.devCode : "Code sent! Check your email.");
    });

    document.getElementById("login-verify").addEventListener("click", async () => {
      const email = document.getElementById("login-email").value.trim();
      const code = document.getElementById("login-code").value.trim();
      const res = await fetch("/v1/auth/email/verify", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ email, code, starter: Boolean(starter) }),
      });
      const data = await res.json();
      if (!res.ok) return showStatus(loginStatus, "err", data.error || "Invalid code.");
      loadDashboard();
    });

    logoutBtn.addEventListener("click", async () => {
      await fetch("/v1/auth/logout", { method: "POST" });
      sessionStorage.removeItem("sr.draft");
      location.replace("/app");
    });

    document.getElementById("refresh-btn").addEventListener("click", loadDashboard);
    reviewDraft().then(loadDashboard).catch(() => {
      byId("dash-lead").textContent = "Could not load your account. Refresh to retry.";
    });
  </script>
</body>
</html>`;
}
