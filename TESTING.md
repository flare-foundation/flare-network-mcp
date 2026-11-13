# Inspector checks

`pnpm run test:inspector` runs [`scripts/inspector-ci.mjs`](scripts/inspector-ci.mjs) against `node dist/index.js`. Merge requests run it from [`.gitlab-ci.yml`](.gitlab-ci.yml) after `pnpm run typecheck` and `pnpm run build`.

Calls go over stdio, one at a time, on Flare mainnet unless a check says otherwise. An unexpected tool error fails the run. A rejected call must fail, and its error text must contain the phrase in the table. `execute=true` is never sent. Build first: `pnpm run build`.

## Catalog

- `initialize` reports the server name `flare-mcp`.
- `tools/list --strict` succeeds. Every tool has a boolean `readOnlyHint`. The read-only names match the table below exactly, so a new read-only tool fails until it has a row in the script.
- Resources include `networks://index`, `contracts://flare`, `feeds://flare`, `fdc://attestation-types`, `proposals://index`, and `fdc://attestation-types/Web2Json`. `networks://index` and `fdc://attestation-types/Web2Json` are read and parsed as JSON.
- Prompts include `mint-fxrp`, `redeem-fxrp`, `fdc-attest-web2json`, `delegate-and-claim`, and `choose-validator`. `mint-fxrp` returns messages.

These identities are pinned in [`scripts/inspector-fixtures.json`](scripts/inspector-fixtures.json): AssetManagerFXRP `0x2a3Fe068cD92178554cabcf7c95ADf49B4B0B6A8`, FXRP token `0xAd552A648C74D49E10027AB8a618A3ad4901c5bE`. The registry address is `0xaD67FE66660Fb8dFE9d6b1b4240d8650e30F6019`.

## Read-only tools

| Tool | Check |
|---|---|
| `network_get_info` | Flare is chain id 14, native currency `FLR`, and not a testnet |
| `registry_list_contracts` | Registry address matches, and the `AssetManagerFXRP` row is the pinned address |
| `registry_get_contract_address` | `WNat` resolves on Flare. `AssetManagerFXRP` is the pinned address |
| `chain_get_status` | Returns without error |
| `chain_get_block` | Returns a block and keeps a transaction hash (or the fixture hash) |
| `chain_get_transaction` | Returns that transaction |
| `chain_get_logs` | `Transfer` logs from `WNat` over 30 blocks |
| `contract_explore` | Explores `WNat` |
| `contract_read` | Calls a no-argument `WNat` view from the explore result. `symbol()` is `WFLR` |
| `fassets_list` | FXRP uses the pinned AssetManager and token, with 6 decimals |
| `fassets_get_info` | Symbol `FXRP`, 6 decimals, underlying `XRP`, and the same AssetManager and token. `symbol()` on the token is `FXRP` |
| `fassets_get_settings` | Returns without error |
| `fassets_get_collateral_types` | Returns without error |
| `fassets_list_agents` | Returns an agent vault |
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
| `fassets_get_redemption_request` | Reads a recent request id, or the fixture id |
| `fdc_lookup_attestation_type` | Returns without error |
| `fdc_get_round_status` | Returns without error |
| `fdc_prepare_request` | AddressValidity for an XRPL address returns an `abiEncodedRequest` |
| `fdc_prepare_evm_transaction` | The block's transaction hash returns an `abiEncodedRequest` |
| `fdc_prepare_web2json` | On Coston2, a public URL returns an `abiEncodedRequest` |
| `fdc_decode_web2json` | Decodes `{ title: "flare", id: "1" }` |
| `fdc_get_proof` | The fixture proof comes back `ready` |
| `fdc_verify_proof` | That proof is `valid` |
| `ftso_list_feeds` | Returns without error |
| `ftso_feed_id` | `FLR/USD` encodes to a `0x` feed id named `FLR/USD` |
| `ftso_lookup_feed` | `FLR/USD` has that same feed id |
| `ftso_get_feeds` | Same feed id, and the `FLR/USD` price is greater than 0 |
| `ftso_get_cross_rate` | BTC/ETH returns without error |
| `ftso_get_anchor_feeds` | `FLR/USD` returns without error |
| `ftso_get_volatility_incentive` | Returns without error |
| `rng_get_random_number` | Returns without error |
| `sa_get_info` | Returns without error |
| `sa_get_account` | Returns the registry address account. Zero balances are a success |
| `sa_encode_instruction` | `fxrp_transfer` of `1` encodes that instruction, value `1000000`, and the same recipient |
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
| `governance_list_proposals` | FIP series returns a proposal id |
| `governance_get_proposal` | Returns that proposal |
| `docs_search` | A search for `FTSO` returns a page URL |
| `docs_fetch` | Fetches that page |
| `fcc_get_info` | Returns without error on Coston2, the FCC default |
| `fcc_list_extensions` | Returns an extension id |
| `fcc_get_extension` | Returns that extension |
| `fcc_list_tee_machines` | Returns a TEE id |
| `fcc_get_tee_machine` | Returns that machine |
| `fcc_get_operation_fee` | `GREETING` / `SAY_HELLO` returns without error |
| `fcc_get_instruction` | Decodes a `TeeInstructionsSent` transaction with `fetchResult: false` |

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
| `governance_get_proposal` id `nope` | `Invalid proposal id` |
| `sa_encode_instruction` `fxrp_transfer` of `1` with no recipient | `fxrp_transfer needs recipient` |
| `fcc_get_info` with `network: "flare"` | `FCC is not deployed on flare` |

These write tools must be listed and are not called: `fassets_execute_minting`, `fassets_mark_unblocked_minting_allowed`, `fassets_reserve_minting_tag`, `fassets_set_minting_tag_recipient`, `fassets_set_minting_tag_executor`, `fassets_transfer_minting_tag`, `fassets_legacy_reserve_collateral`, `fassets_legacy_execute_minting`, `fassets_redeem`, `fassets_redemption_payment_default`, `fassets_transfer`, `fdc_request_attestation`, `ftso_offer_volatility_incentive`, `sa_execute_custom_instruction`, `wnat_wrap`, `wnat_unwrap`, `delegation_delegate`, `delegation_undelegate_all`, `rewards_claim`.

HTTP, after the stdio pass: `GET /health` is 200 with `status: "ok"`, then `tools/list --strict` over Streamable HTTP. The read-only calls are not repeated. `MCP_ALLOW_REMOTE_EXECUTE` is not set.
