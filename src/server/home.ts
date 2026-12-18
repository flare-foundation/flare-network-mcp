import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

/** The launch page, favicon, and media. Edit them in public/; they are plain static files. */
export const publicDir = fileURLToPath(new URL("../../public/", import.meta.url));

/** Reads the page and favicon once when the HTTP server starts. stdio never loads them. Video is streamed, not buffered. */
export function readPublicFiles() {
  return {
    homePage: readFileSync(`${publicDir}index.html`),
    favicon: readFileSync(`${publicDir}favicon.svg`),
  };
}
