// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

interface IKYCRegistry {
    function isValid(address account) external view returns (bool);
    function expiryOf(address account) external view returns (uint64);
}

interface IMerchantRegistry {
    function isActive(address account) external view returns (bool);
    function regionOf(address account) external view returns (uint16);
    function businessOf(address account) external view returns (uint16);
}

interface ILCT {
    function mint(address to, uint256 amount) external;
    function burn(address from, uint256 amount) external;
    function totalSupply() external view returns (uint256);
    function balanceOf(address account) external view returns (uint256);
}
