// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Script} from "forge-std/Script.sol";
import {console2} from "forge-std/console2.sol";
import {KRWMock} from "../src/KRWMock.sol";
import {KYCRegistry} from "../src/KYCRegistry.sol";
import {MerchantRegistry} from "../src/MerchantRegistry.sol";
import {LocalCurrencyToken} from "../src/LocalCurrencyToken.sol";
import {SubsidyTreasury} from "../src/SubsidyTreasury.sol";
import {ChakExchange} from "../src/ChakExchange.sol";
import {IKYCRegistry, IMerchantRegistry, ILCT} from "../src/interfaces/IRegistries.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";

/// @notice Deployment order: KRWMock → KYCRegistry → MerchantRegistry → LocalCurrencyToken
///                           → SubsidyTreasury → ChakExchange → cross-reference wiring
///
/// In the PoC one deployer EOA plays both the municipality (issuance, custody) and
/// KOMSCO (delegated operation).
contract Deploy is Script {
    function run() external {
        uint256 deployerPk = vm.envUint("DEPLOYER_PK");
        address operator = vm.envAddress("OPERATOR_ADDR");
        address relayerA = vm.envAddress("RELAYER_A_ADDR");
        address relayerB = vm.envAddress("RELAYER_B_ADDR");
        address privacyPool = vm.envAddress("PRIVACY_POOL_ADDR");
        address privacyRelayer = vm.addr(vm.envUint("PB_RELAYER_PK"));
        address auditor = vm.envAddress("AUDITOR_ADDR");
        uint16 discountBps = uint16(vm.envUint("DISCOUNT_RATE_BPS"));

        address admin = vm.addr(deployerPk);

        vm.startBroadcast(deployerPk);

        KRWMock krw = new KRWMock(admin, operator);
        KYCRegistry kyc = new KYCRegistry(admin, operator);
        MerchantRegistry merchants = new MerchantRegistry(admin, operator);
        LocalCurrencyToken lct =
            new LocalCurrencyToken(admin, operator, IKYCRegistry(address(kyc)), IMerchantRegistry(address(merchants)));
        SubsidyTreasury treasury = new SubsidyTreasury(admin, operator, IERC20(address(krw)));
        ChakExchange exchange = new ChakExchange(
            admin,
            operator,
            IERC20(address(krw)),
            ILCT(address(lct)),
            treasury,
            IKYCRegistry(address(kyc)),
            IMerchantRegistry(address(merchants)),
            discountBps
        );

        // Wiring
        lct.setExchange(address(exchange)); // also grants EXCHANGE_ROLE
        lct.setPrivacyPool(privacyPool);
        lct.setPrivacyRelayer(privacyRelayer);
        lct.setAuditor(auditor);
        treasury.setExchange(address(exchange));
        krw.setCollateralPolicy(address(exchange), address(treasury));
        exchange.grantRole(exchange.RELAYER_ROLE(), relayerA);
        exchange.grantRole(exchange.RELAYER_ROLE(), relayerB);

        vm.stopBroadcast();

        console2.log("");
        console2.log("=== deployed (chainId %s) ===", block.chainid);
        console2.log("ADDR_KRW=%s", address(krw));
        console2.log("ADDR_KYC=%s", address(kyc));
        console2.log("ADDR_MERCHANT=%s", address(merchants));
        console2.log("ADDR_LCT=%s", address(lct));
        console2.log("ADDR_SUBSIDY=%s", address(treasury));
        console2.log("ADDR_EXCHANGE=%s", address(exchange));
        console2.log("");
        console2.log("collateral=%s issued=%s", exchange.collateral(), exchange.issued());
    }
}
