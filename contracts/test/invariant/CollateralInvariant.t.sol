// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {console2} from "forge-std/console2.sol";
import {BaseTest} from "../Base.t.sol";
import {Handler} from "./Handler.sol";

/// @title Collateral invariant tests
/// @notice I1 (collateral == issued supply) is the on-chain evidence for the
///         "reconciliation work disappears" hypothesis. Today the KOMSCO ledger and two
///         bank accounts must be reconciled; here the equality always holds and no state
///         that could diverge exists at all.
contract CollateralInvariantTest is BaseTest {
    Handler internal handler;

    function setUp() public override {
        super.setUp();

        handler = new Handler(
            krw,
            lct,
            exchange,
            treasury,
            relayer,
            pool,
            [uPersonal, u2Personal],
            [uGov, u2Gov],
            [mGov, m2Gov],
            [mPersonal, makeAddr("merchant2.personal")]
        );

        targetContract(address(handler));
    }

    /// I1 — collateral == issued supply. All four entry points move both sides equally.
    function invariant_I1_collateralEqualsSupply() public view {
        assertEq(krw.balanceOf(address(exchange)), lct.totalSupply(), "I1 violated: collateral != totalSupply");
    }

    /// I2 — LCT cannot exist in a personal wallet; the hook guarantees this structurally.
    function invariant_I2_noLctInPersonalWallets() public view {
        address[4] memory pw = handler.personalWallets();
        for (uint256 i = 0; i < pw.length; i++) {
            assertEq(lct.balanceOf(pw[i]), 0, "I2 violated: LCT in personal wallet");
        }
    }

    /// I4 — cumulative subsidy pulled exactly matches the discount share of charges.
    function invariant_I4_subsidyMatchesDiscountShare() public view {
        assertEq(10_000_000 - treasury.available(), handler.ghostSubsidyPulled(), "I4 violated: subsidy drain mismatch");
    }

    /// Collateral can never fall below supply (no insolvency). A subset of I1, but it
    /// diagnoses failures more clearly.
    function invariant_collateralNeverUndercollateralized() public view {
        assertGe(krw.balanceOf(address(exchange)), lct.totalSupply(), "undercollateralized");
    }

    /// @dev Coverage report (see it with -vv). Asserting here would be self-fulfilling:
    ///      on failure Foundry shrinks the sequence, which lowers the success counts and
    ///      fails again. test_allPathsExecute_withInvariantHeldThroughout below guards
    ///      against a vacuous pass, deterministically.
    function afterInvariant() public view {
        console2.log("charge       ", handler.okCharge());
        console2.log("payment      ", handler.okPayment());
        console2.log("shield       ", handler.okShield());
        console2.log("unshield     ", handler.okUnshield());
        console2.log("redeem       ", handler.okRedeem());
        console2.log("cancelBefore ", handler.okCancelBefore());
        console2.log("cancelAfter  ", handler.okCancelAfter());
        console2.log("withdraw     ", handler.okWithdraw());
    }

    /// @notice Walks all 8 paths deterministically, checking I1 at every step. The
    ///         companion test that keeps the invariant campaign from passing vacuously.
    function test_allPathsExecute_withInvariantHeldThroughout() public {
        // 1. charge
        handler.charge(0, 100_000);
        assertGt(handler.okCharge(), 0, "charge path");
        assertCollateralInvariant();

        // 2. shield (user → pool)
        handler.shield(0, 40_000);
        assertGt(handler.okShield(), 0, "shield path");
        assertCollateralInvariant();

        // 3. payment (simulated as a plain transfer)
        handler.payment(0, 0, 30_000);
        assertGt(handler.okPayment(), 0, "payment path");
        assertCollateralInvariant();

        // 4. unshield (pool → merchant)
        handler.unshield(0, 10_000);
        assertGt(handler.okUnshield(), 0, "unshield path");
        assertCollateralInvariant();

        // 5. cancel — before redeem (S2)
        handler.cancelBefore(0, 0, 5_000);
        assertGt(handler.okCancelBefore(), 0, "cancelBefore path");
        assertCollateralInvariant();

        // 6. redeem
        handler.redeem(0, 20_000);
        assertGt(handler.okRedeem(), 0, "redeem path");
        assertCollateralInvariant();

        // 7. cancel — after redeem (S3)
        handler.cancelAfter(0, 0, 10_000);
        assertGt(handler.okCancelAfter(), 0, "cancelAfter path");
        assertCollateralInvariant();

        // 8. withdraw
        handler.withdraw(0, 5_000);
        assertGt(handler.okWithdraw(), 0, "withdraw path");
        assertCollateralInvariant();

        // final check of I2 / I4 as well
        address[4] memory pw = handler.personalWallets();
        for (uint256 i = 0; i < pw.length; i++) {
            assertEq(lct.balanceOf(pw[i]), 0, "I2");
        }
        assertEq(10_000_000 - treasury.available(), handler.ghostSubsidyPulled(), "I4");
    }
}
