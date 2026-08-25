// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {AccessControl} from "@openzeppelin/contracts/access/AccessControl.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";

/// @title SubsidyTreasury — municipal discount subsidy budget
/// @notice charge reverts once the budget is exhausted. That is the intended failure,
///         and it matches today's "sales suspended" behaviour.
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

    /// @notice Funds the discount subsidy budget, pulling from the caller's wallet
    ///         (permit or approve first).
    function fund(uint256 amount) external onlyRole(OPERATOR_ROLE) {
        krw.safeTransferFrom(msg.sender, address(this), amount);
        emit Funded(msg.sender, amount, krw.balanceOf(address(this)));
    }

    /// @notice Callable only by the Exchange, only inside a charge transaction
    function pullSubsidy(uint256 amount) external {
        if (msg.sender != exchange) revert OnlyExchange(msg.sender);
        uint256 bal = krw.balanceOf(address(this));
        if (bal < amount) revert InsufficientBudget(amount, bal);
        krw.safeTransfer(exchange, amount);
        emit SubsidyPulled(amount, bal - amount);
    }

    /// @notice Budget clawback for demo:reset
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
