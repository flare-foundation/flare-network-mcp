---
name: choose-validator
description: Choose a Flare P-chain validator to stake FLR to. Use when the user wants to compare validators, pick a node by stake, fee, or uptime, check minDelegatorStake, or see where to stake in the Flare Portal.
---

# Choose a P-chain validator

Help the user pick a P-chain validator to stake (delegate) FLR to. Ask for the network (if not given, the tools use the server's default network), the FLR amount (a decimal string such as "50000"), and the planned duration in days when they have not given them.

## Steps

1. Call `pchain_get_validators` with `connectedOnly=true`. Show the totals and `minDelegatorStake`, and check that the amount meets it.
2. Shortlist validators whose `endTime` is after the staking period ends. A delegation cannot outlast the validator. Prefer high uptime, a reasonable delegation fee, and nodes run by registered FTSO providers.
3. Call `pchain_get_validator` for the top 3. Compare own stake, delegated stake, delegators, and reward owners.
4. Recommend one and explain the trade-offs. Staking itself is a P-chain transaction done in the Flare Portal or with flare-stake. This server only reads P-chain data.
5. After they stake, `staking_get_stakes` with their C-chain address shows the mirrored stake, and rewards appear as `MIRROR` claims in `rewards_get_state`.
