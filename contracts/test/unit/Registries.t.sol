// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {BaseTest} from "../Base.t.sol";
import {KYCRegistry} from "../../src/KYCRegistry.sol";
import {MerchantRegistry} from "../../src/MerchantRegistry.sol";
import {SubsidyTreasury} from "../../src/SubsidyTreasury.sol";

contract RegistriesTest is BaseTest {
    // ---- KYCRegistry ----

    function test_kyc_expiryBoundaryIsExclusive() public {
        uint64 exp = uint64(block.timestamp) + 100;
        vm.prank(operator);
        kycRegistry.setKYC(outsider, exp);

        vm.warp(exp - 1);
        assertTrue(kycRegistry.isValid(outsider), "valid just before expiry");
        vm.warp(exp);
        assertFalse(kycRegistry.isValid(outsider), "invalid at expiry (exclusive)");
    }

    function test_kyc_unregisteredIsInvalid() public view {
        assertFalse(kycRegistry.isValid(outsider));
        assertEq(kycRegistry.expiryOf(outsider), 0);
    }

    function test_kyc_revokeIsImmediate() public {
        assertTrue(kycRegistry.isValid(uGov));
        vm.prank(operator);
        kycRegistry.revoke(uGov);
        assertFalse(kycRegistry.isValid(uGov));
    }

    function test_kyc_rejectsPastExpiry() public {
        vm.prank(operator);
        vm.expectRevert(
            abi.encodeWithSelector(KYCRegistry.ExpiryInPast.selector, uint64(block.timestamp), block.timestamp)
        );
        kycRegistry.setKYC(outsider, uint64(block.timestamp));
    }

    function test_kyc_rejectsZeroAddress() public {
        vm.prank(operator);
        vm.expectRevert(KYCRegistry.ZeroAddress.selector);
        kycRegistry.setKYC(address(0), uint64(block.timestamp) + 100);
    }

    function test_kyc_onlyOperator() public {
        vm.prank(outsider);
        vm.expectRevert();
        kycRegistry.setKYC(outsider, uint64(block.timestamp) + 100);
    }

    // ---- MerchantRegistry ----

    function test_merchant_registerStoresCodes() public view {
        (uint16 region, uint16 biz, MerchantRegistry.Status status, uint64 at) = merchantRegistry.merchants(mGov);
        assertEq(region, REGION);
        assertEq(biz, BIZ_GROCERY);
        assertEq(uint8(status), uint8(MerchantRegistry.Status.Active));
        assertEq(at, block.timestamp);
        assertEq(merchantRegistry.regionOf(mGov), REGION);
        assertEq(merchantRegistry.businessOf(mGov), BIZ_GROCERY);
    }

    function test_merchant_doubleRegisterReverts() public {
        vm.prank(operator);
        vm.expectRevert(abi.encodeWithSelector(MerchantRegistry.AlreadyRegistered.selector, mGov));
        merchantRegistry.register(mGov, REGION, BIZ_GROCERY);
    }

    function test_merchant_statusTransitions() public {
        vm.startPrank(operator);
        merchantRegistry.setStatus(mGov, MerchantRegistry.Status.Suspended);
        assertFalse(merchantRegistry.isActive(mGov));

        merchantRegistry.setStatus(mGov, MerchantRegistry.Status.Active);
        assertTrue(merchantRegistry.isActive(mGov));

        merchantRegistry.setStatus(mGov, MerchantRegistry.Status.Terminated);
        assertFalse(merchantRegistry.isActive(mGov));
        vm.stopPrank();
    }

    function test_merchant_setStatusOnUnregisteredReverts() public {
        vm.prank(operator);
        vm.expectRevert(abi.encodeWithSelector(MerchantRegistry.NotRegistered.selector, outsider));
        merchantRegistry.setStatus(outsider, MerchantRegistry.Status.Active);
    }

    // ---- SubsidyTreasury ----

    function test_treasury_pullOnlyByExchange() public {
        vm.prank(operator);
        vm.expectRevert(abi.encodeWithSelector(SubsidyTreasury.OnlyExchange.selector, operator));
        treasury.pullSubsidy(1_000);

        vm.prank(relayer);
        vm.expectRevert(abi.encodeWithSelector(SubsidyTreasury.OnlyExchange.selector, relayer));
        treasury.pullSubsidy(1_000);
    }

    function test_treasury_fundIncreasesAvailable() public {
        uint256 before = treasury.available();
        vm.startPrank(operator);
        krw.mint(operator, 500_000);
        treasury.fund(500_000);
        vm.stopPrank();
        assertEq(treasury.available(), before + 500_000);
    }

    function test_treasury_withdrawForReset() public {
        uint256 amt = treasury.available();
        vm.prank(operator);
        treasury.withdraw(operator, amt);
        assertEq(treasury.available(), 0);
        assertEq(krw.balanceOf(operator), amt);
    }

    // ---- KRWMock ----

    function test_krw_decimalsIsZero() public view {
        assertEq(krw.decimals(), 0);
        assertEq(lct.decimals(), 0);
    }

    function test_krw_mintOnlyOperator() public {
        vm.prank(outsider);
        vm.expectRevert();
        krw.mint(outsider, 1_000);
    }

    /// @notice permit must work — the premise of D2. The wallet only signs; a relayer submits.
    function test_krw_permitAllowsRelayerSubmittedApproval() public {
        (address owner, uint256 pk) = makeAddrAndKey("permitOwner");
        vm.prank(operator);
        krw.mint(owner, 50_000);

        uint256 deadline = block.timestamp + 3600;
        bytes32 structHash = keccak256(
            abi.encode(
                keccak256("Permit(address owner,address spender,uint256 value,uint256 nonce,uint256 deadline)"),
                owner,
                address(exchange),
                type(uint256).max,
                krw.nonces(owner),
                deadline
            )
        );
        bytes32 digest = keccak256(abi.encodePacked("\x19\x01", krw.DOMAIN_SEPARATOR(), structHash));
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(pk, digest);

        // the relayer submits — owner sends no transaction
        vm.prank(relayer);
        krw.permit(owner, address(exchange), type(uint256).max, deadline, v, r, s);

        assertEq(krw.allowance(owner, address(exchange)), type(uint256).max, "permit set allowance");
    }
}
