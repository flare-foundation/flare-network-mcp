# Flare Network MCP

Guidance for AI agents working in this repository. Read this before changing tools, chain calls, or the HTTP server.

The README is the user-facing manual. This file is how to change the server without breaking its safety rules. Content above the `## agents:` headings applies to every reviewer. Headings below that are for the matching review agent.

## Project overview

`flare-mcp` is an MCP server for the Flare network. It resolves protocol contracts from the FlareContractRegistry at runtime and exposes tools for FAssets, FDC, FTSO, FCC, Smart Accounts, delegation and rewards, P-chain reads, governance proposals, and the Flare Developer Hub.

Two transports share one server:

- **stdio** (`src/index.ts` by default) for local clients.
- **Streamable HTTP** (`--http` or `MCP_TRANSPORT=http`, `src/http.ts`) for remote clients. Stateless: a new server per request.

Both transports are read-only. Transaction builders return an unsigned transaction for the caller to sign.

Default network is `flare` (mainnet). Pass `network=coston2` for the dApp testnet. Supported names: `flare`, `coston2`, `songbird`, `coston`.

## Tech stack

- TypeScript, ESM, `"type": "module"`, Node.js 20 or newer (the Docker image uses Node 22)
- `@modelcontextprotocol/server`, `@modelcontextprotocol/client`, and `@modelcontextprotocol/node` (SDK v2). HTTP stays on the 2025-era stateless transport.
- `viem` for RPC, ABI encoding, and signing
- `zod` for tool input schemas
- ABIs from `@flarenetwork/flare-wagmi-periphery-package`
- Package manager in this repo is pnpm (`pnpm-lock.yaml`), at the version `packageManager` pins in `package.json` (`corepack enable`). Use `pnpm`, not npm or yarn. `pnpm-workspace.yaml` refuses packages published less than a week ago (`minimumReleaseAge`)
- `tsconfig.json`: `NodeNext`, `strict`, `rootDir` `src`, `outDir` `dist`

## Commands

```bash
pnpm install
pnpm run typecheck     # tsc --noEmit
pnpm run build         # tsc → dist/
pnpm run test:e2e      # live read-only checks against dist/. Merge requests run this
pnpm run dev           # stdio from source (tsx)
pnpm run dev:http      # HTTP from source
pnpm run inspect       # MCP Inspector against source
```

There are no unit tests and no eslint or prettier script yet. `pnpm run typecheck` is the check to run after TypeScript changes. Merge requests also run `pnpm run test:e2e` ([`.gitlab-ci.yml`](.gitlab-ci.yml)): [`scripts/e2e.test.mjs`](scripts/e2e.test.mjs) connects an MCP SDK client to the build and calls every read-only tool on Node's test runner.

Clients that launch `dist/index.js` need `pnpm run build` before they see new tools. `.mcp.json` runs `src/index.ts` through tsx and does not.

## Project structure

```text
src/
  index.ts            # stdio or HTTP entry
  server.ts           # createServer(): instructions, tool registration order
  http.ts             # Streamable HTTP, health
  config.ts           # networks, registry address, env
  clients.ts          # viem public client. No signer yet
  tools/              # MCP tool registration (thin)
  tools/common.ts     # shared zod params and annotations
  tools/aliases.ts    # old tool name → new tool name
  *.ts                # protocol helpers used by the tools (fassets, fdc, ftso, …)
  prompts.ts          # guided workflows
  resources.ts        # MCP resources
skills/               # Skills over MCP (SKILL.md). Loaded once and attached to every server. Not compiled.
```

Protocol logic stays in the top-level modules (`src/fassets.ts`, `src/fdc.ts`, and the rest). `src/tools/*.ts` validates input, calls those modules, and shapes the MCP result. Register every new tool module from `createServer()` in `src/server.ts`. Call `enableToolAliases(server)` before any `registerTool`, as the file already does.

## Adding or changing a tool

1. Name it `<area>_<verb>_<noun>` (`fassets_get_info`, `pchain_get_validators`).
2. Register it with `server.registerTool` in the matching `src/tools/*.ts` file. Reuse params from `src/tools/common.ts` (`networkParam`, `addressParam`, `proofParam`, `fromParam`).
3. Mark reads with `readAnnotations`. Mark transaction builders with `txAnnotations`.
4. Return a JSON-serializable value through `handler()` from `src/format.ts`.
5. Resolve every protocol contract with `getContractAddress` / the registry helpers. Do not paste a new address literal, in `src/`, in `scripts/`, or in a test fixture. The one allowed constant is `FLARE_CONTRACT_REGISTRY` in `src/config.ts` (same address on every network).
6. If you rename a tool, keep the old name in `src/tools/aliases.ts`. Remove an alias only in a release that says so in the README.
7. Update three docs in the same change: the tool table in `README.md`, the `instructions` string in `src/server.ts` when the area's workflow changes, and this file when a convention changes. A workflow that has a skill is written once, in `skills/<name>/SKILL.md`. The prompt of the same name serves that text, and its arguments live in `WORKFLOW_ARGS` in `src/prompts.ts`. The skill names in the instructions come from the loaded catalog. If `skills/` is missing, the server logs a warning and starts without skills or their prompts, and `pnpm run test:e2e` fails. Do not register any other resource on `skill://`.
8. Run `pnpm run typecheck`. A new read-only tool also needs a row in the `steps` table of [`scripts/e2e.test.mjs`](scripts/e2e.test.mjs) and a row in [TESTING.md](TESTING.md); merge-request CI fails if the row is missing.

The server is read-only on every transport. Transaction builders return `to`, `data`, `value`, a human-readable summary, and an `eth_call` simulation. They do not sign or broadcast. Signing belongs in a later change. Follow the existing helpers in `src/tx.ts` rather than calling `sendTransaction` from a tool file.

## Conventions

- ESM imports use the `.js` suffix (`from "./config.js"`), matching `NodeNext`.
- Network selection goes through `getNetworkConfig`. Endpoint overrides are `<NETWORK>_RPC_URL`, `<NETWORK>_DA_LAYER_URL`, `<NETWORK>_VERIFIER_URL`, and `<NETWORK>_P_CHAIN_URL`.
- Amounts that users type are decimal strings (`"10"`, `"12.5"`) at the tool boundary. Convert to base units inside the protocol module.
- Describe every zod field. Clients show those strings as the tool schema.
- FCC has no transaction builder. Instructions are sent only by an extension's own InstructionSender.
- This server never submits an XRPL transaction and never sets a destination tag on a Smart Accounts Core Vault payment. Return the payment for the user to sign.
- Do not read `.env`. Configuration examples belong in `.env.example`.
- Do not log private keys or API keys.

### Git workflow

Do not push to `main`. Branch from `main`, push the branch, and open a merge request. Maintainers merge. Nobody can push to `main`, and force-push stays off.

GitLab accepts a handbook subject (below), a `Merge` commit, or a `Revert` commit. The `lgtm` job checks the latest commit on the ref the same way. A subject looks like `feat: add feed reader`.

Sign every commit before pushing. GitLab rejects a push that includes an unsigned commit (`Reject unsigned commits`). The `lgtm` job checks that this push rule is enabled. Sign with an SSH or GPG key registered on the committer's GitLab account. The committer email has to be a verified email on that account.

### Commit messages

Follow the [Flare handbook](https://flare-handbook.flare.network/repository/commit-messages.html) and [Conventional Commits](https://www.conventionalcommits.org/en/v1.0.0/). The subject line is:

```text
<type>: <description>
```

or, with an optional scope:

```text
<type>(<scope>): <description>
```

The description is a short summary in the imperative mood (`add feature`, not `added feature`). Separate a body with a blank line and use it to explain why. Do not add `Co-authored-by` trailers unless the user asks.

| Type | When to use |
| --- | --- |
| `feat` | Adding new features or functionality |
| `fix` | Fixing a bug |
| `refactor` | Restructuring code without changing behavior |
| `test` | Adding or updating tests |
| `docs` | Documentation changes |
| `chore` | Maintenance tasks (dependencies, tooling, etc.) |
| `ci` | CI/CD pipeline changes |
| `chore(release)` | Creating a release |
| `chore(deploy)` | Updating deploy parameters and scripts for smart contract deploys |

`feat`, `fix`, and `refactor` are the types for production code. `chore` and `test` should not modify production code. When a scope is useful, name the area (`fassets`, `fdc`, `ftso`, `fcc`, `smart-accounts`, `delegation`, `pchain`, `governance`, `chain`, `http`). `release` and `deploy` are the scopes reserved for the `chore` types above.

## HTTP and deployment

- A `GET` that accepts `text/html` on `/` or `/mcp` is the public page. Every other GET stays `405`, so an MCP client on the bare host does not receive HTML. `GET /health` must stay a 200 for the process health check. MCP stays on `POST /mcp` and `POST /`.
- The server is read-only on every transport. `MCP_ALLOW_REMOTE_EXECUTE` must keep throwing in HTTP mode.
- The image builds with `docker build -t flare-mcp .` from the lockfile (`pnpm install --frozen-lockfile`), runs as `USER node`, and configures the network through environment variables. Do not bake secrets or a network-specific config file into the image.

## Documentation

- `README.md` is for operators: what the server is, how to run it, and the tool catalog. Keep the Flare logo, the short description, and the Overview section at the top.
- When a tool's behavior changes, update its README row in the same change. The catalog is the contract clients are told about.
- Search the Flare Developer Hub (`docs_search`, then `docs_fetch` on the section it returns) before describing a protocol flow from memory. Prefer the hub over invented addresses or deprecated State Connector terminology.

## agents: typescript

Flag these in review:

- A new protocol contract address literal anywhere except `FLARE_CONTRACT_REGISTRY`.
- A tool registered without `readAnnotations` or `txAnnotations`, or a tool that signs or broadcasts.
- An `execute` parameter, or a signer, on any transport. The server is read-only.
- A `sendTransaction` or wallet client call. Signing is not implemented.
- Imports that drop the `.js` suffix, or CommonJS `require`.
- A renamed tool with no entry in `src/tools/aliases.ts`.
- A new `register*` function that `createServer()` does not call.
- Zod fields with no `.describe()`.

## agents: security

Treat signing and XRPL payment construction as critical.

- `MCP_ALLOW_REMOTE_EXECUTE` in HTTP mode must keep throwing. The server does not sign or broadcast on any transport. Transaction builders return an unsigned transaction.
- Logging, returning, or committing a private key is a finding.
- Smart Accounts payment builders must not set an XRPL destination tag.
- Do not add an FCC tool that submits an instruction. Only an extension's InstructionSender may do that.
- Do not add a tool that signs or submits an XRPL transaction.

## agents: infrastructure

- The production image must stay multi-stage, install from `pnpm-lock.yaml`, and run as a non-root user.
- `HEALTHCHECK` must hit `GET /health`.
- Runtime differences (network, RPC URLs) come from environment variables, not from files copied in at build time.
- Do not add a database or a persistent volume. The server is stateless. Caches are in-memory.
