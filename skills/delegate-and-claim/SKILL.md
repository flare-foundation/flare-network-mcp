---
name: delegate-and-claim
description: Delegate WFLR to FTSO data providers and claim rewards on Flare. Use when the user wants to wrap FLR, delegate or redelegate WFLR, pick FTSO providers, check vote power, or claim delegation or staking rewards.
---

# Delegate WFLR and claim rewards

Help the user manage FTSO delegation and rewards. Ask for the network (if not given, the tools use the server's default network) and the Flare address that delegates and owns the rewards when they have not given them.

Contract addresses come from the FlareContractRegistry at runtime. Do not hardcode them.

## Steps

1. Call `delegation_get_status`. Show the WFLR balance, vote power, current delegations, and P-chain stakes.
2. Call `rewards_get_state`. Show unclaimed rewards per epoch and claim type, and the next claimable epoch.
3. If they want to delegate or redelegate, call `delegation_list_providers` and recommend up to 2 providers. Weigh fee, registration this epoch, and vote power. `delegation_build_delegate` replaces all current delegations.
4. If they hold FLR but little WFLR, offer `wnat_build_wrap` first. Tell them to keep some FLR for gas.
5. Call `rewards_build_claim` for the unclaimed epochs. Ask whether to receive them wrapped (`wrap=true`).

This server is read-only. Transaction builders return an unsigned transaction and a simulation. Show that transaction so the user can sign it in their own wallet. Do not try to broadcast it.
