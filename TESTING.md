# End-to-end checks

`pnpm run test:e2e` runs [`scripts/e2e.test.mjs`](scripts/e2e.test.mjs) on Node's test runner (`node --test`). It connects one MCP SDK client to `node dist/index.js` and keeps that connection for the whole run. Merge requests run it from [`.gitlab-ci.yml`](.gitlab-ci.yml) after `pnpm run typecheck` and `pnpm run build`. `.gitlab-ci.yml` sets `GIT_LFS_SKIP_SMUDGE: "0"` so the checkout has the launch-page videos, not LFS pointers.

Calls go over stdio, one at a time, on Flare mainnet unless a check says otherwise. An unexpected tool error fails the run. So does a successful call whose `structuredContent` is missing or lacks a field the JSON text has: that field is missing from the tool's `outputSchema`. A rejected call must fail, and its error text must contain the phrase in the table. No tool accepts `execute`. Build first: `pnpm run build`.

Each tool is one test. The run prints a pass or fail line per tool and writes `junit.xml`, which GitLab shows on the merge request. A call that fails with a rate limit, timeout, or 5xx from a live service is retried after 10 and then 30 seconds. Calls are spaced 300 ms apart to stay under the public RPC rate limit.

## Live data and fixtures

The checks find their inputs on chain where they can, and fall back to [`scripts/e2e-fixtures.json`](scripts/e2e-fixtures.json):

| Input | Found live | Fallback |
|---|---|---|
| Transaction hash | A block 20 behind head, so every RPC node and the FDC verifier have it | Fixture hash |
| FDC proof | A recent `AttestationRequest` from `FdcHub` whose round is finalized. Up to five requests are tried | Fixture request and round. The run fails if that proof is gone too |
| Redemption request | The latest `RedemptionRequested` in the last 12000 blocks | Fixture id. Skipped if the AssetManager has deleted it |
| FCC instruction | The latest `TeeInstructionsSent` in the last 12000 Coston2 blocks | Fixture transaction. Skipped if Coston2 no longer has it |

The fixtures hold no contract addresses. AssetManagerFXRP and the FXRP token come from the registry, and the checks compare what each tool reports against that.

## Catalog

- `initialize` reports the server name `flare-mcp`.
- `tools/list` succeeds. Every tool has `readOnlyHint: true`, an object `inputSchema`, an object `outputSchema`, and no `execute` property. The listed names match the table below exactly, so a new tool fails until it has a row in the script's `steps` table. Transaction builders are called and must return a prepared transaction.
- The tools with `openWorldHint: false` are exactly `PURE_TOOLS` in the script (local encoders and decoders). Every builder (`*_build_*` and `sa_encode_instruction`) has `destructiveHint: false` and `openWorldHint: true`.
- Resources include `networks://index`, `contracts://flare`, `feeds://flare`, `fdc://attestation-types`, `proposals://index`, and `fdc://attestation-types/EVMTransaction`. `networks://index` and `fdc://attestation-types/EVMTransaction` are read and parsed as JSON.
- Prompts include `mint-fxrp`, `redeem-fxrp`, `delegate-and-claim`, and `choose-validator`. `mint-fxrp` returns messages.
- Retired Web2Json tools, prompts and resources are absent; generic FDC requests reject the retired attestation type and source.

## Read-only tools

| Tool | Check |
|---|---|
| `network_get_info` | `networks` has Flare with chain id 14, native currency `FLR`, and not a testnet |
| `registry_list_contracts` | Registry address is `FLARE_CONTRACT_REGISTRY`, and there is an `AssetManagerFXRP` row |
| `registry_get_contract_address` | `WNat` resolves on Flare. `AssetManagerFXRP` is the address from the registry list |
| `chain_get_status` | Returns the latest block number |
| `chain_get_block` | Reads the block 20 behind head and keeps a transaction hash (or the fixture hash) |
| `chain_get_transaction` | Returns that transaction, with the same hash |
| `chain_get_logs` | `Transfer` logs from `WNat` over 30 blocks |
| `contract_explore` | Explores `WNat` and lists a no-argument view |
| `contract_read` | `WNat.symbol()` is `WFLR`; `FtsoV2.getFeedId(0)` names `FLR/USD` in `feedNames` |
| `fassets_list` | FXRP uses the registry's AssetManagerFXRP, with 6 decimals |
| `fassets_get_info` | Symbol `FXRP`, 6 decimals, underlying `XRP`, and the same AssetManager and token. On the token, `symbol()` is `FXRP` and `assetManager()` is the registry's AssetManagerFXRP |
| `fassets_get_settings` | Returns without error |
| `fassets_get_collateral_types` | Returns without error |
| `fassets_list_agents` | Returns an agent vault and an FXRP `lotSize` |
| `fassets_get_agent_info` | Returns that agent |
| `fassets_get_minting_info` | Returns without error |
| `fassets_prepare_minting_payment` | Net `10` mints `10 FXRP`. Gross amount is that plus the minting and executor fees |
| `fassets_encode_minting_memo` | Returns without error |
| `fassets_get_minting_status` | A zero transaction id returns without error |
| `fassets_get_minting_tags` | Returns without error |
| `fassets_get_collateral_reservation` | `lots: 1` returns without error |
| `fassets_get_redemption_info` | Returns without error |
| `fassets_get_redemption_queue` | Returns without error |
| `fassets_get_core_vault_info` | Core Vault underlying address is the mint payment destination |
| `fassets_get_balance` | Returns the registry address balance. Zero is a success |
| `fassets_get_redemption_request` | Reads a recent request id, or the fixture id. Skipped when neither exists |
| `fdc_lookup_attestation_type` | `attestationTypes` lists `EVMTransaction` |
| `fdc_get_round_status` | Returns without error |
| `fdc_prepare_request` | AddressValidity for an XRPL address returns an `abiEncodedRequest` |
| `fdc_prepare_evm_transaction` | That transaction hash returns an `abiEncodedRequest` with the default one confirmation |
| `fdc_get_proof` | A proof for a recent live request comes back `ready`, or the fixture proof does |
| `fdc_verify_proof` | That proof is `valid` |
| `ftso_list_feeds` | Returns without error |
| `ftso_feed_id` | `FLR/USD` encodes to a `0x` feed id named `FLR/USD` |
| `ftso_lookup_feed` | `FLR/USD` has that same feed id |
| `ftso_get_feeds` | Same feed id, and the `FLR/USD` price is greater than 0. With `NOTAFEEDZZZ/USD` added, `FLR/USD` is still returned and the other is in `unknownFeeds` |
| `ftso_get_cross_rate` | BTC/ETH returns without error |
| `ftso_get_anchor_feeds` | `FLR/USD` returns without error |
| `ftso_get_volatility_incentive` | Returns without error |
| `rng_get_random_number` | Returns without error |
| `sa_get_info` | Returns without error |
| `sa_get_account` | Returns the registry address account. Zero balances are a success |
| `sa_encode_instruction` | `fxrp_transfer` of `1` encodes that instruction, value `1000000`, and the same recipient. It does not return an XRPL payment |
| `sa_decode_instruction` | Decoding that reference returns the same instruction, value, and recipient |
| `sa_build_custom_instruction` | Builds a `symbol()` call on `WNat` for an XRPL address. Nothing is submitted |
| `sa_build_recovery_instruction` | `fast_forward_nonce` returns without error |
| `sa_check_transaction` | A zero transaction id returns without error |
| `wnat_get_balance` | WNat address matches the registry lookup, and the wrapped balance is in `WFLR` |
| `delegation_list_providers` | Returns without error |
| `delegation_get_status` | Returns the registry address. An empty delegation is a success |
| `rewards_get_state` | Returns the registry address |
| `staking_get_stakes` | Returns the registry address |
| `pchain_get_validators` | Returns a node id |
| `pchain_get_validator` | That node has a P-chain address |
| `pchain_get_balance` | Returns that P-chain address |
| `governance_list_proposals` | FIP series with `limit: 2` returns 2 proposals and a `total` of at least 2 |
| `governance_get_proposal` | Returns that proposal |
| `docs_search` | A search for `proof-based flow` returns the Smart Accounts overview section `proof-based-flow-payment-reference`, with that anchor in the URL, a heading, a word count, and an excerpt |
| `docs_fetch` | Fetches that section by anchor and again from the `#anchor` URL. The page URL without a hash returns the whole page, which is longer and has no `section` |
| `fcc_get_info` | Returns without error on Flare mainnet |
| `fcc_list_extensions` | On Coston2 (mainnet has no extensions yet), returns an extension id |
| `fcc_get_extension` | Returns that extension |
| `fcc_list_tee_machines` | Returns a TEE id |
| `fcc_get_tee_machine` | Returns that machine |
| `fcc_get_operation_fee` | `GREETING` / `SAY_HELLO` returns without error |
| `fcc_get_instruction` | Decodes a `TeeInstructionsSent` transaction with `fetchResult: false`. Skipped when there is no recent one and the fixture is gone |
| `fassets_build_execute_minting` | Prepared unsigned `executeDirectMinting` transaction. Not broadcast |
| `fassets_build_mark_unblocked_minting_allowed` | Prepared unsigned transaction for a zero transaction id. Not broadcast |
| `fassets_build_reserve_minting_tag` | Prepared unsigned `reserve` transaction. Not broadcast |
| `fassets_build_set_minting_tag_recipient` | Prepared unsigned transaction for tag `0`. Not broadcast |
| `fassets_build_set_minting_tag_executor` | Prepared unsigned transaction for tag `0`. Not broadcast |
| `fassets_build_transfer_minting_tag` | Prepared unsigned transaction for tag `0`. Not broadcast |
| `fassets_build_legacy_reserve_collateral` | Prepared unsigned `reserveCollateral` for 1 lot on the listed agent. Not broadcast |
| `fassets_build_legacy_execute_minting` | Prepared unsigned `executeMinting` transaction. Not broadcast |
| `fassets_build_redeem` | Prepared unsigned redeem of 1 lot to an XRPL address. Not broadcast |
| `fassets_build_redemption_payment_default` | Prepared unsigned `xrpRedemptionPaymentDefault` transaction. Not broadcast |
| `fassets_build_transfer` | Prepared unsigned transfer of `1` FXRP. Not broadcast |
| `fdc_build_attestation_request` | Prepared unsigned `requestAttestation` for the AddressValidity request. Not broadcast |
| `ftso_build_volatility_incentive` | Prepared unsigned `offerIncentive` transaction. Not broadcast |
| `sa_build_executor_transaction` | Prepared unsigned `executeDirectMintingWithData` transaction. Not broadcast |
| `wnat_build_wrap` | Prepared unsigned wrap of `1`. Not broadcast |
| `wnat_build_unwrap` | Prepared unsigned unwrap of `1`. Not broadcast |
| `delegation_build_delegate` | Prepared unsigned delegation of 100% to the listed provider. Not broadcast |
| `delegation_build_undelegate_all` | Prepared unsigned `undelegateAll` transaction. Not broadcast |
| `rewards_build_claim` | Prepared unsigned claim for a listed provider that has unclaimed rewards. Skipped when none of the listed providers do |

## Rejected calls

Each of these must return a tool error:

| Call | Error contains |
|---|---|
| `network_get_info` with `network: "mainnet"` | `Invalid option: expected one of` |
| `wnat_get_balance` with `address: "not-an-address"` | `Invalid EVM address` |
| `registry_get_contract_address` with `name: "NotAContract"` | `not registered` |
| `fassets_get_info` with `fasset: "NOPE"` | `not found` |
| `fassets_prepare_minting_payment` with a recipient and no amount | `exactly one of netAmount or grossAmount` |
| `fassets_get_redemption_request` with request id `1` | `InvalidRequestId` |
| `fdc_prepare_request` AddressValidity with no address | `AddressValidity needs address` |
| `contract_read` `WNat.notAFunction` | `No function` and `notAFunction` |
| `ftso_lookup_feed` `NOTAFEEDZZZ` | `is not an FTSO feed` |
| `docs_fetch` `https://example.com` | `Only https://dev.flare.network` |
| `docs_fetch` overview with section `not-a-real-section` | `No section "not-a-real-section"` |
| `governance_get_proposal` id `nope` | `Invalid proposal id` |
| `sa_encode_instruction` `fxrp_transfer` of `1` with no recipient | `fxrp_transfer needs recipient` |

Over HTTP, `fdc_get_proof` for the active round (not on the DA Layer yet) and for a far-future round answers `pending` with a `nextStep` in under 5 s. Against a fake DA Layer (`FLARE_DA_LAYER_URL`), a round that arrives during the wait comes back `ready`, and a client that disconnects during the wait leaves no further DA Layer calls.

Against a fake upstream over stdio, an HTML reply from the DA Layer (`ftso_get_anchor_feeds`) or the verifier (`fdc_prepare_request`) is a tool error that names the service and says the body is not JSON, and a DA Layer that never answers is a tool error within 15 s (`did not answer within 10 s`).

HTTP, after the stdio pass: `GET /` and `GET /mcp` without `Accept: text/html` are 405, `GET /` with `Accept: text/html` is 200 HTML and includes `https://mcp.flare.network`, `GET /media/flare-mcp-use-cases-16x9.mp4` and the `-light` cut are 200 `video/mp4`, a Range request for the first 12 bytes of the 16x9 video starts with an MP4 `ftyp` box, `GET /health` is 200 with `status: "ok"` and `readOnly: true`, then `tools/list` over Streamable HTTP. Every tool has `readOnlyHint: true` and no `execute` property. The read-only calls are not repeated. `MCP_ALLOW_REMOTE_EXECUTE` is not set.

## Protocol negotiation

A 2026-era client (`versionNegotiation: { mode: "auto" }`) connects once over HTTP and once over stdio. Over HTTP a recording `fetch` logs each request's JSON-RPC method and its `Mcp-Method`, `Mcp-Name` and `MCP-Protocol-Version` headers. In both cases the client first probes with `server/discover` (`Mcp-Method: server/discover`, version `2026-07-28`), then lists tools and calls `ftso_feed_id`, which must return `BTC/USD` in `structuredContent`.

The client must negotiate `2026-07-28`, and `server/discover` must offer it. No `initialize` is sent. Over HTTP every request carries `Mcp-Method` equal to its method and version `2026-07-28`, and `tools/call` carries `Mcp-Name`. `server/discover` and `tools/list` are `cacheScope: "public"` with a positive `ttlMs`; `resources/read` of `networks://index` stays `private` with `ttlMs: 0`, because resources are live data.

The main stdio client and the existing HTTP check are plain 2025 clients, so 2025-era clients stay covered.

## Tool instrumentation

`pnpm run test:unit` runs [`scripts/metrics.test.mjs`](scripts/metrics.test.mjs) against `dist/` (build first). It registers in-memory OpenTelemetry trace and metric providers, defines test tools with `defineTool`, and checks:

- A successful call returns `structuredContent` and a `tools/call <name>` span with the tool name, network, request id and arguments, and no `error.type`.
- A thrown error keeps its class name in `error.type` on the span and the duration histogram, records an exception event, and comes back as a tool error.
- A result that breaks its `outputSchema` is recorded as `ZodError`.
- An unknown network is labelled `default`, and a missing request id is left off the span.
- `mcp.sessions` keeps at most 50 client names; the rest are counted as `other`.
- A tool span takes `mcp.protocol.version` from the 2026 `_meta` envelope.
- `describeRequest` reads the method, protocol version and client from the 2026 envelope, or from `initialize` and the `MCP-Protocol-Version` header (2025). Unknown versions become `other`, and names are cut to 100 characters.
- Every method except `tools/call` and notifications records `mcp.server.operation.duration` with `mcp.protocol.version`; an unknown method is `other`, and an HTTP status of 400 or more is the `error.type`.
- Over HTTP, in process, a 2026 client and a 2025 client each list tools and call one: the tool span has the right protocol version, the request log names the client and version, the connection is counted in `mcp.sessions`, and `tools/list` has a duration.

It needs no network access: `ftso_feed_id` encodes a feed id offline.
