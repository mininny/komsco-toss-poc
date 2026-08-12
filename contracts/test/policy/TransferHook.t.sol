// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {BaseTest} from "../Base.t.sol";
import {LocalCurrencyToken} from "../../src/LocalCurrencyToken.sol";
import {ChakExchange} from "../../src/ChakExchange.sol";
import {MerchantRegistry} from "../../src/MerchantRegistry.sol";

/// @dev DEX 등 임의 컨트랙트 역할
contract FakeDex {
    function noop() external pure returns (bool) {
        return true;
    }
}

/// @title 접근 제어 네거티브 테스트 — 기획서 §5.1 위반 시나리오를 하나씩 차단 증명
/// @notice 운영자 콘솔의 "정책 차단 데모" 화면이 이 테스트들과 1:1 대응한다.
contract TransferHookTest is BaseTest {
    FakeDex internal dex;

    function setUp() public override {
        super.setUp();
        dex = new FakeDex();
        doCharge(uPersonal, uGov, 100_000, "seed");
    }

    // 1. 실명제 붕괴 — KYC를 거치지 않은 임의 주소로 이전 시도
    function test_block_transferToNonKycAddress() public {
        vm.prank(uGov);
        vm.expectRevert(abi.encodeWithSelector(LocalCurrencyToken.TransferNotAllowed.selector, outsider));
        lct.transfer(outsider, 1_000);
    }

    // 1b. KYC 만료 시 자동 실효
    function test_block_afterKycExpiry() public {
        vm.warp(block.timestamp + ONE_YEAR + 1);
        vm.prank(uGov);
        vm.expectRevert(abi.encodeWithSelector(LocalCurrencyToken.TransferNotAllowed.selector, uGov));
        lct.transfer(mGov, 1_000);
    }

    // 2. 지역·업종 제한 붕괴 — 미가맹(정지) 업소 수취 시도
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

    // 3. 2차 시장·투기 — DEX 등 임의 컨트랙트로 전송 시도
    function test_block_transferToArbitraryContract() public {
        vm.prank(uGov);
        vm.expectRevert(abi.encodeWithSelector(LocalCurrencyToken.TransferNotAllowed.selector, address(dex)));
        lct.transfer(address(dex), 1_000);
    }

    // 3b. approve + transferFrom 경로도 동일하게 막힌다
    function test_block_transferFromToArbitraryContract() public {
        vm.prank(uGov);
        lct.approve(address(this), 1_000);

        vm.expectRevert(abi.encodeWithSelector(LocalCurrencyToken.TransferNotAllowed.selector, address(dex)));
        lct.transferFrom(uGov, address(dex), 1_000);
    }

    // 4. 깡 시장 — 현금화는 redeem 하나뿐이며 가맹점 전용
    function test_block_cashOutPathIsRedeemOnly() public {
        // 사용자가 직접 정산 시도
        vm.prank(relayer);
        vm.expectRevert(abi.encodeWithSelector(ChakExchange.NotActiveMerchant.selector, uGov));
        exchange.redeem(uGov, 100_000, ref("kkang"));

        // 금고에 직접 LCT를 보내도 mKRW가 나오지 않는다 (교환 함수 호출 없이는 무효)
        uint256 before = krw.balanceOf(uGov);
        vm.prank(uGov);
        lct.transfer(address(exchange), 1_000);
        assertEq(krw.balanceOf(uGov), before, "no stablecoin obtained by naked transfer");
    }

    // 5. 백엔드 우회 — 사용자가 직접 온체인 트랜잭션을 제출해도 정책이 막는다
    //    (시퀀서 레벨 차단은 script/VerifyPolicy.s.sol에서 별도 검증)
    function test_block_directOnchainSubmissionStillPolicyGated() public {
        vm.prank(uGov);
        vm.expectRevert(abi.encodeWithSelector(LocalCurrencyToken.TransferNotAllowed.selector, fakeDex));
        lct.transfer(fakeDex, 1_000);
    }

    // 6. 풀로 도피 — 풀 안으로 숨어도 정책 밖으로는 못 나간다
    function test_block_unshieldToNonAllowedAddress() public {
        // shield: 사용자 → 풀 (허용)
        vm.prank(uGov);
        lct.transfer(pool, 50_000);
        assertEq(lct.balanceOf(pool), 50_000, "shield allowed");

        // unshield: 풀 → 미등록 주소 (차단)
        vm.prank(pool);
        vm.expectRevert(abi.encodeWithSelector(LocalCurrencyToken.TransferNotAllowed.selector, outsider));
        lct.transfer(outsider, 1_000);

        // unshield: 풀 → 활성 가맹점 (허용)
        vm.prank(pool);
        lct.transfer(mGov, 1_000);
        assertEq(lct.balanceOf(mGov), 1_000, "unshield to merchant allowed");
    }

    // 7. 도난·분실 — freeze로 결제·풀출금·정산 전 경로 즉시 차단
    function test_block_frozenAccountAllPaths() public {
        vm.prank(uGov);
        lct.transfer(pool, 50_000);

        vm.prank(operator);
        lct.freeze(uGov);

        // 결제 (직접 전송)
        vm.prank(uGov);
        vm.expectRevert(abi.encodeWithSelector(LocalCurrencyToken.AccountFrozen.selector, uGov));
        lct.transfer(mGov, 1_000);

        // 풀 출금 수취
        vm.prank(pool);
        vm.expectRevert(abi.encodeWithSelector(LocalCurrencyToken.AccountFrozen.selector, uGov));
        lct.transfer(uGov, 1_000);

        // 충전 (mint 수취)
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

    // 8. I2 — LCT는 개인 지갑으로 이동할 수 없다. 개인 지갑은 스테이블코인 전용
    function test_block_lctToPersonalWallet() public {
        vm.prank(uGov);
        vm.expectRevert(abi.encodeWithSelector(LocalCurrencyToken.TransferNotAllowed.selector, uPersonal));
        lct.transfer(uPersonal, 1_000);

        vm.prank(uGov);
        vm.expectRevert(abi.encodeWithSelector(LocalCurrencyToken.TransferNotAllowed.selector, mPersonal));
        lct.transfer(mPersonal, 1_000);
    }

    // ---- 허용되어야 하는 경로 (false positive 방지) ----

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

    // ---- 강제 회수 (부정 사용 대응) ----

    /// @notice freeze 후 회수라는 순서상 훅 우회가 필수지만 목적지는 허용 주소다.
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

    /// @notice 우회 플래그가 호출 후 반드시 해제되어야 한다 (플래그 누출 방지)
    function test_forceTransfer_doesNotLeakBypassFlag() public {
        vm.startPrank(operator);
        lct.freeze(uGov);
        lct.forceTransfer(uGov, mGov, 1_000, "recovery");
        lct.unfreeze(uGov);
        vm.stopPrank();

        // 이후 일반 전송은 다시 정책이 적용된다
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

    // ---- canTransfer 사전 조회가 실제 실행과 일치해야 한다 ----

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
