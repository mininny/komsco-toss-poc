// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {KRWMock} from "../src/KRWMock.sol";
import {KYCRegistry} from "../src/KYCRegistry.sol";
import {MerchantRegistry} from "../src/MerchantRegistry.sol";
import {LocalCurrencyToken} from "../src/LocalCurrencyToken.sol";
import {SubsidyTreasury} from "../src/SubsidyTreasury.sol";
import {ChakExchange} from "../src/ChakExchange.sol";
import {IKYCRegistry, IMerchantRegistry, ILCT} from "../src/interfaces/IRegistries.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";

/// @dev 전 테스트 공용 배포 픽스처. 배포 순서와 배선은 script/Deploy.s.sol과 일치시킨다.
abstract contract BaseTest is Test {
    KRWMock internal krw;
    KYCRegistry internal kycRegistry;
    MerchantRegistry internal merchantRegistry;
    LocalCurrencyToken internal lct;
    SubsidyTreasury internal treasury;
    ChakExchange internal exchange;

    address internal admin = makeAddr("admin");
    address internal operator = makeAddr("operator");
    address internal relayer = makeAddr("relayer");
    address internal auditor = makeAddr("auditor");

    // 사용자 1
    address internal uPersonal = makeAddr("user1.personal");
    address internal uGov = makeAddr("user1.gov");
    // 사용자 2
    address internal u2Personal = makeAddr("user2.personal");
    address internal u2Gov = makeAddr("user2.gov");
    // 가맹점 1
    address internal mGov = makeAddr("merchant1.gov");
    address internal mPersonal = makeAddr("merchant1.personal");
    // 가맹점 2
    address internal m2Gov = makeAddr("merchant2.gov");

    // Privacy Boost 풀 (테스트에서는 단순 주소)
    address internal pool = makeAddr("privacyPool");
    address internal privacyRelayer = makeAddr("privacyRelayer");

    // 정책 밖 주소들
    address internal outsider = makeAddr("outsider");
    address internal fakeDex = makeAddr("fakeDex");

    uint16 internal constant REGION = 11110;
    uint16 internal constant BIZ_GROCERY = 5100;
    uint16 internal constant DISCOUNT_BPS = 1000; // 10%

    uint64 internal constant ONE_YEAR = 365 days;

    function setUp() public virtual {
        vm.warp(1_785_000_000); // 데브넷 실측 타임스탬프 근방으로 고정

        krw = new KRWMock(admin, operator);
        kycRegistry = new KYCRegistry(admin, operator);
        merchantRegistry = new MerchantRegistry(admin, operator);
        lct = new LocalCurrencyToken(
            admin, operator, IKYCRegistry(address(kycRegistry)), IMerchantRegistry(address(merchantRegistry))
        );
        treasury = new SubsidyTreasury(admin, operator, IERC20(address(krw)));
        exchange = new ChakExchange(
            admin,
            operator,
            IERC20(address(krw)),
            ILCT(address(lct)),
            treasury,
            IKYCRegistry(address(kycRegistry)),
            IMerchantRegistry(address(merchantRegistry)),
            DISCOUNT_BPS
        );

        // 배선
        vm.startPrank(admin);
        lct.setExchange(address(exchange));
        lct.setPrivacyPool(pool);
        lct.setPrivacyRelayer(privacyRelayer);
        lct.setAuditor(auditor);
        treasury.setExchange(address(exchange));
        krw.setCollateralPolicy(address(exchange), address(treasury));
        exchange.grantRole(exchange.RELAYER_ROLE(), relayer);
        vm.stopPrank();

        // 명부 등록 + linkedPayer
        vm.startPrank(operator);
        kycRegistry.setKYC(uGov, uint64(block.timestamp) + ONE_YEAR);
        kycRegistry.setKYC(u2Gov, uint64(block.timestamp) + ONE_YEAR);
        merchantRegistry.register(mGov, REGION, BIZ_GROCERY);
        merchantRegistry.register(m2Gov, REGION, BIZ_GROCERY);
        exchange.setLinkedPayer(uGov, uPersonal);
        exchange.setLinkedPayer(u2Gov, u2Personal);

        // 온램프 목업 + 예산 편성
        krw.mint(uPersonal, 1_000_000);
        krw.mint(u2Personal, 1_000_000);
        krw.mint(operator, 10_000_000);
        krw.approve(address(treasury), type(uint256).max);
        treasury.fund(10_000_000);
        vm.stopPrank();

        // permit 대신 테스트에서는 직접 approve (온체인 효과는 동일)
        vm.prank(uPersonal);
        krw.approve(address(exchange), type(uint256).max);
        vm.prank(u2Personal);
        krw.approve(address(exchange), type(uint256).max);
        vm.prank(mGov);
        krw.approve(address(exchange), type(uint256).max);
        vm.prank(m2Gov);
        krw.approve(address(exchange), type(uint256).max);
    }

    // ---- 헬퍼 -------------------------------------------------------

    function ref(string memory s) internal pure returns (bytes32) {
        return keccak256(abi.encodePacked(s));
    }

    function doCharge(address personal, address gov, uint256 gross, string memory tag) internal {
        vm.prank(relayer);
        exchange.charge(personal, gov, gross, ref(tag));
    }

    /// @dev 결제 = 풀 내부 은닉 전송. Mock 어댑터와 동일하게 평문 전송으로 모사한다.
    function doPayment(address userGov, address merchantGov, uint256 amount) internal {
        vm.prank(userGov);
        lct.transfer(merchantGov, amount);
    }

    function doRedeem(address merchantGov, uint256 amount, string memory tag) internal {
        vm.prank(relayer);
        exchange.redeem(merchantGov, amount, ref(tag));
    }

    /// @dev I1: 담보 == 발행량
    function assertCollateralInvariant() internal view {
        assertEq(krw.balanceOf(address(exchange)), lct.totalSupply(), "I1: collateral != totalSupply");
    }
}
