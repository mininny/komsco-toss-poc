// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {AccessControl} from "@openzeppelin/contracts/access/AccessControl.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";

/// @title SubsidyTreasury — 지자체 할인 보전 예산 금고
/// @notice 예산 소진 시 charge가 revert된다. 이것이 현행의 "판매 중단"과 동일한
///         동작이며, 의도된 실패다.
contract SubsidyTreasury is AccessControl {
    using SafeERC20 for IERC20;

    bytes32 public constant OPERATOR_ROLE = keccak256("OPERATOR_ROLE");

    IERC20 public immutable krw;
    address public exchange;

    event Funded(address indexed from, uint256 amount, uint256 balance);
    event SubsidyPulled(uint256 amount, uint256 remaining);
    event ExchangeSet(address indexed exchange);
    event Withdrawn(address indexed to, uint256 amount);

    error OnlyExchange(address caller);
    error InsufficientBudget(uint256 requested, uint256 available);
    error ZeroAddress();

    constructor(address admin, address operator, IERC20 krw_) {
        _grantRole(DEFAULT_ADMIN_ROLE, admin);
        _grantRole(OPERATOR_ROLE, operator);
        krw = krw_;
    }

    /// @notice 지자체 할인 보전 예산 편성. 호출자 지갑에서 pull (permit 또는 approve 선행)
    function fund(uint256 amount) external onlyRole(OPERATOR_ROLE) {
        krw.safeTransferFrom(msg.sender, address(this), amount);
        emit Funded(msg.sender, amount, krw.balanceOf(address(this)));
    }

    /// @notice Exchange만, charge 트랜잭션 안에서만 호출 가능
    function pullSubsidy(uint256 amount) external {
        if (msg.sender != exchange) revert OnlyExchange(msg.sender);
        uint256 bal = krw.balanceOf(address(this));
        if (bal < amount) revert InsufficientBudget(amount, bal);
        krw.safeTransfer(exchange, amount);
        emit SubsidyPulled(amount, bal - amount);
    }

    /// @notice demo:reset 용 예산 회수
    function withdraw(address to, uint256 amount) external onlyRole(OPERATOR_ROLE) {
        krw.safeTransfer(to, amount);
        emit Withdrawn(to, amount);
    }

    function available() external view returns (uint256) {
        return krw.balanceOf(address(this));
    }

    function setExchange(address exchange_) external onlyRole(DEFAULT_ADMIN_ROLE) {
        if (exchange_ == address(0)) revert ZeroAddress();
        exchange = exchange_;
        emit ExchangeSet(exchange_);
    }
}
