// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {ERC20Permit} from "@openzeppelin/contracts/token/ERC20/extensions/ERC20Permit.sol";
import {AccessControl} from "@openzeppelin/contracts/access/AccessControl.sol";
import {IKYCRegistry, IMerchantRegistry} from "./interfaces/IRegistries.sol";

/// @title LocalCurrencyToken (LCT) — local currency token
/// @notice Every transfer passes the policy hook (_update). Submitting a transaction
///         directly on-chain to bypass the backend is blocked all the same.
///
///         Transfers are allowed only to:
///           - KYC-valid user wallets
///           - active merchant wallets
///           - the Privacy Boost pool and its deposit relayer
///           - the Exchange (vault)
///
///         Unshielding from the pool is an ordinary transfer and hits the same hook,
///         so hiding inside the pool is no way out of the policy.
contract LocalCurrencyToken is ERC20, ERC20Permit, AccessControl {
    bytes32 public constant EXCHANGE_ROLE = keccak256("EXCHANGE_ROLE");
    bytes32 public constant OPERATOR_ROLE = keccak256("OPERATOR_ROLE");

    IKYCRegistry public immutable kyc;
    IMerchantRegistry public immutable merchantRegistry;

    address public exchange;
    address public privacyPool;
    address public privacyRelayer;
    address public auditor;

    mapping(address => bool) public frozen;
    bool public paused;

    /// @dev Hook bypass flag, set only during forceTransfer.
    bool private _forcing;

    error TransferNotAllowed(address account);
    error AccountFrozen(address account);
    error TokenPaused();
    error ZeroAddress();
    error RecoverySourceNotFrozen(address account);
    error InvalidRecoveryDestination(address account);
    error NotConfiguredAuditor(address account);

    event Frozen(address indexed account);
    event Unfrozen(address indexed account);
    event PausedSet(bool paused);
    event ExchangeSet(address indexed exchange);
    event PrivacyPoolSet(address indexed privacyPool);
    event PrivacyRelayerSet(address indexed privacyRelayer);
    event AuditorSet(address indexed auditor);
    event AuditReadLogged(
        address indexed auditor, address indexed target, uint64 rangeFrom, uint64 rangeTo, bytes32 resultDigest
    );
    event ForcedTransfer(address indexed from, address indexed to, uint256 amount, string reason);

    constructor(address admin, address operator, IKYCRegistry kyc_, IMerchantRegistry merchants_)
        ERC20("Local Currency Token", "LCT")
        ERC20Permit("Local Currency Token")
    {
        _grantRole(DEFAULT_ADMIN_ROLE, admin);
        _grantRole(OPERATOR_ROLE, operator);
        kyc = kyc_;
        merchantRegistry = merchants_;
    }

    function decimals() public pure override returns (uint8) {
        return 0;
    }

    // ------------------------------------------------------------------
    // Policy hook — the core of access control
    // ------------------------------------------------------------------

    function _update(address from, address to, uint256 value) internal override {
        if (_forcing) {
            super._update(from, to, value);
            return;
        }
        if (paused) revert TokenPaused();
        if (from != address(0)) _checkParty(from); // from == 0 on mint
        if (to != address(0)) _checkParty(to); // to == 0 on burn
        super._update(from, to, value);
    }

    function _checkParty(address account) internal view {
        if (frozen[account]) revert AccountFrozen(account);
        if (account == exchange || account == privacyPool || account == privacyRelayer) return;
        if (kyc.isValid(account)) return;
        if (merchantRegistry.isActive(account)) return;
        revert TransferNotAllowed(account);
    }

    /// @notice Preflight for the hook, so backend and frontend can catch failures early.
    function canTransfer(address from, address to) external view returns (bool) {
        if (paused) return false;
        if (from != address(0) && !_partyOk(from)) return false;
        if (to != address(0) && !_partyOk(to)) return false;
        return true;
    }

    function _partyOk(address account) internal view returns (bool) {
        if (frozen[account]) return false;
        if (account == exchange || account == privacyPool || account == privacyRelayer) return true;
        return kyc.isValid(account) || merchantRegistry.isActive(account);
    }

    // ------------------------------------------------------------------
    // Exchange only — no allowance needed
    // ------------------------------------------------------------------

    function mint(address to, uint256 amount) external onlyRole(EXCHANGE_ROLE) {
        _mint(to, amount);
    }

    function burn(address from, uint256 amount) external onlyRole(EXCHANGE_ROLE) {
        _burn(from, amount);
    }

    // ------------------------------------------------------------------
    // OPERATOR
    // ------------------------------------------------------------------

    function freeze(address account) external onlyRole(OPERATOR_ROLE) {
        frozen[account] = true;
        emit Frozen(account);
    }

    function unfreeze(address account) external onlyRole(OPERATOR_ROLE) {
        frozen[account] = false;
        emit Unfrozen(account);
    }

    function pause(bool p) external onlyRole(OPERATOR_ROLE) {
        paused = p;
        emit PausedSet(p);
    }

    /// @notice Audit-read trail for the mock privacy profile; PB's AuditGateway plays
    ///         this role in the real PB profile. Must be submitted by the auditor EOA.
    function logAuditRead(address target, uint64 rangeFrom, uint64 rangeTo, bytes32 resultDigest) external {
        if (msg.sender != auditor) revert NotConfiguredAuditor(msg.sender);
        emit AuditReadLogged(msg.sender, target, rangeFrom, rangeTo, resultDigest);
    }

    /// @notice Forced recovery of misused funds. The source must be frozen first and the
    ///         destination must be policy-allowed, so even this operator power cannot
    ///         send LCT to a personal wallet and break I2.
    function forceTransfer(address from, address to, uint256 amount, string calldata reason)
        external
        onlyRole(OPERATOR_ROLE)
    {
        if (!frozen[from]) revert RecoverySourceNotFrozen(from);
        if (!_partyOk(to)) revert InvalidRecoveryDestination(to);
        _forcing = true;
        _update(from, to, amount);
        _forcing = false;
        emit ForcedTransfer(from, to, amount, reason);
    }

    // ------------------------------------------------------------------
    // Wiring (Owner)
    // ------------------------------------------------------------------

    function setExchange(address exchange_) external onlyRole(DEFAULT_ADMIN_ROLE) {
        if (exchange_ == address(0)) revert ZeroAddress();
        if (exchange != address(0)) _revokeRole(EXCHANGE_ROLE, exchange);
        exchange = exchange_;
        _grantRole(EXCHANGE_ROLE, exchange_);
        emit ExchangeSet(exchange_);
    }

    function setPrivacyPool(address pool) external onlyRole(DEFAULT_ADMIN_ROLE) {
        if (pool == address(0)) revert ZeroAddress();
        privacyPool = pool;
        emit PrivacyPoolSet(pool);
    }

    function setPrivacyRelayer(address relayer) external onlyRole(DEFAULT_ADMIN_ROLE) {
        if (relayer == address(0)) revert ZeroAddress();
        privacyRelayer = relayer;
        emit PrivacyRelayerSet(relayer);
    }

    function setAuditor(address auditor_) external onlyRole(DEFAULT_ADMIN_ROLE) {
        if (auditor_ == address(0)) revert ZeroAddress();
        auditor = auditor_;
        emit AuditorSet(auditor_);
    }
}
