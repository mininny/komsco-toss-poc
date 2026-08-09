// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {AccessControl} from "@openzeppelin/contracts/access/AccessControl.sol";
import {IMerchantRegistry} from "./interfaces/IRegistries.sol";

/// @title MerchantRegistry — 가맹점 명부 (지역·업종 코드, 상태)
/// @notice PoC에서 regionCode/businessCode는 기록·조회만 하고 전송 훅에서 강제하지 않는다.
///         단일 지역 PoC라 지역 간 전송 케이스가 발생하지 않기 때문이며,
///         "특정 지역·특정 가맹점만 사용" 요건은 isActive 게이트로 이미 충족된다.
///         다지역 확장 시 훅에 조건을 추가할 자리를 예약해 둔 것이다.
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

    function register(address account, uint16 regionCode, uint16 businessCode)
        external
        onlyRole(OPERATOR_ROLE)
    {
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
