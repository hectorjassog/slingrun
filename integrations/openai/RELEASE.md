# Directory release

The hosted plugin uses only the public, read-only Slingrun Cloud endpoint at `/mcp`. Keep this ZIP separate from the CLI skill and the tracked Claude plugin. Never package account tokens. Public calls accept recipe identifiers and numeric UTC schedules only.

The separate `/mcp/manage` route requires an existing Cloud bearer token and only returns the owner's workflow and run status. Use a trusted client over HTTPS. Do not give a full Cloud token to directory clients. Deployment, sharing and changes remain in the local management adapter.

Run `npm run build`, then `node scripts/directory-demo.mjs` with rsvg-convert and ffmpeg available to regenerate the video from loopback HTTP calls. The recording replays the submitted review cases, not an interactive ChatGPT session. Run `npm run typecheck`, `npm test` and `bash scripts/package-directory.sh`. Upload the resulting ZIP from .slingrun using the verified publisher. The server reads the public domain challenge from OPENAI_APPS_CHALLENGE. Keep existing domain claims intact.

After deployment run `node scripts/directory-demo.mjs --verify-live` and verify the walkthrough URL. Check the portal for findings before submitting. The listing is public only after approval and publication.
