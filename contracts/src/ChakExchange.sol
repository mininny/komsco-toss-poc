// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {AccessControl} from "@openzeppelin/contracts/access/AccessControl.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {IKYCRegistry, IMerchantRegistry, ILCT} from "./interfaces/IRegistries.sol";
import {SubsidyTreasury} from "./SubsidyTreasury.sol";

/// @title ChakExchange — the vault where charge, redeem and cancel happen (holds stablecoin collateral)
/// @notice Local currency is managed only through this contract, via four entry points.
///
///         Collateral invariant (I1): krw.balanceOf(this) == lct.totalSupply()
///         All four entry points move both sides by the same amount, so the equality
///         starts at 0 == 0 on deployment and holds forever.
///
///         cancelBeforeRedeem and cancelAfterRedeem are two execution paths of one
///         'cancel' request, picked by where the money currently sits — not two kinds
///         of request. Approval signatures are not verified on-chain; the backend state
///         machine confirms the merchant approval event before building and submitting
///         the transaction.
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

    /// @notice 1000 = 10% discount
    uint16 public discountRateBps;

    /// @notice Gov wallet => linked personal wallet. Blocks on-chain the case where a
    ///         backend bug debits the wrong personal wallet.
    mapping(address => address) public linkedPayer;

    /// @notice On-chain idempotency. Shared by all four entry points
    ///         (charge/redeem/cancelBefore/cancelAfter), so ref must be globally unique.
    ///         The backend uses keccak256(entity UUID).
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
    event CancelledBeforeRedeem(address indexed user, address indexed merchant, uint256 amount, bytes32 ref);
    event CancelledAfterRedeem(address indexed user, address indexed merchant, uint256 amount, bytes32 ref);
    event DiscountRateSet(uint16 bps);
    event LinkedPayerSet(address indexed govWallet, address indexed payer);

    error NotKYCValid(address account);
    error NotActiveMerchant(address account);
    error PayerNotLinked(address govWallet, address payer);
    error RefAlreadyUsed(bytes32 ref);
    error InsufficientMerchantFunds(address merchant, uint256 need, uint256 have);
    error ZeroAmount();
    error InvalidDiscountRate(uint16 bps);
    error ZeroAddress();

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
        // A zero address here is unrecoverable: the dependencies are immutable, and a
        // zero admin leaves no way to grant the admin role again.
        if (
            admin == address(0) || operator == address(0) || address(krw_) == address(0) || address(lct_) == address(0)
                || address(subsidy_) == address(0) || address(kyc_) == address(0) || address(merchants_) == address(0)
        ) {
            revert ZeroAddress();
        }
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
    // 1. Charge — payer covers (100-r)%, subsidy covers r%, mint 100% in LCT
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

        // Subsidy rounds down and the payer absorbs the remainder, so
        // payerAmount + subsidyAmount == gross always holds and I1 never leaks.
        uint256 subsidyAmount = (gross * discountRateBps) / BPS_DENOMINATOR;
        uint256 payerAmount = gross - subsidyAmount;

        krw.safeTransferFrom(payer, address(this), payerAmount);
        if (subsidyAmount > 0) subsidy.pullSubsidy(subsidyAmount);
        lct.mint(recipient, gross);

        emit Charged(payer, recipient, gross, payerAmount, subsidyAmount, ref);
    }

    // ------------------------------------------------------------------
    // 2. Redeem — registered merchants only. The only token-to-cash path,
    //    which is what blocks illicit cash-out.
    // ------------------------------------------------------------------

    function redeem(address merchant, uint256 amount, bytes32 ref) external onlyRole(RELAYER_ROLE) nonReentrant {
        if (amount == 0) revert ZeroAmount();
        _consumeRef(ref);
        if (!merchantRegistry.isActive(merchant)) revert NotActiveMerchant(merchant);

        lct.burn(merchant, amount);
        krw.safeTransfer(merchant, amount);

        emit Redeemed(merchant, amount, ref);
    }

    // ------------------------------------------------------------------
    // 3. Cancel — before redeem (S2). After merchant approval, only LCT moves back;
    //    no real funds move.
    // ------------------------------------------------------------------

    /// @dev burn+mint instead of transferFrom: same net effect, no allowance needed,
    ///      and totalSupply nets to zero so I1 is preserved.
    ///
    ///      Both parties are checked. Previously only user was validated and merchant was
    ///      burned from as given, which made merchant little more than a label — whoever
    ///      held the relayer key could name any hook-passing address (the privacy pool,
    ///      say) and move its whole balance to one user. This is the check redeem already
    ///      had, applied to the cancel paths too.
    ///
    ///      I1 does not catch this. Both paths move collateral and supply by equal
    ///      amounts, so the equality holds regardless of whose money moved.
    function cancelBeforeRedeem(address user, address merchant, uint256 amount, bytes32 paymentRef)
        external
        onlyRole(RELAYER_ROLE)
        nonReentrant
    {
        if (amount == 0) revert ZeroAmount();
        _consumeRef(paymentRef);
        if (!kyc.isValid(user)) revert NotKYCValid(user);
        if (!merchantRegistry.isActive(merchant)) revert NotActiveMerchant(merchant);

        lct.burn(merchant, amount);
        lct.mint(user, amount);

        emit CancelledBeforeRedeem(user, merchant, amount, paymentRef);
    }

    // ------------------------------------------------------------------
    // 4. Cancel — after redeem (S3). Debit the merchant's mKRW, reissue equal LCT.
    //    Reverts on shortfall — no auto-netting, no operator cover.
    // ------------------------------------------------------------------

    function cancelAfterRedeem(address user, address merchant, uint256 amount, bytes32 paymentRef)
        external
        onlyRole(RELAYER_ROLE)
        nonReentrant
    {
        if (amount == 0) revert ZeroAmount();
        _consumeRef(paymentRef);
        if (!kyc.isValid(user)) revert NotKYCValid(user);
        // Same reason as cancelBeforeRedeem. This path pulls real funds (mKRW), so
        // without the check any address's stablecoin could be dragged into the vault.
        if (!merchantRegistry.isActive(merchant)) revert NotActiveMerchant(merchant);

        // Deliberately redundant: distinguishes this from the generic ERC20 revert so
        // the user gets the exact failure reason.
        uint256 have = krw.balanceOf(merchant);
        if (have < amount) revert InsufficientMerchantFunds(merchant, amount, have);

        krw.safeTransferFrom(merchant, address(this), amount);
        lct.mint(user, amount);

        emit CancelledAfterRedeem(user, merchant, amount, paymentRef);
    }

    // ------------------------------------------------------------------
    // Views / setters
    // ------------------------------------------------------------------

    /// @notice I1 gauge. Collateral and issued supply must always be equal.
    function collateral() external view returns (uint256) {
        return krw.balanceOf(address(this));
    }

    function issued() external view returns (uint256) {
        return lct.totalSupply();
    }

    /// @notice Preview of the charge split, for the frontend "pay 90,000, get 100,000" display.
    function previewCharge(uint256 gross) external view returns (uint256 payerAmount, uint256 subsidyAmount) {
        subsidyAmount = (gross * discountRateBps) / BPS_DENOMINATOR;
        payerAmount = gross - subsidyAmount;
    }

    function setDiscountRate(uint16 bps) external onlyRole(OPERATOR_ROLE) {
        if (bps >= BPS_DENOMINATOR) revert InvalidDiscountRate(bps);
        discountRateBps = bps;
        emit DiscountRateSet(bps);
    }

    /// @notice Binds the personal wallet a gov wallet may be charged from.
    /// @dev A zero payer would make charge's link check (linkedPayer[recipient] != payer)
    ///      pass vacuously for wallets that were never linked. To unlink, re-bind to a
    ///      different address instead of calling this.
    function setLinkedPayer(address govWallet, address payer) external onlyRole(OPERATOR_ROLE) {
        if (govWallet == address(0) || payer == address(0)) revert ZeroAddress();
        linkedPayer[govWallet] = payer;
        emit LinkedPayerSet(govWallet, payer);
    }

    function _consumeRef(bytes32 ref) internal {
        if (usedRef[ref]) revert RefAlreadyUsed(ref);
        usedRef[ref] = true;
    }
}
