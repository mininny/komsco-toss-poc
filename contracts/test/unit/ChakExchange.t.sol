// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {BaseTest} from "../Base.t.sol";
import {ChakExchange} from "../../src/ChakExchange.sol";
import {KRWMock} from "../../src/KRWMock.sol";
import {SubsidyTreasury} from "../../src/SubsidyTreasury.sol";
import {LocalCurrencyToken} from "../../src/LocalCurrencyToken.sol";
import {MerchantRegistry} from "../../src/MerchantRegistry.sol";
import {IAccessControl} from "@openzeppelin/contracts/access/IAccessControl.sol";

contract ChakExchangeTest is BaseTest {
    function test_directMkrwDonationCannotBreakCollateralInvariant() public {
        vm.prank(uPersonal);
        vm.expectRevert(abi.encodeWithSelector(KRWMock.UnauthorizedCollateralDeposit.selector, uPersonal));
        krw.transfer(address(exchange), 1);

        assertEq(krw.balanceOf(address(exchange)), lct.totalSupply());
    }

    // ================= charge =================

    function test_charge_splits90_10() public {
        doCharge(uPersonal, uGov, 100_000, "c1");

        assertEq(krw.balanceOf(uPersonal), 1_000_000 - 90_000, "payer -90,000");
        assertEq(treasury.available(), 10_000_000 - 10_000, "subsidy -10,000");
        assertEq(krw.balanceOf(address(exchange)), 100_000, "vault +100,000");
        assertEq(lct.balanceOf(uGov), 100_000, "user gov +100,000 LCT");
        assertCollateralInvariant();
    }

    /// @notice Subsidy rounds down and the payer absorbs the remainder, so the parts sum
    ///         to exactly gross.
    function test_charge_roundingLeavesNoLeak() public {
        doCharge(uPersonal, uGov, 10_005, "c-round");

        // subsidy = floor(10005 * 1000 / 10000) = 1000, payer = 9005
        assertEq(treasury.available(), 10_000_000 - 1_000);
        assertEq(krw.balanceOf(uPersonal), 1_000_000 - 9_005);
        assertEq(lct.totalSupply(), 10_005);
        assertCollateralInvariant();
    }

    function testFuzz_charge_noLeak(uint256 gross) public {
        gross = bound(gross, 1, 500_000);
        doCharge(uPersonal, uGov, gross, "c-fuzz");
        assertCollateralInvariant();
        assertEq(lct.totalSupply(), gross);
    }

    function test_charge_previewMatchesExecution() public {
        (uint256 payerAmt, uint256 subAmt) = exchange.previewCharge(77_777);
        uint256 payerBefore = krw.balanceOf(uPersonal);
        uint256 budgetBefore = treasury.available();

        doCharge(uPersonal, uGov, 77_777, "c-preview");

        assertEq(payerBefore - krw.balanceOf(uPersonal), payerAmt);
        assertEq(budgetBefore - treasury.available(), subAmt);
    }

    function test_charge_revertsWhenSubsidyExhausted() public {
        // a 10,000,000 budget at 10% covers gross up to 100,000,000; beyond that it fails
        vm.prank(operator);
        krw.mint(uPersonal, 200_000_000);

        vm.prank(relayer);
        vm.expectRevert(abi.encodeWithSelector(SubsidyTreasury.InsufficientBudget.selector, 10_000_100, 10_000_000));
        exchange.charge(uPersonal, uGov, 100_001_000, ref("c-over"));
    }

    function test_charge_revertsForUnlinkedPayer() public {
        vm.prank(relayer);
        vm.expectRevert(abi.encodeWithSelector(ChakExchange.PayerNotLinked.selector, uGov, u2Personal));
        exchange.charge(u2Personal, uGov, 10_000, ref("c-wrongpayer"));
    }

    function test_charge_revertsForNonKycRecipient() public {
        vm.prank(operator);
        kycRegistry.revoke(uGov);

        vm.prank(relayer);
        vm.expectRevert(abi.encodeWithSelector(ChakExchange.NotKYCValid.selector, uGov));
        exchange.charge(uPersonal, uGov, 10_000, ref("c-nokyc"));
    }

    function test_charge_revertsOnZeroAmount() public {
        vm.prank(relayer);
        vm.expectRevert(ChakExchange.ZeroAmount.selector);
        exchange.charge(uPersonal, uGov, 0, ref("c-zero"));
    }

    function test_charge_revertsForNonRelayer() public {
        vm.prank(outsider);
        vm.expectRevert();
        exchange.charge(uPersonal, uGov, 10_000, ref("c-notrelayer"));
    }

    function test_refIsIdempotentAcrossEntryPoints() public {
        doCharge(uPersonal, uGov, 10_000, "shared-ref");

        vm.prank(relayer);
        vm.expectRevert(abi.encodeWithSelector(ChakExchange.RefAlreadyUsed.selector, ref("shared-ref")));
        exchange.redeem(mGov, 1, ref("shared-ref"));
    }

    // ================= redeem =================

    function test_redeem_burnsAndPays() public {
        doCharge(uPersonal, uGov, 100_000, "c1");
        doPayment(uGov, mGov, 30_000);

        doRedeem(mGov, 30_000, "r1");

        assertEq(lct.balanceOf(mGov), 0, "LCT burned");
        assertEq(krw.balanceOf(mGov), 30_000, "mKRW paid");
        assertEq(lct.totalSupply(), 70_000);
        assertCollateralInvariant();
    }

    function test_redeem_revertsForInactiveMerchant() public {
        doCharge(uPersonal, uGov, 100_000, "c1");
        doPayment(uGov, mGov, 30_000);

        vm.prank(operator);
        merchantRegistry.setStatus(mGov, MerchantRegistry.Status.Suspended);

        vm.prank(relayer);
        vm.expectRevert(abi.encodeWithSelector(ChakExchange.NotActiveMerchant.selector, mGov));
        exchange.redeem(mGov, 30_000, ref("r-suspended"));
    }

    /// @notice Blocks illicit cash-out: redeem is the only token-to-cash path, and it is
    ///         merchants only.
    function test_redeem_userCannotCashOut() public {
        doCharge(uPersonal, uGov, 100_000, "c1");

        vm.prank(relayer);
        vm.expectRevert(abi.encodeWithSelector(ChakExchange.NotActiveMerchant.selector, uGov));
        exchange.redeem(uGov, 100_000, ref("r-user"));
    }

    // ================= cancel — before redeem (S2) =================

    function test_cancelBeforeRedeem_movesTokenBackNoCash() public {
        doCharge(uPersonal, uGov, 100_000, "c1");
        doPayment(uGov, mGov, 30_000);

        uint256 supplyBefore = lct.totalSupply();
        uint256 vaultBefore = krw.balanceOf(address(exchange));

        vm.prank(relayer);
        exchange.cancelBeforeRedeem(uGov, mGov, 30_000, ref("x1"));

        assertEq(lct.balanceOf(uGov), 100_000, "user restored");
        assertEq(lct.balanceOf(mGov), 0, "merchant reversed");
        assertEq(lct.totalSupply(), supplyBefore, "totalSupply unchanged");
        assertEq(krw.balanceOf(address(exchange)), vaultBefore, "no real funds moved");
        assertCollateralInvariant();
    }

    function test_cancelBeforeRedeem_revertsWhenMerchantLacksLct() public {
        doCharge(uPersonal, uGov, 100_000, "c1");
        doPayment(uGov, mGov, 30_000);

        vm.prank(relayer);
        vm.expectRevert(); // ERC20InsufficientBalance
        exchange.cancelBeforeRedeem(uGov, mGov, 50_000, ref("x-over"));
    }

    function test_cancelBeforeRedeem_isIdempotentOnChain() public {
        doCharge(uPersonal, uGov, 100_000, "c1");
        doPayment(uGov, mGov, 30_000);

        vm.prank(relayer);
        exchange.cancelBeforeRedeem(uGov, mGov, 30_000, ref("x1"));

        vm.prank(relayer);
        vm.expectRevert(abi.encodeWithSelector(ChakExchange.RefAlreadyUsed.selector, ref("x1")));
        exchange.cancelBeforeRedeem(uGov, mGov, 30_000, ref("x1"));
    }

    // ================= cancel — after redeem (S3) =================

    function test_cancelAfterRedeem_deductsMerchantStablecoin() public {
        doCharge(uPersonal, uGov, 100_000, "c1");
        doPayment(uGov, mGov, 30_000);
        doRedeem(mGov, 30_000, "r1");

        vm.prank(relayer);
        exchange.cancelAfterRedeem(uGov, mGov, 30_000, ref("x2"));

        assertEq(krw.balanceOf(mGov), 0, "merchant mKRW deducted");
        assertEq(lct.balanceOf(uGov), 100_000, "user LCT reissued");
        assertCollateralInvariant();
    }

    function test_cancelAfterRedeem_revertsOnInsufficientFunds() public {
        doCharge(uPersonal, uGov, 100_000, "c1");
        doPayment(uGov, mGov, 30_000);
        doRedeem(mGov, 30_000, "r1");

        // merchant withdraws to the personal wallet → S4, settlement wallet runs short
        vm.prank(mGov);
        krw.transfer(mPersonal, 30_000);

        vm.prank(relayer);
        vm.expectRevert(abi.encodeWithSelector(ChakExchange.InsufficientMerchantFunds.selector, mGov, 30_000, 0));
        exchange.cancelAfterRedeem(uGov, mGov, 30_000, ref("x3"));
    }

    /// @notice A cancel after withdrawal must fail — no auto-netting, no operator cover.
    function test_cancelAfterRedeem_noOperatorSubsidyOnShortfall() public {
        doCharge(uPersonal, uGov, 100_000, "c1");
        doPayment(uGov, mGov, 30_000);
        doRedeem(mGov, 30_000, "r1");
        vm.prank(mGov);
        krw.transfer(mPersonal, 20_000); // leaves 10,000

        vm.prank(relayer);
        vm.expectRevert(abi.encodeWithSelector(ChakExchange.InsufficientMerchantFunds.selector, mGov, 30_000, 10_000));
        exchange.cancelAfterRedeem(uGov, mGov, 30_000, ref("x4"));

        // no partial cover either — state unchanged
        assertEq(krw.balanceOf(mGov), 10_000);
        assertEq(lct.balanceOf(uGov), 70_000);
    }

    // ================= full flow =================

    function test_fullFlow_chargePaymentRedeemWithdraw() public {
        doCharge(uPersonal, uGov, 100_000, "c1");
        assertCollateralInvariant();

        doPayment(uGov, mGov, 30_000);
        assertCollateralInvariant();

        doRedeem(mGov, 30_000, "r1");
        assertCollateralInvariant();

        // withdraw: settlement wallet → personal wallet
        vm.prank(mGov);
        krw.transfer(mPersonal, 30_000);
        assertCollateralInvariant();

        assertEq(krw.balanceOf(mPersonal), 30_000);
        assertEq(lct.balanceOf(uGov), 70_000);
        assertEq(lct.totalSupply(), 70_000);
        assertEq(krw.balanceOf(address(exchange)), 70_000);
    }

    function test_setDiscountRate() public {
        vm.prank(operator);
        exchange.setDiscountRate(1500);
        (uint256 payerAmt, uint256 subAmt) = exchange.previewCharge(100_000);
        assertEq(payerAmt, 85_000);
        assertEq(subAmt, 15_000);
    }

    function test_setDiscountRate_rejectsFullDiscount() public {
        vm.prank(operator);
        vm.expectRevert(abi.encodeWithSelector(ChakExchange.InvalidDiscountRate.selector, 10_000));
        exchange.setDiscountRate(10_000);
    }
}
