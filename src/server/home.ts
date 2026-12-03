import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

/** The public page and favicon. Edit them in public/; they are plain static files. */
const PUBLIC_DIR = fileURLToPath(new URL("../../public/", import.meta.url));

/** Reads public/ once when the HTTP server starts. stdio never loads it. */
export function readPublicFiles() {
  return {
    homePage: readFileSync(`${PUBLIC_DIR}index.html`),
    favicon: readFileSync(`${PUBLIC_DIR}favicon.svg`),
  };
}
