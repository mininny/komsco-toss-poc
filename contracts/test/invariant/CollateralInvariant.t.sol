// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {console2} from "forge-std/console2.sol";
import {BaseTest} from "../Base.t.sol";
import {Handler} from "./Handler.sol";

/// @title 담보 불변식 테스트
/// @notice I1(담보 == 발행량)이 "대사 업무 소멸" 가설의 온체인 증거물이다.
///         현행은 조폐공사 원장과 은행 통장 2개를 맞춰야 하지만, 토큰화 시스템에서는
///         이 등호가 항상 성립하며 불일치가 발생할 수 있는 상태 자체가 존재하지 않는다.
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

    /// I1 — 담보 == 발행량. 4개 진입점 전부 양변을 동액 변동시킨다.
    function invariant_I1_collateralEqualsSupply() public view {
        assertEq(
            krw.balanceOf(address(exchange)),
            lct.totalSupply(),
            "I1 violated: collateral != totalSupply"
        );
    }

    /// I2 — LCT는 개인 지갑에 존재할 수 없다. 훅이 구조적으로 보장한다.
    function invariant_I2_noLctInPersonalWallets() public view {
        address[4] memory pw = handler.personalWallets();
        for (uint256 i = 0; i < pw.length; i++) {
            assertEq(lct.balanceOf(pw[i]), 0, "I2 violated: LCT in personal wallet");
        }
    }

    /// I4 — 누적 보조금 인출액이 충전액의 할인율 몫과 정확히 일치한다.
    function invariant_I4_subsidyMatchesDiscountShare() public view {
        assertEq(
            10_000_000 - treasury.available(),
            handler.ghostSubsidyPulled(),
            "I4 violated: subsidy drain mismatch"
        );
    }

    /// 담보는 절대 발행량보다 적을 수 없다 (지급 불능 방지). I1의 부분집합이지만
    /// 실패 시 진단이 더 명확하다.
    function invariant_collateralNeverUndercollateralized() public view {
        assertGe(krw.balanceOf(address(exchange)), lct.totalSupply(), "undercollateralized");
    }

    /// @dev 커버리지 리포트 (-vv 로 확인). 여기서 assert를 걸면 실패 시 Foundry가
    ///      시퀀스를 shrink하면서 성공 호출 수가 줄어 자기실현적으로 재실패한다.
    ///      "공허한 통과" 방지는 아래 test_allPathsExecute_withInvariantHeldThroughout이
    ///      결정론적으로 담당한다.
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

    /// @notice 8개 경로 전부를 결정론적으로 밟으면서 매 단계 I1을 확인한다.
    ///         불변식 캠페인이 "공허하게 통과"하지 않음을 보장하는 짝 테스트다.
    function test_allPathsExecute_withInvariantHeldThroughout() public {
        // 1. 충전
        handler.charge(0, 100_000);
        assertGt(handler.okCharge(), 0, "charge path");
        assertCollateralInvariant();

        // 2. shield (사용자 → 풀)
        handler.shield(0, 40_000);
        assertGt(handler.okShield(), 0, "shield path");
        assertCollateralInvariant();

        // 3. 결제 (평문 전송으로 모사)
        handler.payment(0, 0, 30_000);
        assertGt(handler.okPayment(), 0, "payment path");
        assertCollateralInvariant();

        // 4. unshield (풀 → 가맹점)
        handler.unshield(0, 10_000);
        assertGt(handler.okUnshield(), 0, "unshield path");
        assertCollateralInvariant();

        // 5. 취소 — 정산 전 (S2)
        handler.cancelBefore(0, 0, 5_000);
        assertGt(handler.okCancelBefore(), 0, "cancelBefore path");
        assertCollateralInvariant();

        // 6. 정산
        handler.redeem(0, 20_000);
        assertGt(handler.okRedeem(), 0, "redeem path");
        assertCollateralInvariant();

        // 7. 취소 — 정산 후 (S3)
        handler.cancelAfter(0, 0, 10_000);
        assertGt(handler.okCancelAfter(), 0, "cancelAfter path");
        assertCollateralInvariant();

        // 8. 출금
        handler.withdraw(0, 5_000);
        assertGt(handler.okWithdraw(), 0, "withdraw path");
        assertCollateralInvariant();

        // I2 / I4도 최종 확인
        address[4] memory pw = handler.personalWallets();
        for (uint256 i = 0; i < pw.length; i++) {
            assertEq(lct.balanceOf(pw[i]), 0, "I2");
        }
        assertEq(10_000_000 - treasury.available(), handler.ghostSubsidyPulled(), "I4");
    }
}
