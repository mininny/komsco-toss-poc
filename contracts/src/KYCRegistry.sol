// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {AccessControl} from "@openzeppelin/contracts/access/AccessControl.sol";
import {IKYCRegistry} from "./interfaces/IRegistries.sol";

/// @title KYCRegistry — registry of identity-verified addresses
/// @notice Expiry lapses automatically by timestamp comparison, storing no state and
///         needing no expiry batch job.
contract KYCRegistry is AccessControl, IKYCRegistry {
    bytes32 public constant OPERATOR_ROLE = keccak256("OPERATOR_ROLE");

    /// @dev 0 = not registered
    mapping(address => uint64) public expiryOf;

    event KYCSet(address indexed account, uint64 expiry);
    event KYCRevoked(address indexed account);

    error ZeroAddress();
    error ExpiryInPast(uint64 expiry, uint256 now_);

    constructor(address admin, address operator) {
        _grantRole(DEFAULT_ADMIN_ROLE, admin);
        _grantRole(OPERATOR_ROLE, operator);
    }

    function setKYC(address account, uint64 expiry) external onlyRole(OPERATOR_ROLE) {
        if (account == address(0)) revert ZeroAddress();
        if (expiry <= block.timestamp) revert ExpiryInPast(expiry, block.timestamp);
        expiryOf[account] = expiry;
        emit KYCSet(account, expiry);
    }

    /// @notice Immediate invalidation (account suspension)
    function revoke(address account) external onlyRole(OPERATOR_ROLE) {
        expiryOf[account] = 0;
        emit KYCRevoked(account);
    }

    function isValid(address account) external view returns (bool) {
        uint64 e = expiryOf[account];
        return e != 0 && block.timestamp < e;
    }
}
