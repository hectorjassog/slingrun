# Release notes

## 0.6.2

**Breaking change for hosted webhook callers.** Existing URLs now require the owner bearer token or a scoped signature. Follow [the migration guide](SECURITY.md) before upgrading. Signed delivery returns a receipt without workflow output. Keys support rotation and revocation.

- Public controllers require isolated workers for tenant code. Inspection and execution share per-tenant and global limits. A failed startup check pauses hosting. Local loopback development is for trusted code.
- Cloud page extraction uses static HTML. HTTP and notification destinations are checked before connecting. Redirects are disabled and response sizes are bounded.
- Oversized requests return JSON with HTTP 413. Cron no longer runs the partial minute on startup.
- Self-hosters should review [deployment and rollback](DEPLOY.md), including the separate opt-in for instant registration.

## 0.6.1

### Watchers

- Verify selector watches before writing the workflow, saving alert settings or deploying. A failed check exits nonzero and preserves existing source even with `--force`.
- Existing files require explicit replacement. Use `--id` for a second watch. URLs containing a query, non-default port or fragment now include a short suffix in the generated ID. To update an older deployment, reuse its original ID.
- The price template, example and both pricing recipes read the first price heading on Slingrun. Empty results and unsuccessful HTTP responses stop the run before state changes. Existing generated files are unchanged.
- Static extraction skips script source and comments, matches class names and descendants, and explains when JavaScript rendering may be needed. Playwright remains optional.

### CLI and integrations

- Unknown options, missing arguments and unsupported intervals give actionable errors. Use `1h` for an hourly watch.
- With `test --json`, read failure details from `error.message`. Earlier workflow failures returned a string. Persisted run records are unchanged.
- `--version`, demo output, MCP server metadata and cloud health use the package version. Generated npx MCP configuration pins that version and honors the selected directory.

### Website and cloud

- The demo distinguishes target HTTP errors from successful extraction. It omits deployment commands on failure and only records successful nonempty results.
- Selector verification starts a new cache on upgrade. Previous records lack target status and stay in the old table for rollback. No tenant workflows or state are migrated.
- The free-tier error explains how to update a workflow at capacity. Recipe, guide, comparison and policy pages now include social preview images.
