// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {AccessControl} from "@openzeppelin/contracts/access/AccessControl.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {IKYCRegistry, IMerchantRegistry, ILCT} from "./interfaces/IRegistries.sol";
import {SubsidyTreasury} from "./SubsidyTreasury.sol";

/// @title ChakExchange — 충전·정산·취소가 일어나는 금고 (스테이블코인 담보 보관)
/// @notice 지역화폐는 이 컨트랙트를 통해서만 관리된다. 진입점은 4개다.
///
///         담보 불변식 (I1): krw.balanceOf(this) == lct.totalSupply()
///         4개 진입점 전부 양변을 동액 변동시키므로 배포 직후 0 == 0에서 시작해
///         등호가 영구히 성립한다.
///
///         cancelBeforeRedeem과 cancelAfterRedeem은 하나의 '취소' 요청이 자금 소재에
///         따라 호출하는 두 실행 경로일 뿐, 서로 다른 종류의 요청이 아니다.
///         온체인에는 승인 서명 검증 로직을 두지 않고, 백엔드 상태머신이 가맹점
///         승인 이벤트를 먼저 확인한 뒤에만 트랜잭션을 생성·제출한다.
contract ChakExchange is AccessControl, ReentrancyGuard {
    using SafeERC20 for IERC20;

    bytes32 public constant RELAYER_ROLE = keccak256("RELAYER_ROLE");
    bytes32 public constant OPERATOR_ROLE = keccak256("OPERATOR_ROLE");

    uint16 public constant BPS_DENOMINATOR = 10_000;

    IERC20 public immutable krw;
    ILCT public immutable lct;
    SubsidyTreasury public immutable subsidy;
    IKYCRegistry public immutable kyc;
    IMerchantRegistry public immutable merchantRegistry;

    /// @notice 1000 = 10% 할인
    uint16 public discountRateBps;

    /// @notice 지자체지갑 => 연결된 개인지갑. 백엔드 버그로 엉뚱한 개인지갑에서
    ///         출금되는 사고를 온체인에서 차단한다.
    mapping(address => address) public linkedPayer;

    /// @notice 온체인 멱등성. charge/redeem/cancelBefore/cancelAfter 4개 진입점이 공유하므로
    ///         ref는 전역 유일해야 한다. 백엔드는 keccak256(엔티티 UUID)를 사용한다.
    mapping(bytes32 => bool) public usedRef;

    event Charged(
        address indexed payer,
        address indexed recipient,
        uint256 gross,
        uint256 payerAmount,
        uint256 subsidyAmount,
        bytes32 ref
    );
    event Redeemed(address indexed merchant, uint256 amount, bytes32 ref);
    event CancelledBeforeRedeem(
        address indexed user, address indexed merchant, uint256 amount, bytes32 ref
    );
    event CancelledAfterRedeem(
        address indexed user, address indexed merchant, uint256 amount, bytes32 ref
    );
    event DiscountRateSet(uint16 bps);
    event LinkedPayerSet(address indexed govWallet, address indexed payer);

    error NotKYCValid(address account);
    error NotActiveMerchant(address account);
    error PayerNotLinked(address govWallet, address payer);
    error RefAlreadyUsed(bytes32 ref);
    error InsufficientMerchantFunds(address merchant, uint256 need, uint256 have);
    error ZeroAmount();
    error InvalidDiscountRate(uint16 bps);

    constructor(
        address admin,
        address operator,
        IERC20 krw_,
        ILCT lct_,
        SubsidyTreasury subsidy_,
        IKYCRegistry kyc_,
        IMerchantRegistry merchants_,
        uint16 discountRateBps_
    ) {
        _grantRole(DEFAULT_ADMIN_ROLE, admin);
        _grantRole(OPERATOR_ROLE, operator);
        krw = krw_;
        lct = lct_;
        subsidy = subsidy_;
        kyc = kyc_;
        merchantRegistry = merchants_;
        if (discountRateBps_ >= BPS_DENOMINATOR) revert InvalidDiscountRate(discountRateBps_);
        discountRateBps = discountRateBps_;
    }

    // ------------------------------------------------------------------
    // 1. 충전 — 개인지갑에서 (100-r)%, 할인예산에서 r%를 받아 100% LCT 발행
    // ------------------------------------------------------------------

    function charge(address payer, address recipient, uint256 gross, bytes32 ref)
        external
        onlyRole(RELAYER_ROLE)
        nonReentrant
    {
        if (gross == 0) revert ZeroAmount();
        _consumeRef(ref);
        if (!kyc.isValid(recipient)) revert NotKYCValid(recipient);
        if (linkedPayer[recipient] != payer) revert PayerNotLinked(recipient, payer);

        // 보조금은 내림, 사용자 부담액이 나머지를 흡수한다.
        // payerAmount + subsidyAmount == gross 가 항상 성립하므로 I1에 누수가 없다.
        uint256 subsidyAmount = (gross * discountRateBps) / BPS_DENOMINATOR;
        uint256 payerAmount = gross - subsidyAmount;

        krw.safeTransferFrom(payer, address(this), payerAmount);
        if (subsidyAmount > 0) subsidy.pullSubsidy(subsidyAmount);
        lct.mint(recipient, gross);

        emit Charged(payer, recipient, gross, payerAmount, subsidyAmount, ref);
    }

    // ------------------------------------------------------------------
    // 2. 정산 — 등록 가맹점 전용. 토큰을 현금화하는 유일한 경로 (깡 차단)
    // ------------------------------------------------------------------

    function redeem(address merchant, uint256 amount, bytes32 ref)
        external
        onlyRole(RELAYER_ROLE)
        nonReentrant
    {
        if (amount == 0) revert ZeroAmount();
        _consumeRef(ref);
        if (!merchantRegistry.isActive(merchant)) revert NotActiveMerchant(merchant);

        lct.burn(merchant, amount);
        krw.safeTransfer(merchant, amount);

        emit Redeemed(merchant, amount, ref);
    }

    // ------------------------------------------------------------------
    // 3. 취소 — 정산 전 (S2). 가맹점 승인 후 LCT만 역이동, 실자금 이동 없음
    // ------------------------------------------------------------------

    /// @dev burn+mint를 쓰는 이유: 순효과는 transferFrom(merchant, user, amount)과 같지만
    ///      allowance가 필요 없고, totalSupply 변동이 0이므로 I1이 그대로 보존된다.
    ///      훅은 두 다리 모두에서 작동한다 (burn → 가맹점 활성 검사, mint → 사용자 KYC 검사).
    function cancelBeforeRedeem(address user, address merchant, uint256 amount, bytes32 paymentRef)
        external
        onlyRole(RELAYER_ROLE)
        nonReentrant
    {
        if (amount == 0) revert ZeroAmount();
        _consumeRef(paymentRef);
        if (!kyc.isValid(user)) revert NotKYCValid(user);

        lct.burn(merchant, amount);
        lct.mint(user, amount);

        emit CancelledBeforeRedeem(user, merchant, amount, paymentRef);
    }

    // ------------------------------------------------------------------
    // 4. 취소 — 정산 후 (S3). 가맹점 mKRW 잔액에서 차감, 동액 LCT 재발행
    //    잔액 부족 시 revert — 자동 상계나 운영자 대납 없음
    // ------------------------------------------------------------------

    function cancelAfterRedeem(address user, address merchant, uint256 amount, bytes32 paymentRef)
        external
        onlyRole(RELAYER_ROLE)
        nonReentrant
    {
        if (amount == 0) revert ZeroAmount();
        _consumeRef(paymentRef);
        if (!kyc.isValid(user)) revert NotKYCValid(user);

        // ERC20 기본 revert와 구분해 사용자에게 정확한 실패 사유를 전달하기 위한
        // 의도적 중복 검사.
        uint256 have = krw.balanceOf(merchant);
        if (have < amount) revert InsufficientMerchantFunds(merchant, amount, have);

        krw.safeTransferFrom(merchant, address(this), amount);
        lct.mint(user, amount);

        emit CancelledAfterRedeem(user, merchant, amount, paymentRef);
    }

    // ------------------------------------------------------------------
    // 조회 / 설정
    // ------------------------------------------------------------------

    /// @notice I1 게이지용. 담보와 발행량은 항상 같아야 한다.
    function collateral() external view returns (uint256) {
        return krw.balanceOf(address(this));
    }

    function issued() external view returns (uint256) {
        return lct.totalSupply();
    }

    /// @notice 충전 금액 분해 미리보기 (프론트 "9만원 내고 10만원" 표시용)
    function previewCharge(uint256 gross)
        external
        view
        returns (uint256 payerAmount, uint256 subsidyAmount)
    {
        subsidyAmount = (gross * discountRateBps) / BPS_DENOMINATOR;
        payerAmount = gross - subsidyAmount;
    }

    function setDiscountRate(uint16 bps) external onlyRole(OPERATOR_ROLE) {
        if (bps >= BPS_DENOMINATOR) revert InvalidDiscountRate(bps);
        discountRateBps = bps;
        emit DiscountRateSet(bps);
    }

    function setLinkedPayer(address govWallet, address payer) external onlyRole(OPERATOR_ROLE) {
        linkedPayer[govWallet] = payer;
        emit LinkedPayerSet(govWallet, payer);
    }

    function _consumeRef(bytes32 ref) internal {
        if (usedRef[ref]) revert RefAlreadyUsed(ref);
        usedRef[ref] = true;
    }
}
