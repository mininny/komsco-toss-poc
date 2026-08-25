// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {BaseTest} from "../Base.t.sol";
import {LocalCurrencyToken} from "../../src/LocalCurrencyToken.sol";
import {ChakExchange} from "../../src/ChakExchange.sol";
import {MerchantRegistry} from "../../src/MerchantRegistry.sol";

/// @dev Stands in for a DEX or any other arbitrary contract.
contract FakeDex {
    function noop() external pure returns (bool) {
        return true;
    }
}

/// @title Access-control negative tests — proves each spec §5.1 violation scenario is blocked
/// @notice The operator console's "policy block demo" screen maps 1:1 onto these tests.
contract TransferHookTest is BaseTest {
    FakeDex internal dex;

    function setUp() public override {
        super.setUp();
        dex = new FakeDex();
        doCharge(uPersonal, uGov, 100_000, "seed");
    }

    // 1. Identity requirement broken — transfer to an address that never passed KYC
    function test_block_transferToNonKycAddress() public {
        vm.prank(uGov);
        vm.expectRevert(abi.encodeWithSelector(LocalCurrencyToken.TransferNotAllowed.selector, outsider));
        lct.transfer(outsider, 1_000);
    }

    // 1b. KYC lapses automatically at expiry
    function test_block_afterKycExpiry() public {
        vm.warp(block.timestamp + ONE_YEAR + 1);
        vm.prank(uGov);
        vm.expectRevert(abi.encodeWithSelector(LocalCurrencyToken.TransferNotAllowed.selector, uGov));
        lct.transfer(mGov, 1_000);
    }

    // 2. Region/business restriction broken — a suspended merchant tries to receive
    function test_block_transferToSuspendedMerchant() public {
        vm.prank(operator);
        merchantRegistry.setStatus(mGov, MerchantRegistry.Status.Suspended);

        vm.prank(uGov);
        vm.expectRevert(abi.encodeWithSelector(LocalCurrencyToken.TransferNotAllowed.selector, mGov));
        lct.transfer(mGov, 1_000);
    }

    function test_block_transferToUnregisteredMerchant() public {
        address neverRegistered = makeAddr("neverRegistered");
        vm.prank(uGov);
        vm.expectRevert(abi.encodeWithSelector(LocalCurrencyToken.TransferNotAllowed.selector, neverRegistered));
        lct.transfer(neverRegistered, 1_000);
    }

    // 3. Secondary market / speculation — transfer to a DEX or other arbitrary contract
    function test_block_transferToArbitraryContract() public {
        vm.prank(uGov);
        vm.expectRevert(abi.encodeWithSelector(LocalCurrencyToken.TransferNotAllowed.selector, address(dex)));
        lct.transfer(address(dex), 1_000);
    }

    // 3b. the approve + transferFrom path is blocked the same way
    function test_block_transferFromToArbitraryContract() public {
        vm.prank(uGov);
        lct.approve(address(this), 1_000);

        vm.expectRevert(abi.encodeWithSelector(LocalCurrencyToken.TransferNotAllowed.selector, address(dex)));
        lct.transferFrom(uGov, address(dex), 1_000);
    }

    // 4. Illicit cash-out market — redeem is the only cash-out, and merchants only
    function test_block_cashOutPathIsRedeemOnly() public {
        // user tries to redeem directly
        vm.prank(relayer);
        vm.expectRevert(abi.encodeWithSelector(ChakExchange.NotActiveMerchant.selector, uGov));
        exchange.redeem(uGov, 100_000, ref("kkang"));

        // sending LCT straight to the vault yields no mKRW — without an exchange call it does nothing
        uint256 before = krw.balanceOf(uGov);
        vm.prank(uGov);
        lct.transfer(address(exchange), 1_000);
        assertEq(krw.balanceOf(uGov), before, "no stablecoin obtained by naked transfer");
    }

    // 5. Backend bypass — policy still blocks a user-submitted on-chain transaction
    //    (sequencer-level blocking is verified separately in script/VerifyPolicy.s.sol)
    function test_block_directOnchainSubmissionStillPolicyGated() public {
        vm.prank(uGov);
        vm.expectRevert(abi.encodeWithSelector(LocalCurrencyToken.TransferNotAllowed.selector, fakeDex));
        lct.transfer(fakeDex, 1_000);
    }

    // 6. Escape into the pool — hiding in the pool is no way out of the policy
    function test_block_unshieldToNonAllowedAddress() public {
        // shield: user → pool (allowed)
        vm.prank(uGov);
        lct.transfer(pool, 50_000);
        assertEq(lct.balanceOf(pool), 50_000, "shield allowed");

        // unshield: pool → unregistered address (blocked)
        vm.prank(pool);
        vm.expectRevert(abi.encodeWithSelector(LocalCurrencyToken.TransferNotAllowed.selector, outsider));
        lct.transfer(outsider, 1_000);

        // unshield: pool → active merchant (allowed)
        vm.prank(pool);
        lct.transfer(mGov, 1_000);
        assertEq(lct.balanceOf(mGov), 1_000, "unshield to merchant allowed");
    }

    // 7. Theft or loss — freeze immediately blocks payment, pool withdrawal and redeem
    function test_block_frozenAccountAllPaths() public {
        vm.prank(uGov);
        lct.transfer(pool, 50_000);

        vm.prank(operator);
        lct.freeze(uGov);

        // payment (direct transfer)
        vm.prank(uGov);
        vm.expectRevert(abi.encodeWithSelector(LocalCurrencyToken.AccountFrozen.selector, uGov));
        lct.transfer(mGov, 1_000);

        // receiving a pool withdrawal
        vm.prank(pool);
        vm.expectRevert(abi.encodeWithSelector(LocalCurrencyToken.AccountFrozen.selector, uGov));
        lct.transfer(uGov, 1_000);

        // charge (receiving a mint)
        vm.prank(relayer);
        vm.expectRevert(abi.encodeWithSelector(LocalCurrencyToken.AccountFrozen.selector, uGov));
        exchange.charge(uPersonal, uGov, 10_000, ref("frozen-charge"));
    }

    function test_block_frozenMerchantCannotRedeem() public {
        vm.prank(uGov);
        lct.transfer(mGov, 30_000);

        vm.prank(operator);
        lct.freeze(mGov);

        vm.prank(relayer);
        vm.expectRevert(abi.encodeWithSelector(LocalCurrencyToken.AccountFrozen.selector, mGov));
        exchange.redeem(mGov, 30_000, ref("frozen-redeem"));
    }

    // 8. I2 — LCT cannot move to a personal wallet; personal wallets hold stablecoin only
    function test_block_lctToPersonalWallet() public {
        vm.prank(uGov);
        vm.expectRevert(abi.encodeWithSelector(LocalCurrencyToken.TransferNotAllowed.selector, uPersonal));
        lct.transfer(uPersonal, 1_000);

        vm.prank(uGov);
        vm.expectRevert(abi.encodeWithSelector(LocalCurrencyToken.TransferNotAllowed.selector, mPersonal));
        lct.transfer(mPersonal, 1_000);
    }

    // ---- paths that must stay allowed (guards against false positives) ----

    function test_allow_userToActiveMerchant() public {
        vm.prank(uGov);
        lct.transfer(mGov, 30_000);
        assertEq(lct.balanceOf(mGov), 30_000);
    }

    function test_allow_relayerMediatedPrivacyIngress() public {
        vm.prank(uGov);
        lct.approve(privacyRelayer, 30_000);

        vm.prank(privacyRelayer);
        lct.transferFrom(uGov, privacyRelayer, 30_000);
        vm.prank(privacyRelayer);
        lct.transfer(pool, 30_000);

        assertEq(lct.balanceOf(pool), 30_000);
    }

    function test_allow_pauseHaltsEverythingAndUnpauseRestores() public {
        vm.prank(operator);
        lct.pause(true);

        vm.prank(uGov);
        vm.expectRevert(LocalCurrencyToken.TokenPaused.selector);
        lct.transfer(mGov, 1_000);

        vm.prank(operator);
        lct.pause(false);

        vm.prank(uGov);
        lct.transfer(mGov, 1_000);
        assertEq(lct.balanceOf(mGov), 1_000);
    }

    // ---- forced recovery (fraud response) ----

    /// @notice The freeze-then-recover order forces a hook bypass, but the destination
    ///         is still a policy-allowed address.
    function test_forceTransfer_bypassesHookOnFrozenAccount() public {
        vm.startPrank(operator);
        lct.freeze(uGov);
        lct.forceTransfer(uGov, mGov, 100_000, "fraud recovery");
        vm.stopPrank();

        assertEq(lct.balanceOf(uGov), 0);
        assertEq(lct.balanceOf(mGov), 100_000, "recovered to active merchant wallet");
    }

    function test_forceTransfer_rejectsPersonalOrUnregisteredDestination() public {
        vm.startPrank(operator);
        lct.freeze(uGov);
        vm.expectRevert(abi.encodeWithSelector(LocalCurrencyToken.InvalidRecoveryDestination.selector, outsider));
        lct.forceTransfer(uGov, outsider, 1_000, "must not break I2");
        vm.stopPrank();
    }

    function test_forceTransfer_onlyOperator() public {
        vm.prank(relayer);
        vm.expectRevert();
        lct.forceTransfer(uGov, outsider, 1_000, "nope");
    }

    /// @notice The bypass flag must be cleared after the call (no flag leakage).
    function test_forceTransfer_doesNotLeakBypassFlag() public {
        vm.startPrank(operator);
        lct.freeze(uGov);
        lct.forceTransfer(uGov, mGov, 1_000, "recovery");
        lct.unfreeze(uGov);
        vm.stopPrank();

        // ordinary transfers are policy-gated again afterwards
        vm.prank(uGov);
        vm.expectRevert(abi.encodeWithSelector(LocalCurrencyToken.TransferNotAllowed.selector, outsider));
        lct.transfer(outsider, 1_000);
    }

    function test_auditReadMustBeSubmittedByConfiguredAuditor() public {
        vm.prank(outsider);
        vm.expectRevert(abi.encodeWithSelector(LocalCurrencyToken.NotConfiguredAuditor.selector, outsider));
        lct.logAuditRead(uGov, 1, 2, keccak256("result"));

        vm.prank(auditor);
        lct.logAuditRead(uGov, 1, 2, keccak256("result"));
    }

    // ---- canTransfer preflight must agree with actual execution ----

    function test_canTransfer_matchesActualBehavior() public {
        assertTrue(lct.canTransfer(uGov, mGov), "user->merchant ok");
        assertFalse(lct.canTransfer(uGov, outsider), "user->outsider blocked");
        assertFalse(lct.canTransfer(uGov, uPersonal), "user->personal blocked");
        assertTrue(lct.canTransfer(pool, mGov), "pool->merchant ok");
        assertTrue(lct.canTransfer(address(0), uGov), "mint to user ok");
        assertTrue(lct.canTransfer(mGov, address(0)), "burn from merchant ok");

        vm.prank(operator);
        lct.freeze(uGov);
        assertFalse(lct.canTransfer(uGov, mGov), "frozen blocked");
    }
}
