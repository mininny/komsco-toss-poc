// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {CommonBase} from "forge-std/Base.sol";
import {StdUtils} from "forge-std/StdUtils.sol";
import {KRWMock} from "../../src/KRWMock.sol";
import {LocalCurrencyToken} from "../../src/LocalCurrencyToken.sol";
import {ChakExchange} from "../../src/ChakExchange.sol";
import {SubsidyTreasury} from "../../src/SubsidyTreasury.sol";

/// @dev Random call-sequence generator for the invariant tests. Calls every entry point
///      in random order with random amounts; reverts are allowed (fail_on_revert = false).
///      The question is whether some combination of successful calls breaks an invariant.
contract Handler is CommonBase, StdUtils {
    KRWMock public krw;
    LocalCurrencyToken public lct;
    ChakExchange public exchange;
    SubsidyTreasury public treasury;

    address public relayer;
    address public pool;

    address[2] public userPersonal;
    address[2] public userGov;
    address[2] public merchantGov;
    address[2] public merchantPersonal;

    uint256 public refCounter;

    // Ghost variables — used to check I4
    uint256 public ghostGrossCharged;
    uint256 public ghostSubsidyPulled;

    // Success counters (coverage check)
    uint256 public okCharge;
    uint256 public okPayment;
    uint256 public okRedeem;
    uint256 public okCancelBefore;
    uint256 public okCancelAfter;
    uint256 public okWithdraw;
    uint256 public okShield;
    uint256 public okUnshield;

    constructor(
        KRWMock krw_,
        LocalCurrencyToken lct_,
        ChakExchange exchange_,
        SubsidyTreasury treasury_,
        address relayer_,
        address pool_,
        address[2] memory userPersonal_,
        address[2] memory userGov_,
        address[2] memory merchantGov_,
        address[2] memory merchantPersonal_
    ) {
        krw = krw_;
        lct = lct_;
        exchange = exchange_;
        treasury = treasury_;
        relayer = relayer_;
        pool = pool_;
        userPersonal = userPersonal_;
        userGov = userGov_;
        merchantGov = merchantGov_;
        merchantPersonal = merchantPersonal_;
    }

    function _ref() internal returns (bytes32) {
        return keccak256(abi.encodePacked("inv", refCounter++));
    }

    function charge(uint256 who, uint256 amount) external {
        uint256 i = who % 2;
        amount = bound(amount, 1, 200_000);
        (, uint256 sub) = exchange.previewCharge(amount);
        vm.prank(relayer);
        try exchange.charge(userPersonal[i], userGov[i], amount, _ref()) {
            ghostGrossCharged += amount;
            ghostSubsidyPulled += sub;
            okCharge++;
        } catch {}
    }

    /// @dev Payment = a shielded transfer inside the pool. Simulated with a plain
    ///      transfer, exactly as the mock adapter does.
    function payment(uint256 who, uint256 toWho, uint256 amount) external {
        uint256 i = who % 2;
        uint256 j = toWho % 2;
        uint256 bal = lct.balanceOf(userGov[i]);
        if (bal == 0) return;
        amount = bound(amount, 1, bal);
        vm.prank(userGov[i]);
        try lct.transfer(merchantGov[j], amount) {
            okPayment++;
        } catch {}
    }

    function shield(uint256 who, uint256 amount) external {
        uint256 i = who % 2;
        uint256 bal = lct.balanceOf(userGov[i]);
        if (bal == 0) return;
        amount = bound(amount, 1, bal);
        vm.prank(userGov[i]);
        try lct.transfer(pool, amount) {
            okShield++;
        } catch {}
    }

    function unshield(uint256 toWho, uint256 amount) external {
        uint256 j = toWho % 2;
        uint256 bal = lct.balanceOf(pool);
        if (bal == 0) return;
        amount = bound(amount, 1, bal);
        vm.prank(pool);
        try lct.transfer(merchantGov[j], amount) {
            okUnshield++;
        } catch {}
    }

    function redeem(uint256 who, uint256 amount) external {
        uint256 j = who % 2;
        uint256 bal = lct.balanceOf(merchantGov[j]);
        if (bal == 0) return;
        amount = bound(amount, 1, bal);
        vm.prank(relayer);
        try exchange.redeem(merchantGov[j], amount, _ref()) {
            okRedeem++;
        } catch {}
    }

    function cancelBefore(uint256 who, uint256 toWho, uint256 amount) external {
        uint256 i = who % 2;
        uint256 j = toWho % 2;
        uint256 bal = lct.balanceOf(merchantGov[j]);
        if (bal == 0) return;
        amount = bound(amount, 1, bal);
        vm.prank(relayer);
        try exchange.cancelBeforeRedeem(userGov[i], merchantGov[j], amount, _ref()) {
            okCancelBefore++;
        } catch {}
    }

    function cancelAfter(uint256 who, uint256 toWho, uint256 amount) external {
        uint256 i = who % 2;
        uint256 j = toWho % 2;
        uint256 bal = krw.balanceOf(merchantGov[j]);
        if (bal == 0) return;
        amount = bound(amount, 1, bal);
        vm.prank(relayer);
        try exchange.cancelAfterRedeem(userGov[i], merchantGov[j], amount, _ref()) {
            okCancelAfter++;
        } catch {}
    }

    function withdraw(uint256 who, uint256 amount) external {
        uint256 j = who % 2;
        uint256 bal = krw.balanceOf(merchantGov[j]);
        if (bal == 0) return;
        amount = bound(amount, 1, bal);
        vm.prank(merchantGov[j]);
        try krw.transfer(merchantPersonal[j], amount) {
            okWithdraw++;
        } catch {}
    }

    /// @dev Time travel — brings the KYC expiry boundary into the sequence.
    function warp(uint256 secs) external {
        vm.warp(block.timestamp + bound(secs, 1, 30 days));
    }

    function personalWallets() external view returns (address[4] memory out) {
        out[0] = userPersonal[0];
        out[1] = userPersonal[1];
        out[2] = merchantPersonal[0];
        out[3] = merchantPersonal[1];
    }
}
