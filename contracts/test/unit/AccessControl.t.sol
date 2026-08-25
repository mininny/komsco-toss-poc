// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {BaseTest} from "../Base.t.sol";
import {ChakExchange} from "../../src/ChakExchange.sol";
import {KRWMock} from "../../src/KRWMock.sol";
import {KYCRegistry} from "../../src/KYCRegistry.sol";
import {MerchantRegistry} from "../../src/MerchantRegistry.sol";
import {LocalCurrencyToken} from "../../src/LocalCurrencyToken.sol";
import {SubsidyTreasury} from "../../src/SubsidyTreasury.sol";
import {IKYCRegistry, IMerchantRegistry, ILCT} from "../../src/interfaces/IRegistries.sol";
import {IAccessControl} from "@openzeppelin/contracts/access/IAccessControl.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";

/// @title Permission boundary tests
/// @notice This file guards what must not work, not what must.
///
///         mint/burn, the collateral policy and auditor assignment are surfaces where a
///         single breach makes the whole system meaningless, and they had only happy-path
///         tests — not one asserting rejection. Those rejections are collected here.
contract AccessControlTest is BaseTest {
    /// @dev Role constants are read up front.
    ///
    ///      Calling lct.EXCHANGE_ROLE() inside a vm.expectRevert argument consumes the
    ///      preceding vm.prank, so the call under test comes from the test contract
    ///      itself. It still reverts as unauthorized, but with the wrong address, and
    ///      the expectation fails.
    bytes32 internal exchangeRole;
    bytes32 internal operatorRole;
    bytes32 internal relayerRole;
    bytes32 internal krwOperatorRole;
    bytes32 internal kycOperatorRole;
    bytes32 internal merchantOperatorRole;
    bytes32 internal constant ADMIN_ROLE = bytes32(0);

    function setUp() public override {
        super.setUp();
        exchangeRole = lct.EXCHANGE_ROLE();
        operatorRole = exchange.OPERATOR_ROLE();
        relayerRole = exchange.RELAYER_ROLE();
        krwOperatorRole = krw.OPERATOR_ROLE();
        kycOperatorRole = kycRegistry.OPERATOR_ROLE();
        merchantOperatorRole = merchantRegistry.OPERATOR_ROLE();
    }

    function unauthorized(address caller, bytes32 role) internal pure returns (bytes memory) {
        return abi.encodeWithSelector(IAccessControl.AccessControlUnauthorizedAccount.selector, caller, role);
    }

    // ================= LCT mint / burn =================
    //
    // Only the Exchange may call these. If this opens, uncollateralized local currency
    // can be minted without limit and I1 (collateral == issued supply) loses all meaning.

    function test_mint_rejectsEveryoneButExchange() public {
        address[4] memory callers = [outsider, operator, admin, relayer];
        for (uint256 i = 0; i < callers.length; i++) {
            vm.prank(callers[i]);
            vm.expectRevert(unauthorized(callers[i], exchangeRole));
            lct.mint(uGov, 1_000);
        }
        assertEq(lct.totalSupply(), 0, "no mint slipped through");
    }

    function test_burn_rejectsEveryoneButExchange() public {
        doCharge(uPersonal, uGov, 100_000, "burn-setup");

        address[4] memory callers = [outsider, operator, admin, relayer];
        for (uint256 i = 0; i < callers.length; i++) {
            vm.prank(callers[i]);
            vm.expectRevert(unauthorized(callers[i], exchangeRole));
            lct.burn(uGov, 1_000);
        }
        assertEq(lct.balanceOf(uGov), 100_000, "no burn slipped through");
        assertCollateralInvariant();
    }

    /// @dev Whether replacing the Exchange really revokes the old one's mint rights.
    ///      setExchange was only ever called once during wiring, so this branch had
    ///      never executed.
    function test_setExchange_revokesRoleFromPreviousExchange() public {
        address oldExchange = address(exchange);
        assertTrue(lct.hasRole(lct.EXCHANGE_ROLE(), oldExchange), "old exchange starts with role");

        ChakExchange replacement = new ChakExchange(
            admin,
            operator,
            IERC20(address(krw)),
            ILCT(address(lct)),
            treasury,
            IKYCRegistry(address(kycRegistry)),
            IMerchantRegistry(address(merchantRegistry)),
            DISCOUNT_BPS
        );

        vm.prank(admin);
        lct.setExchange(address(replacement));

        assertFalse(lct.hasRole(lct.EXCHANGE_ROLE(), oldExchange), "old exchange lost role");
        assertTrue(lct.hasRole(lct.EXCHANGE_ROLE(), address(replacement)), "new exchange holds role");

        // confirm the revocation with a real call, not just hasRole
        vm.prank(oldExchange);
        vm.expectRevert(unauthorized(oldExchange, exchangeRole));
        lct.mint(uGov, 1);
    }

    function test_setExchange_rejectsNonAdmin() public {
        vm.prank(operator);
        vm.expectRevert(unauthorized(operator, ADMIN_ROLE));
        lct.setExchange(outsider);
    }

    // ================= wiring setters =================

    function test_setAuditor_rejectsNonAdmin() public {
        vm.prank(outsider);
        vm.expectRevert(unauthorized(outsider, ADMIN_ROLE));
        lct.setAuditor(outsider);
    }

    /// @dev Only the configured auditor may write an audit-read trail; open to anyone it
    ///      is noise, not evidence.
    function test_logAuditRead_rejectsNonAuditor() public {
        vm.prank(outsider);
        vm.expectRevert(abi.encodeWithSelector(LocalCurrencyToken.NotConfiguredAuditor.selector, outsider));
        lct.logAuditRead(uGov, 0, 0, bytes32(0));
    }

    // ================= collateral mock =================

    function test_krwMint_rejectsNonOperator() public {
        vm.prank(outsider);
        vm.expectRevert(unauthorized(outsider, krwOperatorRole));
        krw.mint(outsider, 1_000_000);
    }

    function test_krwBurnFrom_rejectsNonOperator() public {
        vm.prank(outsider);
        vm.expectRevert(unauthorized(outsider, krwOperatorRole));
        krw.burnFrom(uPersonal, 1);
    }

    /// @dev The collateral policy is set once. If it could be re-set, the vault address
    ///      could be swapped out and I1 would lose its basis.
    function test_setCollateralPolicy_isOneShot() public {
        vm.prank(admin);
        vm.expectRevert(KRWMock.CollateralPolicyAlreadySet.selector);
        krw.setCollateralPolicy(outsider, outsider);

        assertEq(krw.collateralVault(), address(exchange), "vault unchanged");
    }

    function test_setCollateralPolicy_rejectsNonAdmin() public {
        KRWMock fresh = new KRWMock(admin, operator);
        vm.prank(operator);
        vm.expectRevert(unauthorized(operator, ADMIN_ROLE));
        fresh.setCollateralPolicy(address(exchange), address(treasury));
    }

    // ================= registries =================

    function test_registries_rejectNonOperator() public {
        vm.prank(outsider);
        vm.expectRevert(unauthorized(outsider, kycOperatorRole));
        kycRegistry.setKYC(outsider, uint64(block.timestamp) + ONE_YEAR);

        vm.prank(outsider);
        vm.expectRevert(unauthorized(outsider, merchantOperatorRole));
        merchantRegistry.register(outsider, REGION, BIZ_GROCERY);
    }

    // ================= Exchange entry points =================

    function test_entryPoints_rejectNonRelayer() public {
        bytes32 role = relayerRole;

        vm.prank(outsider);
        vm.expectRevert(unauthorized(outsider, role));
        exchange.charge(uPersonal, uGov, 1_000, ref("nr1"));

        vm.prank(outsider);
        vm.expectRevert(unauthorized(outsider, role));
        exchange.redeem(mGov, 1_000, ref("nr2"));

        vm.prank(outsider);
        vm.expectRevert(unauthorized(outsider, role));
        exchange.cancelBeforeRedeem(uGov, mGov, 1_000, ref("nr3"));

        vm.prank(outsider);
        vm.expectRevert(unauthorized(outsider, role));
        exchange.cancelAfterRedeem(uGov, mGov, 1_000, ref("nr4"));
    }

    // ================= counterparty checks on cancel paths =================
    //
    // Both cancel paths validated only user and used merchant as the funding source as
    // given. Whoever held the relayer key could name any policy-allowed address and move
    // its balance.

    function test_cancelBeforeRedeem_rejectsUnregisteredMerchant() public {
        doCharge(uPersonal, uGov, 100_000, "cb-setup");
        doPayment(uGov, mGov, 30_000);

        vm.prank(relayer);
        vm.expectRevert(abi.encodeWithSelector(ChakExchange.NotActiveMerchant.selector, outsider));
        exchange.cancelBeforeRedeem(uGov, outsider, 1_000, ref("cb-outsider"));
    }

    /// @dev The most concrete damage case. The privacy pool passes the transfer hook, so
    ///      without the check its entire deposited LCT could be moved to one user.
    function test_cancelBeforeRedeem_cannotDrainThePrivacyPool() public {
        doCharge(uPersonal, uGov, 100_000, "pool-setup");

        // simulate a shielded deposit — the user moves LCT into the pool
        vm.prank(uGov);
        lct.transfer(pool, 100_000);
        assertEq(lct.balanceOf(pool), 100_000, "pool funded");

        vm.prank(relayer);
        vm.expectRevert(abi.encodeWithSelector(ChakExchange.NotActiveMerchant.selector, pool));
        exchange.cancelBeforeRedeem(u2Gov, pool, 100_000, ref("pool-drain"));

        assertEq(lct.balanceOf(pool), 100_000, "pool intact");
        assertEq(lct.balanceOf(u2Gov), 0, "attacker gained nothing");
        assertCollateralInvariant();
    }

    function test_cancelAfterRedeem_rejectsUnregisteredMerchant() public {
        // an arbitrary address with mKRW and an approval still cannot be pulled from
        vm.prank(operator);
        krw.mint(outsider, 100_000);
        vm.prank(outsider);
        krw.approve(address(exchange), type(uint256).max);

        vm.prank(relayer);
        vm.expectRevert(abi.encodeWithSelector(ChakExchange.NotActiveMerchant.selector, outsider));
        exchange.cancelAfterRedeem(uGov, outsider, 1_000, ref("ca-outsider"));

        assertEq(krw.balanceOf(outsider), 100_000, "third-party funds untouched");
    }

    /// @dev The check must not disturb the normal path — the goal is blocking abuse, not
    ///      blocking cancellation.
    function test_cancelPaths_stillWorkForRegisteredMerchants() public {
        doCharge(uPersonal, uGov, 100_000, "ok-setup");
        doPayment(uGov, mGov, 30_000);

        vm.prank(relayer);
        exchange.cancelBeforeRedeem(uGov, mGov, 10_000, ref("ok-before"));
        assertEq(lct.balanceOf(mGov), 20_000, "merchant refunded 10,000");
        assertCollateralInvariant();

        doRedeem(mGov, 20_000, "ok-redeem");
        vm.prank(relayer);
        exchange.cancelAfterRedeem(uGov, mGov, 5_000, ref("ok-after"));
        assertCollateralInvariant();
    }

    // ================= constructor / setter argument checks =================

    function test_constructor_rejectsZeroAddresses() public {
        vm.expectRevert(ChakExchange.ZeroAddress.selector);
        new ChakExchange(
            address(0),
            operator,
            IERC20(address(krw)),
            ILCT(address(lct)),
            treasury,
            IKYCRegistry(address(kycRegistry)),
            IMerchantRegistry(address(merchantRegistry)),
            DISCOUNT_BPS
        );

        vm.expectRevert(ChakExchange.ZeroAddress.selector);
        new ChakExchange(
            admin,
            operator,
            IERC20(address(0)),
            ILCT(address(lct)),
            treasury,
            IKYCRegistry(address(kycRegistry)),
            IMerchantRegistry(address(merchantRegistry)),
            DISCOUNT_BPS
        );
    }

    function test_setLinkedPayer_rejectsZeroAddress() public {
        vm.prank(operator);
        vm.expectRevert(ChakExchange.ZeroAddress.selector);
        exchange.setLinkedPayer(uGov, address(0));

        // the existing link is untouched
        assertEq(exchange.linkedPayer(uGov), uPersonal, "existing link untouched");
    }

    function test_setLinkedPayer_rejectsNonOperator() public {
        vm.prank(outsider);
        vm.expectRevert(unauthorized(outsider, operatorRole));
        exchange.setLinkedPayer(uGov, outsider);
    }

    // ================= the admin role itself =================

    function test_relayerRole_canBeRevoked() public {
        bytes32 role = relayerRole;
        assertTrue(exchange.hasRole(role, relayer));

        vm.prank(admin);
        exchange.revokeRole(role, relayer);

        vm.prank(relayer);
        vm.expectRevert(unauthorized(relayer, role));
        exchange.charge(uPersonal, uGov, 1_000, ref("revoked"));
    }

    function test_roleGrant_rejectsNonAdmin() public {
        vm.prank(outsider);
        vm.expectRevert(unauthorized(outsider, ADMIN_ROLE));
        exchange.grantRole(relayerRole, outsider);
    }
}
