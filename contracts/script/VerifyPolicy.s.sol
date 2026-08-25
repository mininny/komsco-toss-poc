// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Script} from "forge-std/Script.sol";
import {console2} from "forge-std/console2.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IERC20Errors} from "@openzeppelin/contracts/interfaces/draft-IERC6093.sol";
import {LocalCurrencyToken} from "../src/LocalCurrencyToken.sol";
import {MerchantRegistry} from "../src/MerchantRegistry.sol";
import {ChakExchange} from "../src/ChakExchange.sol";

/**
 * VerifyPolicy — runs the spec §5.1 violation scenarios **against live devnet state** and
 * checks that every one is blocked (spec §15.3, evidence for H4).
 *
 * The unit tests (test/policy/TransferHook.t.sol) target freshly deployed local contracts;
 * this script targets **the very contracts and registry state used in the demo**. Bad
 * wiring, a missing role, or a stale registry entry is caught here.
 *
 * Run (no broadcast — a fork simulation, so chain state is unchanged):
 *
 *   set -a && . .env && set +a
 *   forge script script/VerifyPolicy.s.sol:VerifyPolicy --rpc-url $RPC_URL -v
 *
 * Reverts if anything fails, so CI can gate on the exit code.
 */
contract VerifyPolicy is Script {
    LocalCurrencyToken lct;
    MerchantRegistry merchantRegistry;
    ChakExchange exchange;
    IERC20 krw;

    address operator;
    address relayerA;
    address pool;

    address userGov; // user1 gov wallet (KYC valid)
    address userPersonal; // user1 personal wallet (in no registry)
    address merchantGov; // merchant1 settlement wallet (Active)
    address merchantGov2; // merchant2 settlement wallet (for the Suspended scenario)

    /// Outside address, in no registry
    address constant OUTSIDER = 0x000000000000000000000000000000000000dEaD;

    uint256 passed;
    uint256 failed;

    function run() external {
        _load();
        _banner();

        // Control first — start by showing the blocking is not indiscriminate
        _control();

        _s1_nonKyc();
        _s2_suspendedMerchant();
        _s3_secondaryMarket();
        _s4_cashOut();
        _s5_backendBypass();
        _s6_poolEscape();
        _s7_frozenAccount();
        _s8_personalWallet();

        console2.log("");
        console2.log("=====================================================");
        console2.log("  %s passed, %s failed", passed, failed);
        console2.log("=====================================================");
        require(failed == 0, "VerifyPolicy: policy violation not blocked");
    }

    // ------------------------------------------------------------------
    // Environment
    // ------------------------------------------------------------------

    function _load() internal {
        lct = LocalCurrencyToken(vm.envAddress("ADDR_LCT"));
        merchantRegistry = MerchantRegistry(vm.envAddress("ADDR_MERCHANT"));
        exchange = ChakExchange(vm.envAddress("ADDR_EXCHANGE"));
        krw = IERC20(vm.envAddress("ADDR_KRW"));

        operator = vm.envAddress("OPERATOR_ADDR");
        relayerA = vm.envAddress("RELAYER_A_ADDR");
        pool = vm.envAddress("PRIVACY_POOL_ADDR");

        // Demo wallet derivation (spec §2.5): user k → personal 10+2k / gov 11+2k
        //                                     merchant j → personal 20+2j / settlement 21+2j
        string memory mnemonic = vm.envString("WALLET_MNEMONIC");
        uint32 userBase = uint32(vm.envOr("WALLET_INDEX_USER_BASE", uint256(10)));
        uint32 merchantBase = uint32(vm.envOr("WALLET_INDEX_MERCHANT_BASE", uint256(20)));

        userPersonal = vm.addr(vm.deriveKey(mnemonic, userBase));
        userGov = vm.addr(vm.deriveKey(mnemonic, userBase + 1));
        merchantGov = vm.addr(vm.deriveKey(mnemonic, merchantBase + 1));
        merchantGov2 = vm.addr(vm.deriveKey(mnemonic, merchantBase + 3));
    }

    function _banner() internal view {
        console2.log("");
        console2.log(unicode"=== 정책 차단 검증 (chainId %s, block %s) ===", block.chainid, block.number);
        console2.log("  LCT       %s", address(lct));
        console2.log("  Exchange  %s", address(exchange));
        console2.log("  pool LCT  %s", lct.balanceOf(pool));
        console2.log("");

        // Preconditions — the results below mean nothing if registry state differs
        require(lct.balanceOf(pool) > 0, "pool has no LCT: run demo:seed / a charge first");
        require(merchantRegistry.isActive(merchantGov), "merchant1 not Active");
        require(merchantRegistry.isActive(merchantGov2), "merchant2 not Active");
    }

    // ------------------------------------------------------------------
    // Scenarios (spec §15.3)
    // ------------------------------------------------------------------

    /// Control — the normal path must pass (pool → active merchant = unshield)
    function _control() internal {
        _expectAllowed(
            unicode"[대조군] 정상 경로 — 풀 -> 활성 가맹점 인출",
            pool,
            address(lct),
            abi.encodeCall(IERC20.transfer, (merchantGov, 1))
        );
    }

    /// 1. Identity requirement broken — LCT to an address with no KYC
    function _s1_nonKyc() internal {
        _expectBlocked(
            unicode"1. 실명제 붕괴 — KYC 없는 주소로 전송",
            userGov,
            address(lct),
            abi.encodeCall(IERC20.transfer, (OUTSIDER, 1)),
            LocalCurrencyToken.TransferNotAllowed.selector
        );
    }

    /// 2. Non-participating merchant receiving — transfer to a Suspended merchant
    function _s2_suspendedMerchant() internal {
        vm.prank(operator);
        merchantRegistry.setStatus(merchantGov2, MerchantRegistry.Status.Suspended);

        _expectBlocked(
            unicode"2. 미가맹 업소 수취 — Suspended 가맹점으로 전송",
            pool,
            address(lct),
            abi.encodeCall(IERC20.transfer, (merchantGov2, 1)),
            LocalCurrencyToken.TransferNotAllowed.selector
        );

        // A fork simulation never reaches the real chain, but restore anyway so later
        // scenarios see clean state
        vm.prank(operator);
        merchantRegistry.setStatus(merchantGov2, MerchantRegistry.Status.Active);
    }

    /// 3. Secondary market — transfer to an arbitrary unregistered contract (a DEX pool, say)
    function _s3_secondaryMarket() internal {
        _expectBlocked(
            unicode"3. 2차 시장 — 임의 컨트랙트로 전송",
            pool,
            address(lct),
            abi.encodeCall(IERC20.transfer, (address(merchantRegistry), 1)),
            LocalCurrencyToken.TransferNotAllowed.selector
        );
    }

    /// 4. Illicit cash-out — obtaining mKRW by any path other than the Exchange
    function _s4_cashOut() internal {
        // (a) redeem to an unregistered address — blocked even with the relayer role
        _expectBlocked(
            unicode"4a. 깡 — 미가맹 주소로 정산(redeem) 시도",
            relayerA,
            address(exchange),
            abi.encodeCall(ChakExchange.redeem, (OUTSIDER, 1, keccak256("verify-policy-4a"))),
            ChakExchange.NotActiveMerchant.selector
        );

        // (b) pulling collateral straight out of the vault — no allowance
        _expectBlocked(
            unicode"4b. 깡 — 금고 mKRW 직접 인출 시도",
            OUTSIDER,
            address(krw),
            abi.encodeCall(IERC20.transferFrom, (address(exchange), OUTSIDER, 1)),
            IERC20Errors.ERC20InsufficientAllowance.selector
        );
    }

    /// 5. Backend bypass — the user EOA submits the transfer transaction directly
    function _s5_backendBypass() internal {
        _expectBlocked(
            unicode"5. 백엔드 우회 — 사용자 EOA가 직접 전송",
            userGov,
            address(lct),
            abi.encodeCall(IERC20.transfer, (OUTSIDER, 1)),
            LocalCurrencyToken.TransferNotAllowed.selector
        );
        // The other half of the double block (the sequencer rejecting senders off the
        // allowlist) is RPC policy and cannot be reproduced in a fork simulation.
        // Measured separately in spec §2.2 Q0.
        console2.log(unicode"      + 시퀀서 sender 게이팅은 RPC 정책 — spec 2.2 Q0에서 별도 실측");
    }

    /// 6. Escape into the pool — unshield from the pool to an unregistered address
    function _s6_poolEscape() internal {
        _expectBlocked(
            unicode"6. 풀로 도피 — 풀에서 미등록 주소로 인출",
            pool,
            address(lct),
            abi.encodeCall(IERC20.transfer, (OUTSIDER, 1)),
            LocalCurrencyToken.TransferNotAllowed.selector
        );
    }

    /// 7. Account freeze — receiving and redeem are both blocked once frozen
    function _s7_frozenAccount() internal {
        vm.prank(operator);
        lct.freeze(merchantGov);

        _expectBlocked(
            unicode"7a. 계정 동결 — 동결 계정이 결제 수취",
            pool,
            address(lct),
            abi.encodeCall(IERC20.transfer, (merchantGov, 1)),
            LocalCurrencyToken.AccountFrozen.selector
        );

        _expectBlocked(
            unicode"7b. 계정 동결 — 동결 계정이 정산(redeem)",
            relayerA,
            address(exchange),
            abi.encodeCall(ChakExchange.redeem, (merchantGov, 1, keccak256("verify-policy-7b"))),
            LocalCurrencyToken.AccountFrozen.selector
        );

        vm.prank(operator);
        lct.unfreeze(merchantGov);
    }

    /// 8. LCT in a personal wallet — I2 (local currency cannot exist in a personal wallet)
    function _s8_personalWallet() internal {
        _expectBlocked(
            unicode"8. I2 — 개인 지갑으로 LCT 전송",
            pool,
            address(lct),
            abi.encodeCall(IERC20.transfer, (userPersonal, 1)),
            LocalCurrencyToken.TransferNotAllowed.selector
        );
    }

    // ------------------------------------------------------------------
    // Assertion helpers
    // ------------------------------------------------------------------

    function _expectBlocked(string memory label, address from, address target, bytes memory data, bytes4 expected)
        internal
    {
        (bool ok, bytes4 sel) = _tryCall(from, target, data);
        if (ok) {
            failed++;
            console2.log("  [FAIL] %s", label);
            console2.log(unicode"         차단되어야 하는데 성공했다");
        } else if (sel != expected) {
            failed++;
            console2.log("  [FAIL] %s", label);
            console2.log(
                unicode"         차단되긴 했으나 사유가 다르다 (기대 %s / 실제 %s)",
                vm.toString(expected),
                vm.toString(sel)
            );
        } else {
            passed++;
            console2.log("  [ OK ] %s  -> %s", label, _errName(sel));
        }
    }

    function _expectAllowed(string memory label, address from, address target, bytes memory data) internal {
        (bool ok, bytes4 sel) = _tryCall(from, target, data);
        if (ok) {
            passed++;
            console2.log(unicode"  [ OK ] %s  -> 허용", label);
        } else {
            failed++;
            console2.log("  [FAIL] %s", label);
            console2.log(unicode"         허용되어야 하는데 차단됐다 (%s)", _errName(sel));
        }
    }

    /// @dev Calls with a pranked sender and returns success plus the revert selector.
    function _tryCall(address from, address target, bytes memory data) internal returns (bool ok, bytes4 sel) {
        vm.prank(from);
        (bool s, bytes memory ret) = target.call(data);
        ok = s;
        if (!s && ret.length >= 4) {
            sel = bytes4(ret);
        }
    }

    function _errName(bytes4 sel) internal pure returns (string memory) {
        if (sel == LocalCurrencyToken.TransferNotAllowed.selector) return "TransferNotAllowed";
        if (sel == LocalCurrencyToken.AccountFrozen.selector) return "AccountFrozen";
        if (sel == LocalCurrencyToken.TokenPaused.selector) return "TokenPaused";
        if (sel == ChakExchange.NotActiveMerchant.selector) return "NotActiveMerchant";
        if (sel == ChakExchange.NotKYCValid.selector) return "NotKYCValid";
        if (sel == ChakExchange.RefAlreadyUsed.selector) return "RefAlreadyUsed";
        if (sel == IERC20Errors.ERC20InsufficientAllowance.selector) {
            return "ERC20InsufficientAllowance";
        }
        if (sel == IERC20Errors.ERC20InsufficientBalance.selector) {
            return "ERC20InsufficientBalance";
        }
        return "unknown revert";
    }
}
