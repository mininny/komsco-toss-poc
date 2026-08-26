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
import {IERC20Permit} from "@openzeppelin/contracts/token/ERC20/extensions/IERC20Permit.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";

/// @notice Demo seeding — 5 rotating users + 4 merchants (spec §2.5, D11)
///
/// Key point: user and merchant wallets are not on the sequencer allowlist, so they
///            cannot submit approve transactions themselves. Every approval goes through
///            an EIP-2612 permit, signed by the wallet key and submitted by a relayer.
///            (spec D1/D2)
contract Seed is Script {
    bytes32 internal constant PERMIT_TYPEHASH =
        keccak256("Permit(address owner,address spender,uint256 value,uint256 nonce,uint256 deadline)");

    KRWMock krw;
    KYCRegistry kyc;
    MerchantRegistry merchants;
    LocalCurrencyToken lct;
    SubsidyTreasury treasury;
    ChakExchange exchange;

    string mnemonic;
    uint256 operatorPk;
    uint256 relayerPk;
    address privacySpender;
    uint256 deadline;

    uint32 userBase;
    uint32 merchBase;
    uint256 nUsers;
    uint256 nMerchants;

    function run() external {
        _load();
        _registerAndFund();
        _grantPermits();
        _report();
    }

    function _load() internal {
        krw = KRWMock(vm.envAddress("ADDR_KRW"));
        kyc = KYCRegistry(vm.envAddress("ADDR_KYC"));
        merchants = MerchantRegistry(vm.envAddress("ADDR_MERCHANT"));
        lct = LocalCurrencyToken(vm.envAddress("ADDR_LCT"));
        treasury = SubsidyTreasury(vm.envAddress("ADDR_SUBSIDY"));
        exchange = ChakExchange(vm.envAddress("ADDR_EXCHANGE"));

        mnemonic = vm.envString("WALLET_MNEMONIC");
        operatorPk = vm.envUint("OPERATOR_PK");
        relayerPk = vm.envUint("RELAYER_A_PK");
        privacySpender = vm.addr(vm.envUint("PB_RELAYER_PK"));
        deadline = block.timestamp + 365 days;

        userBase = uint32(vm.envUint("WALLET_INDEX_USER_BASE"));
        merchBase = uint32(vm.envUint("WALLET_INDEX_MERCHANT_BASE"));
        nUsers = vm.envUint("DEMO_USER_COUNT");
        nMerchants = vm.envUint("DEMO_MERCHANT_COUNT");
    }

    function _personal(uint256 k) internal view returns (address) {
        return vm.addr(vm.deriveKey(mnemonic, userBase + uint32(2 * k)));
    }

    function _gov(uint256 k) internal view returns (address) {
        return vm.addr(vm.deriveKey(mnemonic, userBase + uint32(2 * k + 1)));
    }

    function _mGov(uint256 j) internal view returns (address) {
        return vm.addr(vm.deriveKey(mnemonic, merchBase + uint32(2 * j + 1)));
    }

    function _mPersonal(uint256 j) internal view returns (address) {
        return vm.addr(vm.deriveKey(mnemonic, merchBase + uint32(2 * j)));
    }

    // ---- 1) registry entries / linkedPayer / on-ramp mock / budget funding ----

    function _registerAndFund() internal {
        uint64 expiry = uint64(block.timestamp + 365 days);
        uint256 initialMkrw = vm.envUint("DEMO_USER_INITIAL_MKRW");
        uint256 budget = vm.envUint("DEMO_SUBSIDY_BUDGET");
        uint16 region = uint16(vm.envUint("DEMO_REGION_CODE"));
        uint16[4] memory bizCodes = [5100, 5200, 7200, 5910]; // grocery, butcher, salon, pharmacy

        vm.startBroadcast(operatorPk);

        for (uint256 k = 0; k < nUsers; k++) {
            address gov = _gov(k);
            if (!kyc.isValid(gov)) kyc.setKYC(gov, expiry);
            if (exchange.linkedPayer(gov) == address(0)) exchange.setLinkedPayer(gov, _personal(k));
            if (krw.balanceOf(_personal(k)) < initialMkrw) {
                krw.mint(_personal(k), initialMkrw - krw.balanceOf(_personal(k)));
            }
        }

        for (uint256 j = 0; j < nMerchants; j++) {
            if (!merchants.isActive(_mGov(j))) merchants.register(_mGov(j), region, bizCodes[j]);
            // The payout wallet redeems now, so it has to clear two gates it did not
            // before: LCT's _checkParty, to receive the LCT unshielded there, and
            // ChakExchange.redeem's isActive. Registration is the single entry that
            // satisfies both — there is no weaker credential that opens redeem, because
            // being allowed to redeem is exactly what marks an address as a merchant.
            if (!merchants.isActive(_mPersonal(j))) {
                merchants.register(_mPersonal(j), region, bizCodes[j]);
            }
        }

        if (treasury.available() < budget) {
            uint256 need = budget - treasury.available();
            krw.mint(vm.addr(operatorPk), need);
            krw.approve(address(treasury), need);
            treasury.fund(need);
        }

        vm.stopBroadcast();
    }

    // ---- 2) four permit approvals — signed by wallet keys, submitted by a relayer ----

    function _grantPermits() internal {
        address exchangeAddr = address(exchange);
        for (uint256 k = 0; k < nUsers; k++) {
            // #1 user personal wallet → Exchange (mKRW, for charge)
            _permit(address(krw), userBase + uint32(2 * k), exchangeAddr);
            // #2 user gov wallet → privacy adapter spender (LCT, for shield/send)
            _permit(address(lct), userBase + uint32(2 * k + 1), privacySpender);
        }
        address relayerAddr = vm.addr(relayerPk);
        for (uint256 j = 0; j < nMerchants; j++) {
            uint32 govIdx = merchBase + uint32(2 * j + 1);
            // #2 merchant settlement wallet → privacy adapter spender (LCT)
            _permit(address(lct), govIdx, privacySpender);
            // #3 merchant settlement wallet → Exchange (mKRW, for cancel after redeem)
            //    The Exchange calls transferFrom internally, so it is the spender.
            _permit(address(krw), govIdx, exchangeAddr);
            // #4 merchant settlement wallet → relayer (mKRW, for withdrawal)
            //    The relayer calls transferFrom directly, so it must be the spender.
            _permit(address(krw), govIdx, relayerAddr);
        }
    }

    function _permit(address token, uint32 index, address spender) internal {
        uint256 pk = vm.deriveKey(mnemonic, index);
        address owner = vm.addr(pk);
        if (IERC20(token).allowance(owner, spender) > 0) return; // idempotent

        (uint8 v, bytes32 r, bytes32 s) = _sign(token, pk, owner, spender);
        vm.broadcast(relayerPk); // the relayer submits (it is on the allowlist)
        IERC20Permit(token).permit(owner, spender, type(uint256).max, deadline, v, r, s);
    }

    function _sign(address token, uint256 pk, address owner, address spender)
        internal
        view
        returns (uint8, bytes32, bytes32)
    {
        bytes32 structHash = keccak256(
            abi.encode(PERMIT_TYPEHASH, owner, spender, type(uint256).max, IERC20Permit(token).nonces(owner), deadline)
        );
        bytes32 digest = keccak256(abi.encodePacked("\x19\x01", IERC20Permit(token).DOMAIN_SEPARATOR(), structHash));
        return vm.sign(pk, digest);
    }

    // ---- 3) report ----

    function _report() internal view {
        console2.log("");
        console2.log("=== seeded ===");
        for (uint256 k = 0; k < nUsers; k++) {
            console2.log("user%s", k + 1);
            console2.log("  personal    %s  mKRW=%s", _personal(k), krw.balanceOf(_personal(k)));
            console2.log("  gov         %s  kyc=%s", _gov(k), kyc.isValid(_gov(k)));
            console2.log(
                "  permits     mKRW->EX=%s  LCT->pool=%s",
                krw.allowance(_personal(k), address(exchange)) > 0,
                lct.allowance(_gov(k), privacySpender) > 0
            );
        }
        for (uint256 j = 0; j < nMerchants; j++) {
            console2.log("merchant%s", j + 1);
            console2.log("  gov         %s  active=%s", _mGov(j), merchants.isActive(_mGov(j)));
            console2.log(
                "  permits     LCT->pool=%s  mKRW->EX=%s",
                lct.allowance(_mGov(j), privacySpender) > 0,
                krw.allowance(_mGov(j), address(exchange)) > 0
            );
        }
        console2.log("");
        console2.log("subsidy budget = %s", treasury.available());
        console2.log("I1 collateral=%s issued=%s", exchange.collateral(), exchange.issued());
    }
}
