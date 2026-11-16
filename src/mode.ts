/**
 * Read-only mode is the remote surface: HTTP, including the Nook deployment.
 * Transaction builders still return an unsigned transaction and an eth_call simulation.
 * They do not accept `execute` and cannot sign or broadcast.
 *
 * Stdio stays able to broadcast unless `MCP_READ_ONLY=true`.
 */
let readOnly = false;

export function configureServerMode(options: { readOnly: boolean }) {
  readOnly = options.readOnly;
}

export function isReadOnly(): boolean {
  return readOnly;
}

export function readOnlyFromEnv(): boolean {
  return /^(1|true|yes)$/i.test(process.env.MCP_READ_ONLY?.trim() ?? "");
}
