import { iAssetManagerAbi as assetManagerAbi } from "@flarenetwork/flare-wagmi-periphery-package/contracts/coston2/IAssetManager";
import { iMintingTagManagerAbi as mintingTagManagerAbi } from "@flarenetwork/flare-wagmi-periphery-package/contracts/coston2/IMintingTagManager";
import { iwNatAbi } from "@flarenetwork/flare-wagmi-periphery-package/contracts/coston2/IWNat";
import { ivpTokenAbi } from "@flarenetwork/flare-wagmi-periphery-package/contracts/coston2/IVPToken";
import { fassetsErrorsAbi } from "./errors.js";

// ABIs are identical across Flare networks, so the Coston2 artifacts are used everywhere.
export { iFlareContractRegistryAbi } from "@flarenetwork/flare-wagmi-periphery-package/contracts/coston2/IFlareContractRegistry";
export { iAssetManagerControllerAbi } from "@flarenetwork/flare-wagmi-periphery-package/contracts/coston2/IAssetManagerController";
export { iAgentOwnerRegistryAbi } from "@flarenetwork/flare-wagmi-periphery-package/contracts/coston2/IAgentOwnerRegistry";
export { ifAssetAbi as iFAssetAbi } from "@flarenetwork/flare-wagmi-periphery-package/contracts/coston2/IFAsset";
export { iFdcHubAbi } from "@flarenetwork/flare-wagmi-periphery-package/contracts/coston2/IFdcHub";
export { iFdcRequestFeeConfigurationsAbi } from "@flarenetwork/flare-wagmi-periphery-package/contracts/coston2/IFdcRequestFeeConfigurations";
export { iFdcVerificationAbi } from "@flarenetwork/flare-wagmi-periphery-package/contracts/coston2/IFdcVerification";
export { iRelayAbi } from "@flarenetwork/flare-wagmi-periphery-package/contracts/coston2/IRelay";
export { ftsoV2InterfaceAbi } from "@flarenetwork/flare-wagmi-periphery-package/contracts/coston2/FtsoV2Interface";
export { iFastUpdatesConfigurationAbi } from "@flarenetwork/flare-wagmi-periphery-package/contracts/coston2/IFastUpdatesConfiguration";
export { iFastUpdateIncentiveManagerAbi } from "@flarenetwork/flare-wagmi-periphery-package/contracts/coston2/IFastUpdateIncentiveManager";
export { iFastUpdaterAbi } from "@flarenetwork/flare-wagmi-periphery-package/contracts/coston2/IFastUpdater";
export { iMasterAccountControllerAbi } from "@flarenetwork/flare-wagmi-periphery-package/contracts/coston2/IMasterAccountController";
export { iPersonalAccountAbi } from "@flarenetwork/flare-wagmi-periphery-package/contracts/coston2/IPersonalAccount";
export { iMemoInstructionsFacetAbi } from "@flarenetwork/flare-wagmi-periphery-package/contracts/coston2/IMemoInstructionsFacet";
export { iFlareSystemsManagerAbi } from "@flarenetwork/flare-wagmi-periphery-package/contracts/coston2/IFlareSystemsManager";
export { iFlareTeeManagerAbi } from "@flarenetwork/flare-wagmi-periphery-package/contracts/coston2/IFlareTeeManager";
export { iRewardManagerAbi } from "@flarenetwork/flare-wagmi-periphery-package/contracts/coston2/IRewardManager";
export { ipChainStakeMirrorAbi as iPChainStakeMirrorAbi } from "@flarenetwork/flare-wagmi-periphery-package/contracts/coston2/IPChainStakeMirror";
export { iwNatDelegationFeeAbi as iWNatDelegationFeeAbi } from "@flarenetwork/flare-wagmi-periphery-package/contracts/coston2/IWNatDelegationFee";
export { iVoterRegistryAbi } from "@flarenetwork/flare-wagmi-periphery-package/contracts/coston2/IVoterRegistry";
export { iEntityManagerAbi } from "@flarenetwork/flare-wagmi-periphery-package/contracts/coston2/IEntityManager";
export { randomNumberV2InterfaceAbi } from "@flarenetwork/flare-wagmi-periphery-package/contracts/coston2/RandomNumberV2Interface";

// The periphery ABIs carry no custom errors; append them so viem can decode revert reasons.
export const iAssetManagerAbi = [...assetManagerAbi, ...fassetsErrorsAbi] as const;
export const iMintingTagManagerAbi = [...mintingTagManagerAbi, ...fassetsErrorsAbi] as const;

// IWNat only declares deposit/withdraw; the ERC-20 and delegation functions live on IVPToken.
export const wNatAbi = [...iwNatAbi, ...ivpTokenAbi] as const;
