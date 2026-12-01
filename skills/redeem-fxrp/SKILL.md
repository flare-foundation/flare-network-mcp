---
name: redeem-fxrp
description: Redeem FXRP back to XRP on Flare. Use when the user wants to redeem FXRP, cash out to an XRPL address, check how much is redeemable now, follow a redemption request, or handle an agent that missed the payment deadline.
---

# Redeem FXRP for XRP

Help the user redeem FXRP back to XRP. Ask for any of these that they have not given: network (if not given, the tools use the server's default network), the Flare address holding the FXRP, the amount (a decimal string such as "25", or "all"), and the XRPL r-address that receives the XRP.

Contract addresses come from the FlareContractRegistry at runtime. Do not hardcode them.

## Steps

1. Call `fassets_get_redemption_info` with the Flare address. Show the balance, `redeemableNow`, the fee, and `maxRedeemedTickets`. `redeemableNow` is redemption queue capacity, not the Core Vault balance.
2. If the amount exceeds `redeemableNow`, say so and suggest splitting it into several redeem calls or redeeming less.
3. Call `fassets_build_redeem` with `underlyingAddress` and `amount` (or lots). Ask whether the XRPL address needs a destination tag (exchanges usually do) and pass `destinationTag` if so. One redeem call uses at most `maxRedeemedTickets` tickets.
4. After it is executed, read the `RedemptionRequested` events from the result and check each request with `fassets_get_redemption_request` until the agent has paid.
5. If an agent misses the payment deadline, explain `fassets_build_redemption_payment_default` (it needs an `XRPPaymentNonexistence` proof) and offer to prepare it.

This server is read-only. Transaction builders return an unsigned transaction and a simulation. Show that transaction so the user can sign it in their own wallet. Do not try to broadcast it.
