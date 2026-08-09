// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {ERC20Permit} from "@openzeppelin/contracts/token/ERC20/extensions/ERC20Permit.sol";
import {AccessControl} from "@openzeppelin/contracts/access/AccessControl.sol";

/// @title KRWMock — 원화 스테이블코인 목업 (1코인 = 1원, 소수점 0자리)
/// @notice mint()는 은행 입금(온램프)을 대신하는 목업이다.
///         ERC20Permit이 필수다 — 데브넷 시퀀서 허용 목록 제약으로 지갑이 직접
///         approve 트랜잭션을 제출할 수 없기 때문에, 백엔드가 서명하고 릴레이어가
///         제출하는 permit 경로만 사용 가능하다. (spec D1/D2)
/// @dev 정책 훅 없음 — mKRW는 담보 자산이며 접근 제어 대상이 아니다.
contract KRWMock is ERC20, ERC20Permit, AccessControl {
    bytes32 public constant OPERATOR_ROLE = keccak256("OPERATOR_ROLE");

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

    /// @notice demo:reset의 잔액 회수용. 목업 토큰이므로 운영자가 소각할 수 있다.
    function burnFrom(address from, uint256 amount) external onlyRole(OPERATOR_ROLE) {
        _burn(from, amount);
    }
}
