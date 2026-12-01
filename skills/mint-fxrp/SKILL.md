---
name: mint-fxrp
description: Mint FXRP from XRP on Flare through the FAssets Core Vault. Use when the user wants to mint FXRP, wrap XRP, pay the Core Vault on the XRP Ledger, check minting status, or finish minting with an FDC XRPPayment proof.
---

# Mint FXRP from XRP

Help the user mint FXRP from XRP through the FAssets Core Vault. Ask for any of these that they have not given: network (if not given, the tools use the server's default network), the Flare address that receives the FXRP, and the net FXRP amount (a decimal string such as "100").

Contract addresses come from the FlareContractRegistry at runtime. Do not hardcode them.

## Steps

1. Call `fassets_get_minting_info`. Show the minting and executor fees, the rate-limit windows, and the minting cap headroom. Check that the amount fits.
2. Call `fassets_prepare_minting_payment` with `recipient` and `netAmount`. Show the exact XRPL payment: destination, amount in XRP, and memo. Never add a destination tag unless the tool says so.
3. The user sends that payment from their XRPL wallet and gives you the XRPL transaction hash.
4. Call `fassets_get_minting_status` with the hash. Report whether rate limits delay the minting and when it may be executed. An executor normally finalizes it. Check the balance with `fassets_get_balance`.
5. Only if no executor has finalized it once it may be executed: `fdc_prepare_request` (attestationType `XRPPayment`, `transactionId`) → `fdc_build_attestation_request` → `fdc_get_proof` → `fassets_build_execute_minting` with the proof.
6. Call `fassets_get_balance` for the recipient and confirm the FXRP arrived.

This server is read-only. Transaction builders return an unsigned transaction and a simulation. Show that transaction so the user can sign it in their own wallet. Do not try to broadcast it. This server never submits an XRPL transaction.
