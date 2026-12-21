import { readFileSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";

const PUBLIC_DIR = fileURLToPath(new URL("../../public/", import.meta.url));

const MEDIA_FILES: ReadonlyArray<readonly [string, string]> = [
  ["flare-mcp-use-cases-16x9.mp4", "video/mp4"],
  ["flare-mcp-use-cases-1x1.mp4", "video/mp4"],
  ["flare-mcp-use-cases-16x9-light.mp4", "video/mp4"],
  ["flare-mcp-use-cases-1x1-light.mp4", "video/mp4"],
  ["poster-16x9.jpg", "image/jpeg"],
  ["poster-1x1.jpg", "image/jpeg"],
  ["poster-16x9-light.jpg", "image/jpeg"],
  ["poster-1x1-light.jpg", "image/jpeg"],
];

export type MediaFile = { file: string; type: string; size: number };

export function readPublicFiles() {
  return {
    homePage: readFileSync(`${PUBLIC_DIR}index.html`),
    favicon: readFileSync(`${PUBLIC_DIR}favicon.svg`),
    media: new Map<string, MediaFile>(
      MEDIA_FILES.map(([name, type]) => {
        const file = `${PUBLIC_DIR}media/${name}`;
        return [`/media/${name}`, { file, type, size: statSync(file).size }];
      }),
    ),
  };
}
