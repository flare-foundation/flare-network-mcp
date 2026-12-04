<div align="center">
  <a href="https://flare.network/" target="blank">
    <img src="https://content.flare.network/Flare-2.svg" width="300" alt="Flare Logo" />
  </a>
  <br />
  <a href="AGENTS.md">Agents</a>
  ·
  <a href=".env.example">Configuration</a>
  ·
  <a href="https://dev.flare.network/">Developer Hub</a>
</div>

# Flare Network MCP

MCP server for the [Flare network](https://flare.network). It resolves protocol contracts from the `FlareContractRegistry` and exposes tools, [resources](#resources), and guided [prompts](#prompts) for FAssets, FDC, FTSO, FCC, Smart Accounts, delegation and rewards, P-chain validators, governance proposals, and the [Flare Developer Hub](https://dev.flare.network/).

Run it locally over stdio, or as a Streamable HTTP server for remote clients.

## Overview

The server is for people connecting an AI client (Claude Code, Claude Desktop, Cursor, or anything that speaks MCP) to Flare, and for operators running that server.

It covers:

- **FAssets (FXRP):** Core Vault minting, minting tags, agents, redemption, and the FDC proofs that finalize them.
- **FDC, FTSO, and FCC:** attestations, price feeds, and TEE extensions.
- **Smart Accounts:** XRPL users acting on Flare without holding FLR.
- **Delegation, rewards, and staking reads:** wrapped native token, FTSO providers, reward claims, and mirrored P-chain stakes.
- **Chain and contracts:** status, blocks, transactions, logs, and read-only contract calls.
- **Reference data:** governance proposals (FIP, SIP, STP) and Developer Hub search.

Invariants:

- Contract addresses come from the FlareContractRegistry (`0xaD67FE66660Fb8dFE9d6b1b4240d8650e30F6019`) at runtime.
- ABIs come from [`@flarenetwork/flare-wagmi-periphery-package`](https://www.npmjs.com/package/@flarenetwork/flare-wagmi-periphery-package), with FAssets custom errors added so reverts decode to names like `InvalidRequestId()`.
- Networks: `flare` (default, mainnet), `coston2`, `songbird`, `coston`. FCC tools use Coston2, Coston, or Songbird, because FCC is not registered on Flare mainnet yet.
- Transaction builders return an unsigned transaction and a simulation. The server is read-only on every transport and never signs or broadcasts. See [Transaction builders](#transaction-builders).

Agent and contributor conventions live in [AGENTS.md](AGENTS.md). Every setting is listed in [`.env.example`](.env.example).

## Getting started

Node.js 20 or newer.

```bash
pnpm install
pnpm run build
```

### Claude Code

The included [`.mcp.json`](.mcp.json) registers the server for this project and runs the TypeScript source directly (`node --import tsx src/index.ts`), so a build is unnecessary for local development. To add the built server to another project:

```bash
claude mcp add flare -e NETWORK=flare -- node /absolute/path/to/mcp/dist/index.js
```

### Claude Desktop and other local clients

```json
{ "mcpServers": { "flare": { "command": "node", "args": ["/absolute/path/to/mcp/dist/index.js"] } } }
```

Claude Desktop's config file is `~/Library/Application Support/Claude/claude_desktop_config.json` on macOS and `%APPDATA%\Claude\claude_desktop_config.json` on Windows. Restart Claude Desktop after editing it. To connect Claude Desktop to a remote HTTP server, see [Connect a client](#connect-a-client).

### Testing with MCP Inspector

[MCP Inspector](https://github.com/modelcontextprotocol/inspector) opens a web UI where you can list and call the tools without an AI client. It starts the server and prints a local URL.

| Command | Runs |
|---|---|
| `pnpm run inspect` | TypeScript source (`node --import tsx src/index.ts`), no build needed |
| `pnpm run inspect:dist` | Builds, then runs the compiled server (`node dist/index.js`) |
| `pnpm run test:e2e` | Headless read-only checks against `node dist/index.js`, no Inspector needed. Build first |

Merge requests run [`.gitlab-ci.yml`](.gitlab-ci.yml): `pnpm run typecheck`, `pnpm run build`, `pnpm run test:unit`, and `pnpm run test:e2e`. The call list is in [TESTING.md](TESTING.md).

To pass configuration, call the Inspector directly and place `-e` flags before the server command:

```bash
pnpm dlx @modelcontextprotocol/inspector -e NETWORK=coston2 node --import tsx src/index.ts
```

You can also edit environment variables in the Inspector sidebar, then reconnect.

If you fill in the connection form yourself, set **Transport** to `STDIO`, **Command** to `node`, and **Arguments** to `--import tsx src/index.ts` or `dist/index.js`.

`dist/` contains compiled `.js` files. `node dist/index.ts` fails with `Cannot find module …/dist/index.ts`. Use `dist/index.js` for the build, or `src/index.ts` with tsx for the source.

### Cursor

[`.cursor/mcp.json`](.cursor/mcp.json) points at a running HTTP server. After adding or changing tools, rebuild and restart so the client picks up the new list:

1. `pnpm run build` when the client runs `dist/index.js` (source mode with `node --import tsx src/index.ts`, as in `.mcp.json`, does not need a build).
2. Restart the MCP server (Settings → MCP → restart), or **Developer: Reload Window**.
3. Start a new Agent chat. An open chat keeps the old tool list.

If tools are still missing, Cursor may be holding a stale tool snapshot:

1. Change `.cursor/mcp.json` so the config hash changes (absolute path, or run source with `node --import tsx …/src/index.ts` like `.mcp.json`).
2. **Developer: Reload Window**.
3. Confirm in Settings → MCP that the server lists the new tools.

Still stuck: delete the project MCP cache folder and reload the window:

```bash
rm -rf ~/.cursor/projects/Users-<you>-Documents-flare-mcp/mcps/project-0-mcp-flare
```

The path is under `~/.cursor/projects/`. The folder name matches the workspace.

## Configuration

All configuration is environment variables. Copy [`.env.example`](.env.example) and set what you need. The process reads the environment directly; it does not load a dotenv file on its own.

| Variable | Purpose |
|---|---|
| `NETWORK` | Default network: `flare` (mainnet), `coston2`, `songbird`, `coston` |
| `<NETWORK>_RPC_URL`, `<NETWORK>_DA_LAYER_URL`, `<NETWORK>_VERIFIER_URL`, `<NETWORK>_P_CHAIN_URL` | Endpoint overrides. `<NETWORK>` is `FLARE`, `COSTON2`, `SONGBIRD`, or `COSTON` |
| `FLARE_VERIFIER_API_KEY`, `FLARE_DA_LAYER_API_KEY` | Optional API keys. The public verifier key is used by default |
| `FTSO_PROVIDER_LIST_URL` | Override for the community FTSO provider name list |
| `SIGNATURE_LOOKUP` | Set `false` to skip openchain.xyz selector lookups |
| `LOGS_CHUNK_BLOCKS`, `LOGS_MAX_BLOCKS` | `eth_getLogs` chunk size (default 30) and maximum span (default 3000) |
| `HOST`, `PORT`, `MCP_PATH` | HTTP server bind and path (default `/mcp`). `POST /` is the same MCP endpoint, so a bare host URL such as `https://mcp.flare.network` works. A browser `GET` (`Accept: text/html`) on `/` or `/mcp` is the public page |
| `OTEL_EXPORTER_OTLP_ENDPOINT` (with `node --import ./dist/telemetry.js`) | OpenTelemetry: traces and metrics over OTLP (tool calls with their arguments and error messages, latency, clients, HTTP and upstream requests); off when unset. The other `OTEL_*` variables apply as usual. Needs Node.js >= 22.22.3 or >= 24.11.1 |
| `MCP_ALLOWED_HOSTS`, `MCP_ALLOWED_ORIGINS` | Optional DNS-rebinding protection |
| `MCP_ALLOW_REMOTE_EXECUTE` | Refused in HTTP mode. The server does not sign for remote callers |

## HTTP server

The same build serves MCP over HTTP at `POST /mcp` (stateless Streamable HTTP) and a `GET /health` probe. Mainnet (`flare`) is the default network. `GET /health` returns 200 when the process is up.

### Protocol versions

Both transports speak two MCP protocol versions:

- **2026-07-28.** A client that negotiates it (`versionNegotiation: { mode: "auto" }` in the TypeScript SDK) starts with `server/discover`, sends no `initialize`, and puts `Mcp-Method` (and `Mcp-Name` for `tools/call` and `resources/read`) on every HTTP request. Replies are JSON. `tools/list`, `prompts/list`, `resources/list`, `resources/templates/list` and `server/discover` are marked `cacheScope: "public"` for an hour; `resources/read` is not cached.
- **2025-era (2025-11-25 and older).** Clients that send `initialize` work as before, without sessions. Over HTTP the reply to each request is a one-event `text/event-stream` instead of plain JSON; MCP clients read both.

The server answers whichever version a client speaks, so nothing needs configuring.

A browser `GET` (`Accept: text/html`) of `/` or `/mcp` returns a short setup page, the same steps as the [Flare MCP Server guide](https://dev.flare.network/network/guides/flare-mcp-server). `POST /` is the same MCP endpoint as `POST /mcp`. Any other GET or DELETE, including a client that calls `https://mcp.flare.network` without asking for HTML, stays `405`.

```bash
pnpm run build
HOST=0.0.0.0 PORT=3000 pnpm run start:http
```

Docker:

```bash
docker build -t flare-mcp .
docker run -d -p 3000:3000 flare-mcp
```

### Connect a client

Claude Code:

```bash
claude mcp add --transport http flare https://mcp.example.com/mcp
```

Cursor and other clients that speak Streamable HTTP (`.cursor/mcp.json`, `.mcp.json`):

```json
{
  "mcpServers": {
    "flare": {
      "type": "http",
      "url": "https://mcp.example.com/mcp"
    }
  }
}
```

Claude Desktop launches local commands from its config file, so it reaches a remote server through the [`mcp-remote`](https://www.npmjs.com/package/mcp-remote) bridge (requires Node.js):

```json
{
  "mcpServers": {
    "flare": {
      "command": "npx",
      "args": ["-y", "mcp-remote", "https://mcp.example.com/mcp"]
    }
  }
}
```

Security defaults:

- Binds to `127.0.0.1` unless `HOST` is set. The Docker image sets `HOST=0.0.0.0`. Callers are not authenticated.
- The server is read-only on stdio and HTTP, including the deployment Nook uses. Transaction builders return an unsigned transaction. Nothing is signed or broadcast.
- Put TLS in front (reverse proxy or load balancer). Optionally set `MCP_ALLOWED_HOSTS` and `MCP_ALLOWED_ORIGINS` for DNS-rebinding protection.

### Test the staging deployment

Staging runs at `https://mcp.flare.rocks/mcp`, internal only. A Cloud Armor policy on the load balancer answers `403` to every request, `/health` included, unless it carries a valid API key in the `x-apikey` header (or the `x-apikey` query parameter).

Keep the key in an environment variable, then register the server with Claude Code for your user, so the key stays out of any repo:

```bash
export FLARE_MCP_API_KEY=<key>
claude mcp add --scope user --transport http flare-staging https://mcp.flare.rocks/mcp --header "x-apikey: $FLARE_MCP_API_KEY"
```

A shared `.mcp.json` can reference the variable instead of the key, and Claude Code expands it at startup:

```json
{
  "mcpServers": {
    "flare-staging": {
      "type": "http",
      "url": "https://mcp.flare.rocks/mcp",
      "headers": { "x-apikey": "${FLARE_MCP_API_KEY}" }
    }
  }
}
```

Claude Desktop goes through `mcp-remote`, which passes the header on (no space after the colon, as `mcp-remote` documents):

```json
{
  "mcpServers": {
    "flare-staging": {
      "command": "npx",
      "args": ["-y", "mcp-remote", "https://mcp.flare.rocks/mcp", "--header", "x-apikey:${FLARE_MCP_API_KEY}"],
      "env": { "FLARE_MCP_API_KEY": "<key>" }
    }
  }
}
```

Check the connection, then try it in a session (for example, ask for the current Flare chain status):

```bash
claude mcp list
```

`flare-staging` should show `Connected`. If it does not, test the key against the load balancer directly:

```bash
curl -s -o /dev/null -w '%{http_code}\n' -H "x-apikey: $FLARE_MCP_API_KEY" https://mcp.flare.rocks/health
```

- `200`: the key works, so the problem is in the client registration. Remove the server and add it again.
- `403`: Cloud Armor rejected the key. It is not in the whitelist, or it was added in the last few minutes and the policy has not propagated yet.

Notes:

- The key does not expire. It changes only when the infra team rotates the whitelist; then run `claude mcp remove flare-staging` and add it again with the new key.
- `kubectl port-forward` does not work with an MCP client: the server only accepts requests whose `Host` header is `mcp.flare.rocks`.

## Transaction builders

Tools that would change chain state build a transaction. They return the unsigned transaction (`to`, `data`, `value`), a readable summary (amounts and fees), and an `eth_call` simulation. Pass `from` to simulate as a wallet. Sign and send the transaction in your own wallet. The server does not sign or broadcast.

## Tools

Tool names follow `<area>_<verb>_<noun>` (`fassets_get_info`, `pchain_get_validators`).

Every tool declares an `outputSchema` and returns its result twice: as JSON text, and as `structuredContent` that matches the schema. Integers that can exceed 2^53 (amounts in base units, block numbers, ids) are decimal strings. The top level is always an object: `network_get_info` returns `{ networks: [...] }`, and `fdc_lookup_attestation_type` without a type returns `{ attestationTypes: [...] }`.

### Renamed tools

Some tools were renamed to this scheme. The old names are removed: a call to one fails with `Tool … not found`. Update saved prompts and restart clients that hold a stale tool list (see [Cursor](#cursor)). Use this table to find the new name.

| Old name | New name |
|---|---|
| `get_contract_address`, `list_contracts` | `registry_get_contract_address`, `registry_list_contracts` |
| `get_network_info` | `network_get_info` |
| `list_fassets`, `get_fasset_info`, `get_fasset_settings`, `get_fasset_balance`, `transfer_fasset` | `fassets_list`, `fassets_get_info`, `fassets_get_settings`, `fassets_get_balance`, `fassets_build_transfer` |
| Every other FAssets read (`list_agents`, `get_minting_info`, …) | The same name with a `fassets_` prefix (`fassets_list_agents`, `fassets_get_minting_info`, …) |
| `execute_minting`, `redeem`, `reserve_minting_tag`, and the other FAssets writes | `fassets_build_execute_minting`, `fassets_build_redeem`, `fassets_build_reserve_minting_tag`, … |
| `fassets_execute_minting`, `fassets_redeem`, `fassets_transfer`, and the other previous write names | The `fassets_build_…` name in [FAssets: transaction builders](#fassets-transaction-builders) |
| `fdc_request_attestation` | `fdc_build_attestation_request` |
| `ftso_offer_volatility_incentive` | `ftso_build_volatility_incentive` |
| `sa_execute_custom_instruction` | `sa_build_executor_transaction` |
| `wnat_wrap`, `wnat_unwrap` | `wnat_build_wrap`, `wnat_build_unwrap` |
| `delegation_delegate`, `delegation_undelegate_all` | `delegation_build_delegate`, `delegation_build_undelegate_all` |
| `rewards_claim` | `rewards_build_claim` |

### Registry and network

| Tool | Description |
|---|---|
| `registry_get_contract_address` | Resolve a contract by name (`AssetManagerFXRP`, `FdcHub`, `FtsoV2`, …) |
| `registry_list_contracts` | All registered contracts, optional filter |
| `network_get_info` | Chain id, C-chain and P-chain RPC, explorer, DA Layer and verifier URLs |

### Chain

| Tool | Description |
|---|---|
| `chain_get_status` | RPC health: chain id, client version, sync state, latest block and its age, average block time, gas price and base fee, RPC latency, current FSP voting round and reward epoch |
| `chain_get_block` | Block by number, hash, or tag (`latest`, `finalized`, …). Optional transaction summaries with decoded method names |
| `chain_get_transaction` | Transaction and receipt: status, confirmations, fee, decoded method call and event logs, and the revert reason for failed transactions. Searches every network when `network` is omitted |
| `chain_get_logs` | `eth_getLogs` by contract (address or registry name such as `AssetManagerFXRP`), event signature, and indexed `args`, decoded. Ranges are split into the RPC's 30-block chunks (max 3000 blocks, newest first) |

Decoding uses every ABI in the Flare periphery package plus ERC-20/721. ERC-20 `Transfer` and `Approval` logs get the token symbol and a formatted amount, and addresses are labelled with their FlareContractRegistry name. Selectors missing from those ABIs are looked up in the public [openchain.xyz signature database](https://openchain.xyz/signatures) and marked as unverified guesses (disable with `SIGNATURE_LOOKUP=false`). Public Flare RPCs keep little historical state, so a reverted transaction is replayed at the parent block when possible and otherwise at the latest block. The reason says which.

### Contracts

| Tool | Description |
|---|---|
| `contract_explore` | Any address or registry name: EOA vs contract (and EIP-7702 delegation), registry name, verification, compiler, and creator from the block explorer, proxy (EIP-1967, beacon, EIP-1167, EIP-2535 diamond facets), ERC-20/721/1155 detection, read and write functions with argument and return types (diamond functions tagged with their facet), events, and the current value of every no-argument view function, with FTSO feed ids decoded to names in `feedNames`. `filter` narrows large ABIs such as the AssetManager |
| `contract_read` | `eth_call` any function by name, signature, or a full human-readable ABI (`function foo(uint256) view returns (uint256)`), decoded with named outputs. Non-view functions are simulated and never sent. Reverts are decoded, and FTSO feed ids in the result are named in `feedNames` |

ABIs come from the network's Blockscout explorer (verified source, merged with proxy implementations and diamond facets). For unverified contracts, selectors found in the bytecode are matched against the Flare periphery and ERC ABIs. The rest are looked up in the openchain signature database.

### FAssets: read

| Tool | Description |
|---|---|
| `fassets_list` | All FAssets via `AssetManagerController.getAssetManagers()` |
| `fassets_get_info` | AssetManager and token address, lot size, supply, cap, pause state, fees |
| `fassets_get_settings` | Full `getSettings()` struct |
| `fassets_get_collateral_types` | Vault and pool collateral tokens and ratios |
| `fassets_list_agents` | Available agents (fee, free lots, status, name) and the lot size, or all vaults |
| `fassets_get_agent_info` | Full agent state plus AgentOwnerRegistry name, description, icon, and terms |
| `fassets_get_minting_info` | Core Vault address, fees, live hourly and daily rate-limit windows, large-mint threshold, cap headroom |
| `fassets_prepare_minting_payment` | Plan the XRPL payment: gross amount, fee split, memo, rate-limit preflight |
| `fassets_encode_minting_memo` | 32-byte or 48-byte minting memo |
| `fassets_get_minting_status` | Delay state of a minting by XRPL tx id |
| `fassets_get_minting_tags` | Destination-tag lookup by id or owner, reservation fee |
| `fassets_get_collateral_reservation` | Legacy reservation details and CRF quote |
| `fassets_get_redemption_info` | How much can be redeemed now: `redeemableNow` from redemption queue tickets (per call and total), optional per-address limit. Core Vault redemption is reported separately. Lot size, minimum, and fees |
| `fassets_get_redemption_request` | Redemption request status |
| `fassets_get_redemption_queue` | Redemption ticket queue (global or per agent) |
| `fassets_get_core_vault_info` | Core Vault manager, availability, fees |
| `fassets_get_balance` | FAsset and native balance |

### FAssets: transaction builders

Each tool returns an unsigned transaction and a simulation. See [Transaction builders](#transaction-builders).

| Tool | Contract call |
|---|---|
| `fassets_build_execute_minting` | `executeDirectMinting(XRPPayment proof)` |
| `fassets_build_mark_unblocked_minting_allowed` | `markUnblockedDirectMintingAllowed` |
| `fassets_build_reserve_minting_tag` | `MintingTagManager.reserve()` (pays reservation fee) |
| `fassets_build_set_minting_tag_recipient`, `fassets_build_set_minting_tag_executor`, `fassets_build_transfer_minting_tag` | Tag management |
| `fassets_build_redeem` | `redeem` (lots), `redeemAmount`, or `redeemWithTag` (XRP destination tag) |
| `fassets_build_redemption_payment_default` | `xrpRedemptionPaymentDefault` or `redemptionPaymentDefault` with a non-payment proof |
| `fassets_build_transfer` | ERC-20 transfer |
| `fassets_build_legacy_reserve_collateral`, `fassets_build_legacy_execute_minting` | Archived collateral-reservation minting flow (selects the cheapest agent) |

### FDC (Flare Data Connector)

| Tool | Description |
|---|---|
| `fdc_prepare_request` | Build an ABI-encoded request via the verifier (`XRPPayment`, `Payment`, `AddressValidity`, `*Nonexistence`, …) and quote the fee |
| `fdc_prepare_evm_transaction` | `EVMTransaction` request for a transaction on Ethereum, Flare, or Songbird (Sepolia, Coston2, or Coston on testnets) |
| `fdc_prepare_web2json` | `Web2Json` request: public API URL, `postProcessJq` filter, `abiSignature` |
| `fdc_build_attestation_request` | Transaction builder: `FdcHub.requestAttestation`, paying the fee. After the transaction is sent, the voting round is what `fdc_get_proof` needs |
| `fdc_get_proof` | Fetch the proof from the DA Layer once it has the round, decoded into `{ merkleProof, data }`. A round the DA Layer does not have yet (about 160 s after it starts) is waited for if it fits in the wait (at most 20 s over HTTP); otherwise the result is `pending` with `retryAfterSeconds` and a `nextStep` |
| `fdc_verify_proof` | Check a proof on-chain with `FdcVerification.verify<Type>()` |
| `fdc_get_round_status` | Current voting round and whether a round is finalized on the Relay |
| `fdc_decode_web2json` | Decode a Web2Json proof's `abiEncodedData` with its `abiSignature` (offline) |
| `fdc_lookup_attestation_type` | What an attestation type proves, its source chains, the tool that prepares it, an example `requestBody`, and its request and response fields with Solidity types (from the `FdcVerification` ABI, offline). Omit the type to list all |

### FTSO (Flare Time Series Oracle)

| Tool | Description |
|---|---|
| `ftso_list_feeds` | Block-latency feeds from `FastUpdatesConfiguration` (index, feed id, name, category) |
| `ftso_lookup_feed` | One feed in one call: id, category, block-latency index and current value, latest anchor value and turnout, a Solidity read snippet. Tries every category and suggests close matches |
| `ftso_feed_id` | Encode a feed name (`BTC` → `BTC/USD`) to its bytes21 id, or decode an id (offline) |
| `ftso_get_feeds` | Current block-latency values via `FtsoV2.getFeedsById` (value, decimals, price, timestamp). Unknown feeds are listed in `unknownFeeds` and the rest are still returned; the call fails only when no feed is known |
| `ftso_get_cross_rate` | Cross pair from two feeds with a shared quote, for example BTC/ETH = BTC/USD ÷ ETH/USD |
| `ftso_get_anchor_feeds` | Scaling anchor values with Merkle proofs from the DA Layer, verified with `FtsoV2.verifyFeedData` |
| `ftso_get_volatility_incentive` | `FastUpdateIncentiveManager` state (sample size, price, range) and recent update counts |
| `ftso_build_volatility_incentive` | Transaction builder: `offerIncentive` to temporarily raise the expected sample size |

### FCC (Flare Confidential Compute)

Available where `FlareTeeManager` is registered: Coston2, Coston, and Songbird.

| Tool | Description |
|---|---|
| `fcc_get_info` | `FlareTeeManager` overview: extension count, default fee, supported platforms and key types, cosigners, active machines |
| `fcc_list_extensions` | Public extensions (newest first) with owner, InstructionSender, and active machines. Filter by owner |
| `fcc_get_extension` | One extension: owner, InstructionSender, active TEE machines, whitelisted code hashes, governance (null with a note when none is set yet), pause state |
| `fcc_list_tee_machines` | Active (PRODUCTION) TEE machines, for one extension or all |
| `fcc_get_tee_machine` | Machine status, code hash, platform, public key (for ECIES), availability check. Optional `/info` on the machine's registered https proxy when that address is public |
| `fcc_get_operation_fee` | Instruction fee for an OPType and OPCommand pair. Warns about reserved `F_` types and system command names |
| `fcc_get_instruction` | Decode `TeeInstructionsSent` from an InstructionSender transaction and poll each machine's on-chain proxy at `/action/result/<id>`, or poll one machine with `instructionId` and `teeId`. Fetches are https to a public address only |

Instructions can only be sent through an extension's own InstructionSender contract, so this server has no FCC transaction builder. Deploying and registering extensions is done with the [fce-extension-scaffold](https://github.com/flare-foundation/fce-extension-scaffold) scripts.

### Smart Accounts

Available where `MasterAccountController` is registered: Flare mainnet and Coston2. XRPL users act on Flare without holding FLR.

| Tool | Description |
|---|---|
| `sa_get_info` | Operator XRPL wallets, Core Vault address, executor, per-instruction fees, Firelight and Upshift vaults, agent vaults |
| `sa_get_account` | Personal account for an XRPL address (or check a Flare address): deployed, nonce, pinned executor, balances |
| `sa_encode_instruction` | 32-byte payment-reference instruction (FXRP transfer or redeem, Firelight and Upshift deposit, redeem, or claim) and the XRPL payment to send |
| `sa_decode_instruction` | Decode a payment reference or a direct-minting memo (`0xFE`, `0xFF`, `0xE0`, `0xE1`, …), offline |
| `sa_build_custom_instruction` | Arbitrary Flare calls from the personal account: PackedUserOperation, `0xFE` or `0xFF` memo, exact Core Vault payment |
| `sa_build_recovery_instruction` | `0xE0` skip-memo and `0xE1` fast-forward-nonce recovery memos with on-chain checks |
| `sa_build_executor_transaction` | Transaction builder: `AssetManager.executeDirectMintingWithData(proof, userOpData)` |
| `sa_check_transaction` | Whether an XRPL payment was already consumed (`isTransactionIdUsed`) |

Instruction byte layouts follow Flare's `py-flare-common` encoder and `flare-viem-starter`. Legacy collateral-reservation mint instructions (`0x00`, `0x10`, `0x20`) are decoded and are not offered for encoding. This server never sends XRPL transactions. Sign the returned payment with an XRPL wallet, and never set a destination tag.

### Wrapped native, delegation, rewards, and staking

| Tool | Description |
|---|---|
| `wnat_get_balance` | Native and wrapped (WFLR, WSGB, WC2FLR) balances, WNat total supply |
| `wnat_build_wrap` | Transaction builder: `WNat.deposit()` or `depositTo(recipient)`. Warns when no native is left for gas |
| `wnat_build_unwrap` | Transaction builder: `WNat.withdraw(amount)`. Omit `amount` to unwrap the whole balance |
| `delegation_list_providers` | FTSO data providers registered for the current (or a given) reward epoch: delegation address, name, fee, vote power and share, node count |
| `delegation_get_status` | WNat balance, vote power, current delegations (provider, percent, delegated vote power, fee, registered this epoch), mirrored P-chain stakes |
| `delegation_build_delegate` | Transaction builder: `WNat.batchDelegate` to up to 2 providers (replaces existing delegations). Warns when an address is not a registered provider's delegation address |
| `delegation_build_undelegate_all` | Transaction builder: `WNat.undelegateAll()` |
| `rewards_get_state` | Unclaimed `RewardManager` rewards per epoch and claim type (`WNAT` delegation, `MIRROR` staking, `FEE`, `DIRECT`, `CCHAIN`) |
| `rewards_build_claim` | Transaction builder: `RewardManager.claim` for every epoch up to `rewardEpochId`, optionally wrapped. Initialised claims only (no Merkle proofs) |
| `staking_get_stakes` | P-chain stakes mirrored by `PChainStakeMirror` (Flare and Coston2): `NodeID-…`, amount, voter |

Provider names are not on-chain. They come from the community list wallets use ([TowoLabs/ftso-signal-providers](https://github.com/TowoLabs/ftso-signal-providers)). Override it with `FTSO_PROVIDER_LIST_URL`. If the list cannot be downloaded, names are `null`. P-chain staking transactions are not EVM calls. Use the Flare Portal or the `flare-stake` tool for those. This server reads the mirrored stakes and claims their rewards.

### Secure random number

| Tool | Description |
|---|---|
| `rng_get_random_number` | `RandomNumberV2.getRandomNumber()` or `getRandomNumberHistorical(votingRoundId)`: 256-bit value, `isSecure`, timestamp, voting round. With `max` (and optional `min` and `count`), it also derives integers as `keccak256(abi.encode(random, i)) % (max - min + 1) + min` |

A new value is produced every voting round (about 90 seconds). Do not rely on a value whose `isSecure` is `false`. Contracts that need randomness should call `getRandomNumber()` themselves.

### P-chain

| Tool | Description |
|---|---|
| `pchain_get_validators` | Current validators (`platform.getCurrentValidators`): own and delegated stake, delegators, delegation fee, uptime, connection, staking period, and the FTSO provider that registered each node (`EntityManager`). Filter by node ids, provider name, or connected only. Sort by stake, delegated, uptime, fee, end time, or delegators. Includes network totals and minimum validator and delegator stake |
| `pchain_get_validator` | One node in detail: the above plus reward owners, potential and accrued rewards, BLS key, and its delegators (largest first) |
| `pchain_get_balance` | Balance (unlocked, locked) and staked amount of bech32 P-chain addresses (`P-flare1…`, `P-costwo1…`) |

These read the P-chain API (`https://<network>-api.flare.network/ext/P`, override with `<NETWORK>_P_CHAIN_URL`). P-chain amounts have 9 decimals. The validator set is a few MB on mainnet, so it is cached for a minute. Staking itself is a P-chain transaction (Flare Portal or `flare-stake`). The server does not send it.

### Documentation

| Tool | Description |
|---|---|
| `docs_search` | Search Developer Hub sections. BM25 ranks the heading path (×3), page title (×2), and section text (×1). Each hit is a heading path, a link with a `#anchor`, a word count, and an excerpt |
| `docs_fetch` | Read one page as Markdown, or one section when `section` or a `#anchor` is set. A URL without `.md` is fetched as its Markdown twin |

Both tools read the live site at `https://dev.flare.network`. Search fetches every Markdown page linked from `llms.txt`, splits it on headings, and keeps that section index in memory. Each search revalidates `llms.txt`. When its SHA-256 changes or the index is a day old, the index is rebuilt in the background and searches answer from the old one until the new one is ready. A failed rebuild is retried after five minutes. Only the first search after a start waits for the build. `docs_fetch` always loads the current page, and returns only the requested section when one is named. If the hub is rate limiting for more than 20 seconds, `docs_fetch` returns an error that says when to try again instead of waiting.

### Governance proposals

| Tool | Description |
|---|---|
| `governance_list_proposals` | FIP, SIP, and STP proposals, newest first: title, created date, status, voting outcome, Flare Portal voting link, and proposals.flare.network link. Filter by series, outcome, or text. `limit` caps the list (default 20); `total` counts every match |
| `governance_get_proposal` | One proposal (`FIP.16`, `sip5`, `STP_13`): metadata table, brief description, section headings, optionally the full Markdown |

Proposals come from [flare-foundation/governance-proposals](https://github.com/flare-foundation/governance-proposals) and are cached for an hour. Listing uses the GitHub API.

## Resources

Reference data that clients can attach as context without a tool call. All of it is read live, like the matching tools.

| URI | Content |
|---|---|
| `networks://index` | Chain ids, native tokens, C-chain and P-chain RPCs, explorers, DA Layer and verifier URLs of every network |
| `contracts://{network}` | Every FlareContractRegistry name and address |
| `feeds://{network}` | FTSO block-latency feeds: index, feed id, name, category |
| `fdc://attestation-types` | FDC attestation types with what they prove, sources, and the tool that prepares them |
| `fdc://attestation-types/{type}` | One type's request and response fields and an example request |
| `proposals://index` | All governance proposals with status and outcome |

`{network}` is `flare`, `coston2`, `songbird`, or `coston`. Clients that support completion suggest the values.

## Skills

Workflows the server ships next to its tools. Claude and Claude Code load a skill when the task matches its description. Other clients keep using the prompts below.

| Skill | Workflow |
|---|---|
| `mint-fxrp` | Minting info, XRPL payment to the Core Vault, status, then self-execute with an FDC proof if no executor did |
| `redeem-fxrp` | `redeemableNow` check, redeem (with destination tag if needed), follow redemption requests, payment default if an agent misses the deadline |
| `delegate-and-claim` | Delegation status, unclaimed rewards, choose up to 2 providers, delegate, claim |
| `choose-validator` | Compare P-chain validators by end time, uptime, fee, and stake, and recommend one |

`fdc-attest-web2json` is a prompt only. It is not a skill.

## Prompts

Guided workflows. Most clients show them as slash commands. Every argument is optional: the assistant asks for what is missing.

| Prompt | Arguments | Workflow |
|---|---|---|
| `mint-fxrp` | `network`, `recipient`, `amount` | Minting info, XRPL payment to the Core Vault, status, then self-execute with an FDC proof if no executor did |
| `redeem-fxrp` | `network`, `address`, `amount`, `xrplAddress` | `redeemableNow` check, redeem (with destination tag if needed), follow redemption requests, payment default if an agent misses the deadline |
| `fdc-attest-web2json` | `network`, `url`, `data` | jq filter and ABI struct, prepare, request, proof, decode, verifying Solidity contract |
| `delegate-and-claim` | `network`, `address` | Delegation status, unclaimed rewards, choose up to 2 providers, delegate, claim |
| `choose-validator` | `network`, `amount`, `days` | Compare P-chain validators by end time, uptime, fee, and stake, and recommend one |

Every prompt tells the assistant to show the unsigned transaction so you can sign it in your own wallet.

## Example: mint FXRP via the Core Vault

1. `fassets_prepare_minting_payment { recipient: "0xYou", netAmount: "10" }`. It returns the Core Vault XRPL address, the exact XRP amount, and the `memoData`.
2. Send that XRPL payment from your XRPL wallet.
3. An executor usually finalizes the mint. To prepare that transaction yourself: `fdc_prepare_request { attestationType: "XRPPayment", transactionId }` → `fdc_build_attestation_request { abiEncodedRequest }` → `fdc_get_proof { attestationType: "XRPPayment", abiEncodedRequest, roundId }` → `fassets_build_execute_minting { proof }`. Sign each returned transaction in your wallet.
4. `fassets_get_balance { address: "0xYou" }`.

## Not yet covered

- Collateral pool participation (enter and exit the pool, claim fees): the periphery package ships no `ICollateralPool` ABI.
- Agent-operator functions (vault creation, collateral management, liquidation and challenges).
- Sending XRPL payments. Use an XRPL wallet. This server only computes the payment parameters.
