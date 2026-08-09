// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {ERC20Permit} from "@openzeppelin/contracts/token/ERC20/extensions/ERC20Permit.sol";
import {AccessControl} from "@openzeppelin/contracts/access/AccessControl.sol";
import {IKYCRegistry, IMerchantRegistry} from "./interfaces/IRegistries.sol";

/// @title LocalCurrencyToken (LCT) — 지역화폐 토큰
/// @notice 모든 전송이 정책 훅(_update)을 통과한다. 백엔드를 우회해 체인에 직접
///         트랜잭션을 제출해도 정책에 의해 막힌다.
///
///         전송이 허용되는 대상:
///           - KYC 유효 사용자 지갑
///           - 활성 가맹점 지갑
///           - Privacy Boost 풀
///           - Exchange (금고)
///
///         풀에서 나오는 출금(unshield)도 일반 전송이라 이 훅을 통과해야 하므로,
///         풀 안으로 숨어도 정책 밖으로는 빠져나갈 수 없다.
contract LocalCurrencyToken is ERC20, ERC20Permit, AccessControl {
    bytes32 public constant EXCHANGE_ROLE = keccak256("EXCHANGE_ROLE");
    bytes32 public constant OPERATOR_ROLE = keccak256("OPERATOR_ROLE");

    IKYCRegistry public immutable kyc;
    IMerchantRegistry public immutable merchantRegistry;

    address public exchange;
    address public privacyPool;

    mapping(address => bool) public frozen;
    bool public paused;

    /// @dev forceTransfer 중 훅 우회 플래그
    bool private _forcing;

    error TransferNotAllowed(address account);
    error AccountFrozen(address account);
    error TokenPaused();
    error ZeroAddress();

    event Frozen(address indexed account);
    event Unfrozen(address indexed account);
    event PausedSet(bool paused);
    event ExchangeSet(address indexed exchange);
    event PrivacyPoolSet(address indexed privacyPool);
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
    // 정책 훅 — 접근 제어의 핵심
    // ------------------------------------------------------------------

    function _update(address from, address to, uint256 value) internal override {
        if (_forcing) {
            super._update(from, to, value);
            return;
        }
        if (paused) revert TokenPaused();
        if (from != address(0)) _checkParty(from); // mint 시 from == 0
        if (to != address(0)) _checkParty(to); //  burn 시 to   == 0
        super._update(from, to, value);
    }

    function _checkParty(address account) internal view {
        if (frozen[account]) revert AccountFrozen(account);
        if (account == exchange || account == privacyPool) return;
        if (kyc.isValid(account)) return;
        if (merchantRegistry.isActive(account)) return;
        revert TransferNotAllowed(account);
    }

    /// @notice 훅 통과 여부 사전 조회 (백엔드·프론트에서 실패를 미리 감지)
    function canTransfer(address from, address to) external view returns (bool) {
        if (paused) return false;
        if (from != address(0) && !_partyOk(from)) return false;
        if (to != address(0) && !_partyOk(to)) return false;
        return true;
    }

    function _partyOk(address account) internal view returns (bool) {
        if (frozen[account]) return false;
        if (account == exchange || account == privacyPool) return true;
        return kyc.isValid(account) || merchantRegistry.isActive(account);
    }

    // ------------------------------------------------------------------
    // Exchange 전용 — allowance 불필요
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

    /// @notice 부정 사용 강제 회수. 훅을 우회하므로 freeze된 계정에서도 회수 가능하고,
    ///         회수 대상 주소가 명부에 없어도 동작한다. freeze 후 회수라는 순서상 필수.
    function forceTransfer(address from, address to, uint256 amount, string calldata reason)
        external
        onlyRole(OPERATOR_ROLE)
    {
        _forcing = true;
        _update(from, to, amount);
        _forcing = false;
        emit ForcedTransfer(from, to, amount, reason);
    }

    // ------------------------------------------------------------------
    // 배선 (Owner)
    // ------------------------------------------------------------------

    function setExchange(address exchange_) external onlyRole(DEFAULT_ADMIN_ROLE) {
        if (exchange_ == address(0)) revert ZeroAddress();
        exchange = exchange_;
        _grantRole(EXCHANGE_ROLE, exchange_);
        emit ExchangeSet(exchange_);
    }

    function setPrivacyPool(address pool) external onlyRole(DEFAULT_ADMIN_ROLE) {
        if (pool == address(0)) revert ZeroAddress();
        privacyPool = pool;
        emit PrivacyPoolSet(pool);
    }
}
