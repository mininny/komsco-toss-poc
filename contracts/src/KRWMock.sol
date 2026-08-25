// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {ERC20Permit} from "@openzeppelin/contracts/token/ERC20/extensions/ERC20Permit.sol";
import {AccessControl} from "@openzeppelin/contracts/access/AccessControl.sol";

/// @title KRWMock — KRW stablecoin mock (1 coin = 1 KRW, 0 decimals)
/// @notice mint() stands in for a bank deposit (on-ramp).
///         ERC20Permit is required: the devnet sequencer allowlist stops wallets from
///         submitting approve transactions themselves, leaving only the permit path
///         where the backend signs and a relayer submits. (spec D1/D2)
/// @dev No policy hook — mKRW is collateral, not an access-controlled asset.
contract KRWMock is ERC20, ERC20Permit, AccessControl {
    bytes32 public constant OPERATOR_ROLE = keccak256("OPERATOR_ROLE");

    address public collateralVault;
    address public subsidyTreasury;

    error UnauthorizedCollateralDeposit(address caller);
    error CollateralPolicyAlreadySet();
    error ZeroAddress();

    constructor(address admin, address operator)
        ERC20("Mock KRW Stablecoin", "mKRW")
        ERC20Permit("Mock KRW Stablecoin")
    {
        _grantRole(DEFAULT_ADMIN_ROLE, admin);
        _grantRole(OPERATOR_ROLE, operator);
    }

    function decimals() public pure override returns (uint8) {
        return 0;
    }

    function mint(address to, uint256 amount) external onlyRole(OPERATOR_ROLE) {
        _mint(to, amount);
    }

    /// @notice Balance clawback for demo:reset. A mock token, so the operator may burn.
    function burnFrom(address from, uint256 amount) external onlyRole(OPERATOR_ROLE) {
        _burn(from, amount);
    }

    /// @notice Deposits to the Exchange collateral address are allowed only from the
    ///         charge/cancel pulls the Exchange makes or the subsidy the SubsidyTreasury
    ///         sends. A mock-only guard so an arbitrary ERC-20 donation cannot break
    ///         `collateral == LCT supply`.
    function setCollateralPolicy(address vault, address treasury) external onlyRole(DEFAULT_ADMIN_ROLE) {
        if (collateralVault != address(0)) revert CollateralPolicyAlreadySet();
        if (vault == address(0) || treasury == address(0)) revert ZeroAddress();
        collateralVault = vault;
        subsidyTreasury = treasury;
    }

    function _update(address from, address to, uint256 value) internal override {
        if (
            collateralVault != address(0) && to == collateralVault && _msgSender() != collateralVault
                && _msgSender() != subsidyTreasury
        ) {
            revert UnauthorizedCollateralDeposit(_msgSender());
        }
        super._update(from, to, value);
    }
}
