// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {KRWMock} from "../src/KRWMock.sol";
import {KYCRegistry} from "../src/KYCRegistry.sol";
import {MerchantRegistry} from "../src/MerchantRegistry.sol";
import {LocalCurrencyToken} from "../src/LocalCurrencyToken.sol";
import {SubsidyTreasury} from "../src/SubsidyTreasury.sol";
import {ChakExchange} from "../src/ChakExchange.sol";
import {IKYCRegistry, IMerchantRegistry, ILCT} from "../src/interfaces/IRegistries.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";

/// @dev Shared deployment fixture. Order and wiring mirror script/Deploy.s.sol.
abstract contract BaseTest is Test {
    KRWMock internal krw;
    KYCRegistry internal kycRegistry;
    MerchantRegistry internal merchantRegistry;
    LocalCurrencyToken internal lct;
    SubsidyTreasury internal treasury;
    ChakExchange internal exchange;

    address internal admin = makeAddr("admin");
    address internal operator = makeAddr("operator");
    address internal relayer = makeAddr("relayer");
    address internal auditor = makeAddr("auditor");

    // user 1
    address internal uPersonal = makeAddr("user1.personal");
    address internal uGov = makeAddr("user1.gov");
    // user 2
    address internal u2Personal = makeAddr("user2.personal");
    address internal u2Gov = makeAddr("user2.gov");
    // merchant 1
    address internal mGov = makeAddr("merchant1.gov");
    address internal mPersonal = makeAddr("merchant1.personal");
    // merchant 2
    address internal m2Gov = makeAddr("merchant2.gov");

    // Privacy Boost pool (a plain address in tests)
    address internal pool = makeAddr("privacyPool");
    address internal privacyRelayer = makeAddr("privacyRelayer");

    // Addresses outside the policy
    address internal outsider = makeAddr("outsider");
    address internal fakeDex = makeAddr("fakeDex");

    uint16 internal constant REGION = 11110;
    uint16 internal constant BIZ_GROCERY = 5100;
    uint16 internal constant DISCOUNT_BPS = 1000; // 10%

    uint64 internal constant ONE_YEAR = 365 days;

    function setUp() public virtual {
        vm.warp(1_785_000_000); // pinned near the measured devnet timestamp

        krw = new KRWMock(admin, operator);
        kycRegistry = new KYCRegistry(admin, operator);
        merchantRegistry = new MerchantRegistry(admin, operator);
        lct = new LocalCurrencyToken(
            admin, operator, IKYCRegistry(address(kycRegistry)), IMerchantRegistry(address(merchantRegistry))
        );
        treasury = new SubsidyTreasury(admin, operator, IERC20(address(krw)));
        exchange = new ChakExchange(
            admin,
            operator,
            IERC20(address(krw)),
            ILCT(address(lct)),
            treasury,
            IKYCRegistry(address(kycRegistry)),
            IMerchantRegistry(address(merchantRegistry)),
            DISCOUNT_BPS
        );

        // Wiring
        vm.startPrank(admin);
        lct.setExchange(address(exchange));
        lct.setPrivacyPool(pool);
        lct.setPrivacyRelayer(privacyRelayer);
        lct.setAuditor(auditor);
        treasury.setExchange(address(exchange));
        krw.setCollateralPolicy(address(exchange), address(treasury));
        exchange.grantRole(exchange.RELAYER_ROLE(), relayer);
        vm.stopPrank();

        // Registry entries + linkedPayer
        vm.startPrank(operator);
        kycRegistry.setKYC(uGov, uint64(block.timestamp) + ONE_YEAR);
        kycRegistry.setKYC(u2Gov, uint64(block.timestamp) + ONE_YEAR);
        merchantRegistry.register(mGov, REGION, BIZ_GROCERY);
        merchantRegistry.register(m2Gov, REGION, BIZ_GROCERY);
        exchange.setLinkedPayer(uGov, uPersonal);
        exchange.setLinkedPayer(u2Gov, u2Personal);

        // On-ramp mock + budget funding
        krw.mint(uPersonal, 1_000_000);
        krw.mint(u2Personal, 1_000_000);
        krw.mint(operator, 10_000_000);
        krw.approve(address(treasury), type(uint256).max);
        treasury.fund(10_000_000);
        vm.stopPrank();

        // Tests approve directly instead of using permit; same on-chain effect
        vm.prank(uPersonal);
        krw.approve(address(exchange), type(uint256).max);
        vm.prank(u2Personal);
        krw.approve(address(exchange), type(uint256).max);
        vm.prank(mGov);
        krw.approve(address(exchange), type(uint256).max);
        vm.prank(m2Gov);
        krw.approve(address(exchange), type(uint256).max);
    }

    // ---- helpers ----------------------------------------------------

    function ref(string memory s) internal pure returns (bytes32) {
        return keccak256(abi.encodePacked(s));
    }

    function doCharge(address personal, address gov, uint256 gross, string memory tag) internal {
        vm.prank(relayer);
        exchange.charge(personal, gov, gross, ref(tag));
    }

    /// @dev Payment = a shielded transfer inside the pool. Simulated with a plain
    ///      transfer, exactly as the mock adapter does.
    function doPayment(address userGov, address merchantGov, uint256 amount) internal {
        vm.prank(userGov);
        lct.transfer(merchantGov, amount);
    }

    function doRedeem(address merchantGov, uint256 amount, string memory tag) internal {
        vm.prank(relayer);
        exchange.redeem(merchantGov, amount, ref(tag));
    }

    /// @dev I1: collateral == issued supply
    function assertCollateralInvariant() internal view {
        assertEq(krw.balanceOf(address(exchange)), lct.totalSupply(), "I1: collateral != totalSupply");
    }
}
