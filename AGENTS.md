# Flare Network MCP

Guidance for AI agents working in this repository. Read this before changing tools, chain calls, or the HTTP server.

The README is the user-facing manual. This file is how to change the server without breaking its safety rules. Content above the `## agents:` headings applies to every reviewer. Headings below that are for the matching review agent.

## Project overview

`flare-mcp` is an MCP server for the Flare network. It resolves protocol contracts from the FlareContractRegistry at runtime and exposes tools for FAssets, FDC, FTSO, FCC, Smart Accounts, delegation and rewards, P-chain reads, governance proposals, and the Flare Developer Hub.

Two transports share one server:

- **stdio** (`src/index.ts` by default) for local clients.
- **Streamable HTTP** (`--http` or `MCP_TRANSPORT=http`, `src/server/http.ts`) for remote clients. `createMcpHandler` serves the 2026-07-28 protocol and 2025-era clients, with a new server per request.

Both transports are read-only. Transaction builders return an unsigned transaction for the caller to sign.

Default network is `flare` (mainnet). Pass `network=coston2` for the dApp testnet. Supported names: `flare`, `coston2`, `songbird`, `coston`.

## Tech stack

- TypeScript, ESM, `"type": "module"`, Node.js 22 or newer, which pnpm 12 needs (the Docker image and CI use Node 24)
- `@modelcontextprotocol/server`, `@modelcontextprotocol/client`, and `@modelcontextprotocol/node` (SDK v2). HTTP uses `createMcpHandler` with `legacy: "stateless"`, and stdio uses `serveStdio`. Both serve 2026-07-28 and 2025-era clients.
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
pnpm run test:unit     # defineTool, metrics, fetchJson, log privacy and abuse guards against dist/, no network. Merge requests run this
pnpm run test:e2e      # live read-only checks against dist/. Merge requests run this
pnpm run dev           # stdio from source (tsx)
pnpm run dev:http      # HTTP from source
pnpm run inspect       # MCP Inspector against source
pnpm run lint:check    # oxlint
pnpm run format:check  # prettier --check (pnpm run format writes)
```

`pnpm run test:unit` ([`scripts/metrics.test.mjs`](scripts/metrics.test.mjs), [`scripts/upstream.test.mjs`](scripts/upstream.test.mjs), [`scripts/privacy.test.mjs`](scripts/privacy.test.mjs), [`scripts/hardening.test.mjs`](scripts/hardening.test.mjs)) covers `defineTool`, metrics, `fetchJson`, log privacy, the rate limit and refused URLs; build first. The CI lint job runs `typecheck`, `lint:check` and `format:check` (`LINT_PNPM_COMMANDS` in `.gitlab-ci.yml`); run `pnpm run format` before pushing. `pnpm run typecheck` is the check to run after TypeScript changes. Merge requests also run `pnpm run test:e2e` ([`.gitlab-ci.yml`](.gitlab-ci.yml)): [`scripts/e2e.test.mjs`](scripts/e2e.test.mjs) connects an MCP SDK client to the build and calls every read-only tool on Node's test runner. The test needs the real launch-page videos, which the top-level `GIT_LFS_SKIP_SMUDGE: "0"` in `.gitlab-ci.yml` checks out.

Clients that launch `dist/index.js` need `pnpm run build` before they see new tools. `.mcp.json` runs `src/index.ts` through tsx and does not.

## Project structure

```text
src/
  index.ts            # entry: stdio, or HTTP with --http / MCP_TRANSPORT=http
  telemetry.ts        # OpenTelemetry, preloaded with --import
  server/             # what clients connect to
    server.ts         # createServer(): instructions, tool registration order
    http.ts           # Streamable HTTP, health
    home.ts           # reads public/ for the HTTP server
    prompts.ts        # guided workflows
    resources.ts      # MCP resources
    skills.ts         # loads ../../skills
  core/               # shared by everything
    config.ts         # networks, registry address, env
    clients.ts        # viem public client (read-only, no signer); fetchJson and daLayer for the DA Layer and verifier
    registry.ts       # contract addresses from the FlareContractRegistry
    abis.ts errors.ts # ABIs and FAssets custom errors
    tx.ts             # unsigned transaction + eth_call simulation
    format.ts         # JSON with bigints, error text, amounts
    metrics.ts        # request and tool metrics
    privacy.ts        # tool arguments, IPs and error text for logs and spans: secrets redacted, pseudonyms in production
  protocols/          # protocol logic used by the tools (fassets, fdc, ftso, fcc, smart-accounts, …)
  tools/              # MCP tool registration (thin)
    common.ts         # shared zod params, output schemas and annotations
    define.ts         # defineTool(): registration, structured output, metrics
public/               # launch page (index.html), favicon.svg, and media/ (videos in Git LFS), served over HTTP
skills/               # Skills over MCP (SKILL.md). Loaded once and attached to every server. Not compiled.
```

Protocol logic stays in `src/protocols/` (`fassets.ts`, `fdc.ts`, and the rest). `src/tools/*.ts` validates input, calls those modules, and shapes the MCP result. Register every new tool module from `createServer()` in `src/server/server.ts`. Imports point down only: `core/` imports nothing else in `src/`, and `protocols/` imports only `core/` and other protocols. Do not patch `McpServer` or its low-level `server`: wrap behaviour in `defineTool` instead.

## Adding or changing a tool

1. Name it `<area>_<verb>_<noun>` (`fassets_get_info`, `pchain_get_validators`).
2. Register it with `defineTool(tools, name, config, fn)` from `src/tools/define.ts` in the matching `src/tools/*.ts` file, not with `server.registerTool`. Reuse params from `src/tools/common.ts` (`networkParam`, `addressParam`, `proofParam`, `fromParam`). `server.ts` builds the tool list once per process, and every per-request server registers the same definitions.
3. Mark reads with `readAnnotations`, tools that compute locally and call no external service with `pureAnnotations` (`openWorldHint: false`), and transaction builders, EVM or XRPL, with `txAnnotations`. Every tool keeps `readOnlyHint: true`: building and simulating does not change chain state. Leave `idempotentHint` unset.
4. Give it an `outputSchema`: a `z.object` describing the JSON the tool returns, with bigints as `z.string()`. Reuse `networkOut`, `amountOut` and `preparedTxOut` from `src/tools/common.ts`. `typecheck` catches a schema field with the wrong type or one `fn` does not return. It cannot catch a returned field the schema leaves out: `test:e2e` fails on those. Return an object, never a bare array. Avoid `Record<string, unknown>` results and `as never` reads in tools, because they switch that check off. `defineTool` sends compact JSON text and the `structuredContent`. If the result does not match the schema (an outside service changed shape), it still returns the data as text, marks it as a tool error, and logs `output_schema_mismatch`. It turns a thrown error into a tool error, and records metrics.
5. Resolve every protocol contract with `getContractAddress` / the registry helpers. Do not paste a new address literal, in `src/`, in `scripts/`, or in a test fixture. The one allowed constant is `FLARE_CONTRACT_REGISTRY` in `src/core/config.ts` (same address on every network).
6. Renaming a tool breaks clients that call the old name, and there are no aliases. Rename only in a release that lists the old and new names in the README's Renamed tools table.
7. Update three docs in the same change: the tool table in `README.md`, the `instructions` string in `src/server/server.ts` when the area's workflow changes, and this file when a convention changes. A workflow that has a skill is written once, in `skills/<name>/SKILL.md`. The prompt of the same name serves that text, and its arguments live in `WORKFLOW_ARGS` in `src/server/prompts.ts`. The skill names in the instructions come from the loaded catalog. If `skills/` is missing, the server logs a warning and starts without skills or their prompts, and `pnpm run test:e2e` fails. Do not register any other resource on `skill://`.
8. Run `pnpm run typecheck`. A new read-only tool also needs a row in the `steps` table of [`scripts/e2e.test.mjs`](scripts/e2e.test.mjs) and a row in [TESTING.md](TESTING.md); merge-request CI fails if the row is missing.

The server is read-only on every transport. Transaction builders return `to`, `data`, `value`, a human-readable summary, and an `eth_call` simulation. They do not sign or broadcast. Signing belongs in a later change. Follow the existing helpers in `src/core/tx.ts` rather than calling `sendTransaction` from a tool file.

## Conventions

- ESM imports use the `.js` suffix (`from "./config.js"`), matching `NodeNext`.
- Network selection goes through `getNetworkConfig`. Endpoint overrides are `<NETWORK>_RPC_URL`, `<NETWORK>_DA_LAYER_URL`, `<NETWORK>_VERIFIER_URL`, and `<NETWORK>_P_CHAIN_URL`.
- Call an outside JSON service (DA Layer, verifier) with `fetchJson` or `daLayer` from `src/core/clients.ts`, and pass the tool's abort signal. They time out (10 s by default) and name the service when it fails, answers with an error status, or sends a body that is not JSON.
- Amounts that users type are decimal strings (`"10"`, `"12.5"`) at the tool boundary. Convert to base units inside the protocol module.
- Describe every input zod field. Clients show those strings as the tool schema. Describe an output field when its name and type do not explain it (units, null meaning, what to pass it to). Output schemas are in every `tools/list`, so keep those descriptions short.
- FCC has no transaction builder. Instructions are sent only by an extension's own InstructionSender.
- This server never submits an XRPL transaction and never sets a destination tag on a Smart Accounts Core Vault payment. Return the payment for the user to sign.
- Do not read `.env`. Configuration examples belong in `.env.example`.
- Do not log private keys or API keys. Tool arguments, caller IPs and error text reach logs and spans only through `argsForLog`, `ipForLog` and `forLog` (`src/core/privacy.ts`). They always redact URL queries, shorten hex longer than 64 bytes, and with `MCP_LOG_ANONYMIZE` (production) replace IPs, addresses and hashes with daily pseudonyms.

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

- A `GET` that accepts `text/html` on `/` or `/mcp` is the launch page. `GET /media/` serves only the launch videos and posters, including the `-light` cuts, streamed with range requests. The videos live in Git LFS (`public/media/*.mp4` in `.gitattributes`). A checkout without Git LFS leaves pointer files: the Docker build refuses them, and the e2e test fails on them. CI checks out the real files because `.gitlab-ci.yml` sets `GIT_LFS_SKIP_SMUDGE: "0"` at the top level. A job-level value does not reach the release image job, which runs in the component's child pipeline. Every other GET on `/` or `/mcp` stays `405`, so an MCP client on the bare host does not receive HTML. `GET /health` must stay a 200 for the process health check. MCP stays on `POST /mcp` and `POST /`.
- The server is read-only on every transport. `MCP_ALLOW_REMOTE_EXECUTE` must keep throwing in HTTP mode.
- MCP POSTs are rate limited per caller IP (`MCP_RATE_LIMIT_PER_MINUTE`, in `src/server/http.ts`) before the body is read. Refuse likely abuse through `recordBlocked` (`src/core/metrics.ts`): it counts `mcp.blocked` by `reason` and puts `blocked` on the request's log line, which is what alerting watches. Add a reason there for a new refusal.
- The GKE gateway ends a request after 30 s (`timeoutSec` in `backendpolicy.yaml`). A tool that waits must stop at `MAX_WAIT_SECONDS` (20 s over HTTP) and return `pending` with a `nextStep`, stop when the `signal` from `defineTool` aborts, and give each upstream `fetch` a timeout.
- The image builds with `docker build -t flare-mcp .` from the lockfile (`pnpm install --frozen-lockfile`), runs on distroless Node 24 as UID 10001 (matching `runAsUser` in the Helm chart), and configures the network through environment variables. Do not bake secrets or a network-specific config file into the image.

## Documentation

- `README.md` is for users and operators: what the server is, how to connect a client, how to run it, and the tool catalog. Keep the Flare logo, the short description, and the Overview section at the top.
- When a tool's behavior changes, update its README row in the same change. The catalog is the contract clients are told about.
- Search the Flare Developer Hub (`docs_search`, then `docs_fetch` on the section it returns) before describing a protocol flow from memory. Prefer the hub over invented addresses or deprecated State Connector terminology.

## agents: typescript

Flag these in review:

- A new protocol contract address literal anywhere except `FLARE_CONTRACT_REGISTRY`.
- A tool registered without `readAnnotations`, `pureAnnotations` or `txAnnotations`, or a tool that signs or broadcasts.
- An `execute` parameter, or a signer, on any transport. The server is read-only.
- A `sendTransaction` or wallet client call. Signing is not implemented.
- Imports that drop the `.js` suffix, or CommonJS `require`.
- A tool registered with `server.registerTool` instead of `defineTool`, or without an `outputSchema`.
- An assignment over `McpServer` or `server.server` methods (monkey patching the SDK).
- A renamed tool that the README's Renamed tools table does not list.
- A new `register*` function that `createServer()` does not call.
- Zod fields with no `.describe()`.

## agents: security

Treat signing and XRPL payment construction as critical.

- `MCP_ALLOW_REMOTE_EXECUTE` in HTTP mode must keep throwing. The server does not sign or broadcast on any transport. Transaction builders return an unsigned transaction.
- Logging, returning, or committing a private key is a finding.
- Smart Accounts payment builders must not set an XRPL destination tag.
- Do not add an FCC tool that submits an instruction. Only an extension's InstructionSender may do that.
- Do not add a tool that signs or submits an XRPL transaction.
- A `fetch` whose URL a caller or the chain influences must check the host and must not follow redirects (`redirect: "manual"`, 3xx is an error), like `docs_fetch` and the FCC proxy. A followed redirect skips the host check.

## agents: infrastructure

- The production image must stay multi-stage, install from `pnpm-lock.yaml`, and run as a non-root user.
- Health checks are the Helm chart's Kubernetes probes on `GET /health`. The distroless image has no shell or curl, so the Dockerfile has no `HEALTHCHECK` (`checkov:skip=CKV_DOCKER_2`).
- Keep the image's `USER` and the chart's `runAsUser`/`runAsGroup` the same numeric UID.
- Runtime differences (network, RPC URLs) come from environment variables, not from files copied in at build time.
- Do not add a database or a persistent volume. The server is stateless. Caches are in-memory.
