// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {AccessControl} from "@openzeppelin/contracts/access/AccessControl.sol";
import {IMerchantRegistry} from "./interfaces/IRegistries.sol";

/// @title MerchantRegistry — merchant registry (region/business codes, status)
/// @notice regionCode/businessCode are recorded and read but not enforced in the transfer
///         hook: a single-region PoC never produces a cross-region transfer, and the
///         "only this region, only these merchants" requirement is already met by the
///         isActive gate. They reserve the place where the hook gains a condition on
///         multi-region rollout.
contract MerchantRegistry is AccessControl, IMerchantRegistry {
    bytes32 public constant OPERATOR_ROLE = keccak256("OPERATOR_ROLE");

    enum Status {
        None,
        Active,
        Suspended,
        Terminated
    }

    struct Merchant {
        uint16 regionCode;
        uint16 businessCode;
        Status status;
        uint64 registeredAt;
    }

    mapping(address => Merchant) public merchants;

    event MerchantRegistered(address indexed account, uint16 regionCode, uint16 businessCode);
    event MerchantStatusChanged(address indexed account, Status status);

    error ZeroAddress();
    error AlreadyRegistered(address account);
    error NotRegistered(address account);

    constructor(address admin, address operator) {
        _grantRole(DEFAULT_ADMIN_ROLE, admin);
        _grantRole(OPERATOR_ROLE, operator);
    }

    function register(address account, uint16 regionCode, uint16 businessCode) external onlyRole(OPERATOR_ROLE) {
        if (account == address(0)) revert ZeroAddress();
        if (merchants[account].status != Status.None) revert AlreadyRegistered(account);
        merchants[account] = Merchant({
            regionCode: regionCode,
            businessCode: businessCode,
            status: Status.Active,
            registeredAt: uint64(block.timestamp)
        });
        emit MerchantRegistered(account, regionCode, businessCode);
        emit MerchantStatusChanged(account, Status.Active);
    }

    function setStatus(address account, Status status) external onlyRole(OPERATOR_ROLE) {
        if (merchants[account].status == Status.None) revert NotRegistered(account);
        merchants[account].status = status;
        emit MerchantStatusChanged(account, status);
    }

    function isActive(address account) external view returns (bool) {
        return merchants[account].status == Status.Active;
    }

    function regionOf(address account) external view returns (uint16) {
        return merchants[account].regionCode;
    }

    function businessOf(address account) external view returns (uint16) {
        return merchants[account].businessCode;
    }
}
