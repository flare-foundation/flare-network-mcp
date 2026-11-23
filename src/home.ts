/** Flare mark from the Developer Hub navbar icon (`static/img/ui/flare-icon.light.svg`). */
export const FAVICON_SVG = `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 425.2 425.2">
<path fill="#e62058" d="M299.96,168.13l-177.15-.13c-48.29,0-88.46,38.19-89.72,87.28-.03,1.31,1.04,2.39,2.36,2.4l177.15,.11v.03c48.29,0,88.46-38.19,89.72-87.28,.03-1.31-1.04-2.39-2.36-2.4Z"/>
<path fill="#e62058" d="M389.74,33.65l-266.93-.13c-48.29,0-88.46,38.19-89.72,87.28-.03,1.31,1.04,2.39,2.36,2.4l266.93,.11v.03c48.29,0,88.46-38.19,89.72-87.28,.03-1.31-1.04-2.39-2.36-2.4Z"/>
<circle fill="#e62058" cx="77.98" cy="346.79" r="44.89" transform="translate(-126.77 56.24) rotate(-22.5)"/>
</svg>`;

const MARK = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 425.2 425.2" width="32" height="32" aria-hidden="true">
<path fill="#e62058" d="M299.96,168.13l-177.15-.13c-48.29,0-88.46,38.19-89.72,87.28-.03,1.31,1.04,2.39,2.36,2.4l177.15,.11v.03c48.29,0,88.46-38.19,89.72-87.28,.03-1.31-1.04-2.39-2.36-2.4Z"/>
<path fill="#e62058" d="M389.74,33.65l-266.93-.13c-48.29,0-88.46,38.19-89.72,87.28-.03,1.31,1.04,2.39,2.36,2.4l266.93,.11v.03c48.29,0,88.46-38.19,89.72-87.28,.03-1.31-1.04-2.39-2.36-2.4Z"/>
<circle fill="#e62058" cx="77.98" cy="346.79" r="44.89" transform="translate(-126.77 56.24) rotate(-22.5)"/>
</svg>`;

const GUIDE = "https://dev.flare.network/network/guides/flare-mcp-server";
const ASSET = "https://dev.flare.network/img/ui";

const escapeHtml = (value: string) =>
  value.replace(/[&<>"']/g, (char) => {
    switch (char) {
      case "&":
        return "&amp;";
      case "<":
        return "&lt;";
      case ">":
        return "&gt;";
      case '"':
        return "&quot;";
      default:
        return "&#39;";
    }
  });

/** Developer Hub protocol icon. The visible file follows the page theme, not only the system. */
const icon = (name: string) => `<span class="proto">
<img class="for-light" src="${ASSET}/${name}.light.svg" alt="" width="28" height="28">
<img class="for-dark" src="${ASSET}/${name}.dark.svg" alt="" width="28" height="28">
</span>`;

const THEME_BUTTON = `<button type="button" id="theme">
<svg class="for-light" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true"><path d="M21 14.5A8.5 8.5 0 1 1 9.5 3 7 7 0 0 0 21 14.5z"/></svg>
<svg class="for-dark" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true"><circle cx="12" cy="12" r="4"/><path d="M12 3v2M12 19v2M3 12h2M19 12h2M5.6 5.6l1.4 1.4M17 17l1.4 1.4M5.6 18.4 7 17M17 7l1.4-1.4"/></svg>
<span class="sr">Switch theme</span>
</button>`;

const copyButton = (id: string, what: string) =>
  `<button type="button" data-copy="${id}"><span class="label">Copy</span><span class="sr"> ${what}</span></button>`;

const prompt = (name: string, id: string, text: string) => `<li>
${icon(name)}
<p id="${id}">${escapeHtml(text)}</p>
${copyButton(id, "prompt")}
</li>`;

const PUBLIC_URL = "https://mcp.flare.network";

/** Public page for GET /. Setup examples always use the hosted server. */
export function homePage(): string {
  const url = PUBLIC_URL;
  const claude = `claude mcp add --transport http flare ${url}`;
  const cursor = `{
  "mcpServers": {
    "flare": {
      "type": "http",
      "url": "${url}"
    }
  }
}`;
  const desktop = `{
  "mcpServers": {
    "flare": {
      "command": "npx",
      "args": ["-y", "mcp-remote", "${url}"]
    }
  }
}`;

  return `<!DOCTYPE html>
<html lang="en">
<head>
<script>
(function () {
  var stored = null;
  try { stored = localStorage.getItem("theme"); } catch (e) {}
  var theme = stored === "light" || stored === "dark" ? stored : (matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light");
  document.documentElement.setAttribute("data-theme", theme);
})();
</script>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark">
<meta name="description" content="Connect the Flare MCP server to Claude, Cursor, and other AI tools to read Flare state, search the docs, and build unsigned transactions.">
<title>Flare MCP Server</title>
<link rel="icon" href="/favicon.ico" type="image/svg+xml">
<link rel="preconnect" href="https://dev.flare.network" crossorigin>
<style>
  @font-face {
    font-family: "Satoshi";
    src: url("https://dev.flare.network/fonts/Satoshi/Satoshi-Variable.woff2") format("woff2");
    font-display: swap;
  }
  :root, html[data-theme="light"] {
    color-scheme: light;
    --bg: #ffffff;
    --nav: #fbfbfb;
    --ink: #1c1e21;
    --muted: #777777;
    --code: #f6f8fa;
    --chip: #fff1f3;
    --button: #f5f6f7;
    --button-border: #dadde1;
    --primary: #e62058;
    --primary-dark: #d01055;
  }
  html[data-theme="dark"] {
    color-scheme: dark;
    --bg: #000000;
    --nav: #050000;
    --ink: #f0f0f0;
    --muted: #ababab;
    --code: #1d1d1d;
    --chip: #34101c;
    --button: #1d1d1d;
    --button-border: rgba(255, 255, 255, 0.14);
  }
  @media (prefers-color-scheme: dark) {
    :root:not([data-theme]) {
      color-scheme: dark;
      --bg: #000000;
      --nav: #050000;
      --ink: #f0f0f0;
      --muted: #ababab;
      --code: #1d1d1d;
      --chip: #34101c;
      --button: #1d1d1d;
      --button-border: rgba(255, 255, 255, 0.14);
    }
  }
  * { box-sizing: border-box; }
  html { background: var(--bg); }
  body {
    margin: 0;
    color: var(--ink);
    background: var(--bg);
    font-family: Satoshi, "Avenir Next", "Segoe UI", sans-serif;
    font-size: 1.0625rem;
    line-height: 1.55;
    font-weight: 450;
  }
  a { color: var(--primary); }
  a:hover { color: var(--primary-dark); }
  :focus-visible { outline: 2px solid var(--primary); outline-offset: 3px; }
  header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 1rem;
    min-height: 5.5rem;
    padding: 1rem 2rem;
    background: var(--nav);
  }
  .brand {
    display: flex;
    align-items: center;
    gap: 0.65rem;
    color: var(--ink);
    font-size: 1.125rem;
    font-weight: 580;
    text-decoration: none;
  }
  .brand:hover { color: var(--ink); }
  .nav-end { display: flex; align-items: center; gap: 0.75rem; }
  header .guide { color: var(--muted); font-weight: 500; text-decoration: none; }
  header .guide:hover { color: var(--primary); }
  #theme {
    display: grid;
    place-items: center;
    width: 2.25rem;
    height: 2.25rem;
    padding: 0;
  }
  #theme svg { width: 1.15rem; height: 1.15rem; grid-area: 1 / 1; }
  .for-dark { display: none; }
  html[data-theme="dark"] .for-light { display: none; }
  html[data-theme="dark"] .for-dark { display: block; }
  main {
    width: min(42rem, calc(100% - 2.5rem));
    margin: 0 auto;
    padding: 2.75rem 0 4rem;
  }
  h1 { margin: 0; font-size: 2.2rem; font-weight: 450; letter-spacing: -0.02em; line-height: 1.15; }
  h2 { margin: 2.75rem 0 0.35rem; font-size: 1.6rem; font-weight: 450; letter-spacing: -0.02em; }
  h3 { margin: 1.6rem 0 0.45rem; font-size: 1.2rem; font-weight: 580; }
  p { margin: 0.85rem 0 0; }
  .lead { max-width: 40rem; }
  .note { color: var(--muted); }
  code, pre { font-family: ui-monospace, "SFMono-Regular", Menlo, Consolas, monospace; }
  code {
    font-size: 0.85em;
    background: var(--code);
    border-radius: 0.4rem;
    padding: 0.12rem 0.35rem;
  }
  .host { display: flex; flex-wrap: wrap; align-items: center; gap: 0.55rem 0.7rem; }
  .host code { font-size: 0.95rem; }
  .block { position: relative; margin-top: 0.45rem; background: var(--code); border-radius: 0.625rem; }
  pre { margin: 0; padding: 1rem 5rem 1rem 1rem; overflow: auto; font-size: 0.85rem; line-height: 1.5; }
  pre code { background: none; padding: 0; font-size: inherit; }
  button {
    appearance: none;
    border: 1px solid var(--button-border);
    border-radius: 0.625rem;
    background: var(--button);
    color: var(--ink);
    font: inherit;
    font-size: 0.9rem;
    font-weight: 500;
    line-height: 1;
    padding: 0.45rem 0.7rem;
    cursor: pointer;
  }
  button:hover { border-color: var(--primary); }
  .block button { position: absolute; top: 0.55rem; right: 0.55rem; }
  .asks { list-style: none; margin: 1rem 0 0; padding: 0; display: grid; gap: 0.6rem; }
  .asks li {
    display: grid;
    grid-template-columns: 1.75rem minmax(0, 1fr) auto;
    gap: 0.75rem;
    align-items: center;
    background: var(--chip);
    border-radius: 0.625rem;
    padding: 0.7rem 0.75rem;
  }
  .asks p { margin: 0; }
  .proto { width: 1.75rem; height: 1.75rem; }
  .proto img { width: 1.75rem; height: 1.75rem; object-fit: contain; }
  footer { margin-top: 2.5rem; color: var(--muted); }
  footer a { font-weight: 580; }
  .sr {
    position: absolute;
    width: 1px;
    height: 1px;
    padding: 0;
    margin: -1px;
    overflow: hidden;
    clip: rect(0, 0, 0, 0);
    white-space: nowrap;
    border: 0;
  }
  @media (max-width: 640px) {
    header { padding: 1rem 1.25rem; min-height: 4.5rem; }
    h1 { font-size: 1.85rem; }
    .asks li { grid-template-columns: 1.75rem minmax(0, 1fr); }
    .asks button { grid-column: 2; justify-self: start; }
  }
</style>
</head>
<body>
<header>
  <a class="brand" href="https://dev.flare.network/">${MARK}Developer Hub</a>
  <div class="nav-end">${THEME_BUTTON}<a class="guide" href="${GUIDE}">Guide</a></div>
</header>
<main>
  <h1>Flare MCP Server</h1>
  <p class="lead">The Flare MCP server connects an AI client to live Flare data. It searches the Developer Hub, reads chain and protocol state, and builds unsigned transactions for FTSO, FDC, FAssets, Smart Accounts, and FCC.</p>
  <p class="host">The server is hosted at <code id="endpoint">${url}</code> ${copyButton("endpoint", "server URL")}</p>
  <p class="note">Streamable HTTP. JSON responses. No API key.</p>

  <h2>Setup</h2>
  <h3>Claude Code</h3>
  <div class="block">
    <pre id="claude"><code>${claude}</code></pre>
    ${copyButton("claude", "Claude Code command")}
  </div>
  <h3>Cursor</h3>
  <p class="note">Add this to <code>~/.cursor/mcp.json</code>.</p>
  <div class="block">
    <pre id="cursor"><code>${cursor}</code></pre>
    ${copyButton("cursor", "Cursor config")}
  </div>
  <h3>Claude Desktop</h3>
  <p class="note">Claude Desktop starts a local command, so connect it with mcp-remote. On macOS the file is <code>~/Library/Application Support/Claude/claude_desktop_config.json</code>. On Windows it is <code>%APPDATA%\\Claude\\claude_desktop_config.json</code>. Restart Claude Desktop after saving it.</p>
  <div class="block">
    <pre id="desktop"><code>${desktop}</code></pre>
    ${copyButton("desktop", "Claude Desktop config")}
  </div>

  <h2>What you can ask</h2>
  <p>Ask in plain language. <code>flare</code> is Flare Mainnet and <code>coston2</code> is the testnet. When a question needs a transaction, say that you will sign it yourself.</p>
  <ul class="asks">
    ${prompt("ftso", "ask-price", "What is the current FLR/USD price on Flare Mainnet?")}
    ${prompt("fassets", "ask-fxrp", "List FXRP agents on Flare that have free collateral, and include their fees.")}
    ${prompt("fdc", "ask-fdc", "What does an XRPPayment attestation prove, and which request fields does it need?")}
    ${prompt("network", "ask-chain", "Is Flare Mainnet synced, and what are the latest block and the current FSP voting round?")}
  </ul>

  <footer>
    <p>Tools named <code>*_build_*</code> return an unsigned transaction. Sign and send it in your own wallet. The server does not sign or broadcast.</p>
    <p><a href="${GUIDE}">Full guide on the Developer Hub</a></p>
  </footer>
</main>
<script>
(function () {
  var key = "theme";
  var system = function () { return matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light"; };
  var saved = function () {
    try {
      var value = localStorage.getItem(key);
      return value === "light" || value === "dark" ? value : null;
    } catch (e) { return null; }
  };
  var button = document.getElementById("theme");
  var label = button.querySelector(".sr");
  var apply = function (theme) {
    document.documentElement.setAttribute("data-theme", theme);
    var text = theme === "dark" ? "Switch to light theme" : "Switch to dark theme";
    button.setAttribute("aria-label", text);
    label.textContent = text;
  };
  apply(document.documentElement.getAttribute("data-theme") || system());
  button.addEventListener("click", function () {
    var next = document.documentElement.getAttribute("data-theme") === "dark" ? "light" : "dark";
    try { localStorage.setItem(key, next); } catch (e) {}
    apply(next);
  });
  matchMedia("(prefers-color-scheme: dark)").addEventListener("change", function () {
    if (saved()) return;
    apply(system());
  });
})();
document.querySelectorAll("[data-copy]").forEach((button) => {
  const label = button.querySelector(".label");
  button.addEventListener("click", async () => {
    const node = document.getElementById(button.getAttribute("data-copy"));
    const text = node.innerText.trim();
    const previous = label.textContent;
    try {
      await navigator.clipboard.writeText(text);
      label.textContent = "Copied";
    } catch {
      try {
        const range = document.createRange();
        range.selectNodeContents(node);
        const selection = getSelection();
        if (selection) {
          selection.removeAllRanges();
          selection.addRange(range);
        }
        label.textContent = document.execCommand("copy") ? "Copied" : "Selected";
      } catch {
        label.textContent = "Selected";
      }
    }
    setTimeout(() => { label.textContent = previous; }, 1600);
  });
});
</script>
</body>
</html>`;
}
