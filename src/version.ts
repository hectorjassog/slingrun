import { readFileSync } from "node:fs";

// Both src/ and dist/ sit one level below the package manifest.
export const VERSION: string = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version;
