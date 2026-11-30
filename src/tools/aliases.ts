import type { McpServer } from "@modelcontextprotocol/server";

/**
 * Tools renamed to the `<area>_<verb>_<noun>` scheme, keyed by their old name. Old names stay callable
 * (saved prompts, docs, clients holding a stale tool list) but are not listed, so the tool list does not double.
 * Remove an entry only in a release that announces it.
 */
export const TOOL_ALIASES: Record<string, string> = {
  get_contract_address: "registry_get_contract_address",
  list_contracts: "registry_list_contracts",
  get_network_info: "network_get_info",

  list_fassets: "fassets_list",
  get_fasset_info: "fassets_get_info",
  get_fasset_settings: "fassets_get_settings",
  get_fasset_balance: "fassets_get_balance",
  transfer_fasset: "fassets_build_transfer",
  get_collateral_types: "fassets_get_collateral_types",
  list_agents: "fassets_list_agents",
  get_agent_info: "fassets_get_agent_info",
  get_core_vault_info: "fassets_get_core_vault_info",

  get_minting_info: "fassets_get_minting_info",
  get_minting_status: "fassets_get_minting_status",
  prepare_minting_payment: "fassets_prepare_minting_payment",
  encode_minting_memo: "fassets_encode_minting_memo",
  execute_minting: "fassets_build_execute_minting",
  get_minting_tags: "fassets_get_minting_tags",
  reserve_minting_tag: "fassets_build_reserve_minting_tag",
  set_minting_tag_executor: "fassets_build_set_minting_tag_executor",
  set_minting_tag_recipient: "fassets_build_set_minting_tag_recipient",
  transfer_minting_tag: "fassets_build_transfer_minting_tag",
  mark_unblocked_minting_allowed: "fassets_build_mark_unblocked_minting_allowed",
  get_collateral_reservation: "fassets_get_collateral_reservation",
  legacy_reserve_collateral: "fassets_build_legacy_reserve_collateral",
  legacy_execute_minting: "fassets_build_legacy_execute_minting",

  redeem: "fassets_build_redeem",
  redemption_payment_default: "fassets_build_redemption_payment_default",

  // Previous write-style names. Transaction builders return an unsigned transaction.
  fassets_execute_minting: "fassets_build_execute_minting",
  fassets_mark_unblocked_minting_allowed: "fassets_build_mark_unblocked_minting_allowed",
  fassets_reserve_minting_tag: "fassets_build_reserve_minting_tag",
  fassets_set_minting_tag_recipient: "fassets_build_set_minting_tag_recipient",
  fassets_set_minting_tag_executor: "fassets_build_set_minting_tag_executor",
  fassets_transfer_minting_tag: "fassets_build_transfer_minting_tag",
  fassets_legacy_reserve_collateral: "fassets_build_legacy_reserve_collateral",
  fassets_legacy_execute_minting: "fassets_build_legacy_execute_minting",
  fassets_redeem: "fassets_build_redeem",
  fassets_redemption_payment_default: "fassets_build_redemption_payment_default",
  fassets_transfer: "fassets_build_transfer",
  fdc_request_attestation: "fdc_build_attestation_request",
  ftso_offer_volatility_incentive: "ftso_build_volatility_incentive",
  sa_execute_custom_instruction: "sa_build_executor_transaction",
  wnat_wrap: "wnat_build_wrap",
  wnat_unwrap: "wnat_build_unwrap",
  delegation_delegate: "delegation_build_delegate",
  delegation_undelegate_all: "delegation_build_undelegate_all",
  rewards_claim: "rewards_build_claim",
  get_redemption_info: "fassets_get_redemption_info",
  get_redemption_queue: "fassets_get_redemption_queue",
  get_redemption_request: "fassets_get_redemption_request",
};

type ToolCallRequest = { params: { name: string } };

/**
 * Routes calls to old tool names to their new names. Must run before the first registerTool: McpServer installs
 * its tools/call handler then, and this wraps that handler as it is set.
 */
export function enableToolAliases(server: McpServer) {
  const lowLevel = server.server;
  const setRequestHandler = lowLevel.setRequestHandler.bind(lowLevel);
  lowLevel.setRequestHandler = ((method: unknown, handlerOrSchemas: unknown, maybeHandler?: unknown) => {
    if (method !== "tools/call" || maybeHandler !== undefined) {
      return maybeHandler === undefined
        ? setRequestHandler(method as never, handlerOrSchemas as never)
        : setRequestHandler(method as never, handlerOrSchemas as never, maybeHandler as never);
    }
    const handler = handlerOrSchemas as (request: ToolCallRequest, ctx: unknown) => unknown;
    return setRequestHandler(
      "tools/call",
      ((request: ToolCallRequest, ctx: unknown) => {
        const renamed = TOOL_ALIASES[request.params.name];
        const routed = renamed ? { ...request, params: { ...request.params, name: renamed } } : request;
        return handler(routed, ctx);
      }) as never,
    );
  }) as typeof lowLevel.setRequestHandler;
}
