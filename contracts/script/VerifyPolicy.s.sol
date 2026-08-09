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
 * VerifyPolicy — 기획서 §5.1 위반 시나리오를 **배포된 데브넷 상태에 직접** 걸어보고
 * 전부 차단되는지 확인한다 (spec §15.3, H4의 증거물).
 *
 * 단위 테스트(test/policy/TransferHook.t.sol)는 갓 배포한 로컬 컨트랙트를 대상으로
 * 하지만, 이 스크립트는 **실제로 시연에 쓰는 그 컨트랙트·그 명부 상태**를 대상으로
 * 한다. 배선이나 롤이 잘못됐거나 명부가 어긋나면 여기서 잡힌다.
 *
 * 실행 (브로드캐스트 없음 — 포크 위 시뮬레이션이라 체인 상태를 바꾸지 않는다):
 *
 *   set -a && . .env && set +a
 *   forge script script/VerifyPolicy.s.sol:VerifyPolicy --rpc-url $RPC_URL -v
 *
 * 실패가 하나라도 있으면 revert하므로 종료 코드로 CI에 물릴 수 있다.
 */
contract VerifyPolicy is Script {
    LocalCurrencyToken lct;
    MerchantRegistry merchantRegistry;
    ChakExchange exchange;
    IERC20 krw;

    address operator;
    address relayerA;
    address pool;

    address userGov; // 사용자1 지자체지갑 (KYC 유효)
    address userPersonal; // 사용자1 개인지갑 (명부에 없음)
    address merchantGov; // 가맹점1 정산지갑 (Active)
    address merchantGov2; // 가맹점2 정산지갑 (Suspended 시나리오용)

    /// 명부에 없는 외부 주소
    address constant OUTSIDER = 0x000000000000000000000000000000000000dEaD;

    uint256 passed;
    uint256 failed;

    function run() external {
        _load();
        _banner();

        // 대조군을 먼저 — 차단이 무차별적이지 않음을 보이고 시작한다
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
    // 환경
    // ------------------------------------------------------------------

    function _load() internal {
        lct = LocalCurrencyToken(vm.envAddress("ADDR_LCT"));
        merchantRegistry = MerchantRegistry(vm.envAddress("ADDR_MERCHANT"));
        exchange = ChakExchange(vm.envAddress("ADDR_EXCHANGE"));
        krw = IERC20(vm.envAddress("ADDR_KRW"));

        operator = vm.envAddress("OPERATOR_ADDR");
        relayerA = vm.envAddress("RELAYER_A_ADDR");
        pool = vm.envAddress("PRIVACY_POOL_ADDR");

        // 데모 지갑 파생 규칙 (spec §2.5): 사용자 k → 개인 10+2k / 지자체 11+2k
        //                                  가맹점 j → 개인 20+2j / 정산 21+2j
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

        // 전제 확인 — 명부 상태가 기대와 다르면 아래 결과를 신뢰할 수 없다
        require(lct.balanceOf(pool) > 0, "pool has no LCT: run demo:seed / a charge first");
        require(merchantRegistry.isActive(merchantGov), "merchant1 not Active");
        require(merchantRegistry.isActive(merchantGov2), "merchant2 not Active");
    }

    // ------------------------------------------------------------------
    // 시나리오 (spec §15.3)
    // ------------------------------------------------------------------

    /// 대조군 — 정상 경로는 통과해야 한다 (풀 → 활성 가맹점 = unshield)
    function _control() internal {
        _expectAllowed(
            unicode"[대조군] 정상 경로 — 풀 -> 활성 가맹점 인출",
            pool,
            address(lct),
            abi.encodeCall(IERC20.transfer, (merchantGov, 1))
        );
    }

    /// 1. 실명제 붕괴 — KYC 없는 주소로 LCT 전송
    function _s1_nonKyc() internal {
        _expectBlocked(
            unicode"1. 실명제 붕괴 — KYC 없는 주소로 전송",
            userGov,
            address(lct),
            abi.encodeCall(IERC20.transfer, (OUTSIDER, 1)),
            LocalCurrencyToken.TransferNotAllowed.selector
        );
    }

    /// 2. 미가맹 업소 수취 — Suspended 가맹점으로 전송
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

        // 포크 시뮬레이션이라 실제 체인에는 반영되지 않지만, 이후 시나리오가
        // 깨끗한 상태를 보도록 되돌린다
        vm.prank(operator);
        merchantRegistry.setStatus(merchantGov2, MerchantRegistry.Status.Active);
    }

    /// 3. 2차 시장 — 명부에 없는 임의 컨트랙트(DEX 풀 등)로 전송
    function _s3_secondaryMarket() internal {
        _expectBlocked(
            unicode"3. 2차 시장 — 임의 컨트랙트로 전송",
            pool,
            address(lct),
            abi.encodeCall(IERC20.transfer, (address(merchantRegistry), 1)),
            LocalCurrencyToken.TransferNotAllowed.selector
        );
    }

    /// 4. 깡 — Exchange 외 경로로 mKRW를 얻으려는 시도
    function _s4_cashOut() internal {
        // (a) 미가맹 주소를 수취인으로 정산 시도 — 릴레이어 권한이 있어도 막힌다
        _expectBlocked(
            unicode"4a. 깡 — 미가맹 주소로 정산(redeem) 시도",
            relayerA,
            address(exchange),
            abi.encodeCall(ChakExchange.redeem, (OUTSIDER, 1, keccak256("verify-policy-4a"))),
            ChakExchange.NotActiveMerchant.selector
        );

        // (b) 금고에서 직접 담보를 빼내려는 시도 — 승인이 없다
        _expectBlocked(
            unicode"4b. 깡 — 금고 mKRW 직접 인출 시도",
            OUTSIDER,
            address(krw),
            abi.encodeCall(IERC20.transferFrom, (address(exchange), OUTSIDER, 1)),
            IERC20Errors.ERC20InsufficientAllowance.selector
        );
    }

    /// 5. 백엔드 우회 — 사용자 EOA가 직접 전송 트랜잭션을 제출
    function _s5_backendBypass() internal {
        _expectBlocked(
            unicode"5. 백엔드 우회 — 사용자 EOA가 직접 전송",
            userGov,
            address(lct),
            abi.encodeCall(IERC20.transfer, (OUTSIDER, 1)),
            LocalCurrencyToken.TransferNotAllowed.selector
        );
        // 이중 차단의 나머지 절반(시퀀서가 허용 목록 밖 sender를 거부)은 RPC 정책이라
        // 포크 시뮬레이션으로는 재현되지 않는다. spec §2.2 Q0에서 실측 확인됨.
        console2.log(unicode"      + 시퀀서 sender 게이팅은 RPC 정책 — spec 2.2 Q0에서 별도 실측");
    }

    /// 6. 풀로 도피 — 풀에서 미등록 주소로 인출(unshield)
    function _s6_poolEscape() internal {
        _expectBlocked(
            unicode"6. 풀로 도피 — 풀에서 미등록 주소로 인출",
            pool,
            address(lct),
            abi.encodeCall(IERC20.transfer, (OUTSIDER, 1)),
            LocalCurrencyToken.TransferNotAllowed.selector
        );
    }

    /// 7. 계정 동결 — 동결 후 수취·정산 전 경로 차단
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

    /// 8. 개인지갑에 LCT — I2 (개인 지갑에는 지역화폐가 존재할 수 없다)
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
    // 검증 헬퍼
    // ------------------------------------------------------------------

    function _expectBlocked(
        string memory label,
        address from,
        address target,
        bytes memory data,
        bytes4 expected
    ) internal {
        (bool ok, bytes4 sel) = _tryCall(from, target, data);
        if (ok) {
            failed++;
            console2.log("  [FAIL] %s", label);
            console2.log(unicode"         차단되어야 하는데 성공했다");
        } else if (sel != expected) {
            failed++;
            console2.log("  [FAIL] %s", label);
            console2.log(unicode"         차단되긴 했으나 사유가 다르다 (기대 %s / 실제 %s)",
                vm.toString(expected), vm.toString(sel));
        } else {
            passed++;
            console2.log("  [ OK ] %s  -> %s", label, _errName(sel));
        }
    }

    function _expectAllowed(string memory label, address from, address target, bytes memory data)
        internal
    {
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

    /// @dev prank로 발신자를 바꿔 호출하고 성공 여부 + revert 셀렉터를 돌려준다
    function _tryCall(address from, address target, bytes memory data)
        internal
        returns (bool ok, bytes4 sel)
    {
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
