// SPDX-License-Identifier: MIT
pragma solidity 0.8.39;

import {Test} from "forge-std/Test.sol";
import {MockUSDC} from "../src/MockUSDC.sol";
import {AllowanceVault} from "../src/AllowanceVault.sol";

/// @notice Token that tries to reenter the vault mid-transfer.
contract ReentrantToken {
    AllowanceVault public vault;
    address public agent;
    bool public reentryAttempted;
    bool public reentryBlocked;
    mapping(address => uint256) public balanceOf;

    function setVault(AllowanceVault vault_, address agent_) external {
        vault = vault_;
        agent = agent_;
    }

    function mint(address to, uint256 value) external {
        balanceOf[to] += value;
    }

    function approve(address, uint256) external pure returns (bool) {
        return true;
    }

    function transferFrom(address from, address to, uint256 value) external returns (bool) {
        balanceOf[from] -= value;
        balanceOf[to] += value;
        return true;
    }

    function transfer(address to, uint256 value) external returns (bool) {
        _tryReenter();
        balanceOf[msg.sender] -= value;
        balanceOf[to] += value;
        return true;
    }

    function transferWithAuthorization(address from, address to, uint256 value, uint256, uint256, bytes32, bytes calldata)
        external
    {
        _tryReenter();
        balanceOf[from] -= value;
        balanceOf[to] += value;
    }

    function _tryReenter() internal {
        if (address(vault) == address(0) || reentryAttempted) return;
        reentryAttempted = true;
        try vault.deposit(agent, 1) {
            reentryBlocked = false;
        } catch {
            reentryBlocked = true;
        }
    }
}

contract AllowanceVaultTest is Test {
    MockUSDC internal usdc;
    AllowanceVault internal vault;
    address internal operator = makeAddr("operator");
    address internal agent;
    uint256 internal agentKey;
    address internal seller = makeAddr("seller");
    address internal otherSeller = makeAddr("otherSeller");
    address internal stranger = makeAddr("stranger");

    function setUp() public {
        vm.warp(1_700_000_000);
        usdc = new MockUSDC();
        vault = new AllowanceVault(address(usdc), operator);
        (agent, agentKey) = makeAddrAndKey("agent");
        usdc.mint(agent, 1_000_000_000);
        usdc.mint(address(this), 1_000_000_000);
        vault.configureAgent(agent, 1_000_000, 5_000_000, 20_000_000); // $1/$5/$20
        vault.setSellerAllowed(agent, seller, true);
        usdc.approve(address(vault), type(uint256).max);
        vault.deposit(agent, 100_000_000); // $100 escrow float
    }

    function _exactSig(address to, uint256 value, bytes32 nonce) internal view returns (bytes memory) {
        bytes32 structHash = keccak256(
            abi.encode(
                keccak256(
                    "TransferWithAuthorization(address from,address to,uint256 value,uint256 validAfter,uint256 validBefore,bytes32 nonce)"
                ),
                agent,
                to,
                value,
                uint256(0),
                block.timestamp + 3600,
                nonce
            )
        );
        bytes32 digest = keccak256(abi.encodePacked("\x19\x01", usdc.DOMAIN_SEPARATOR(), structHash));
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(agentKey, digest);
        return abi.encodePacked(r, s, v);
    }

    function _settleExact(uint256 value, bytes32 nonce) internal {
        vault.settleExact(agent, seller, value, 0, block.timestamp + 3600, nonce, _exactSig(seller, value, nonce));
    }

    function _voucherSig(uint256 escrowId, uint64 sequence, uint256 cumulative, uint256 validBefore)
        internal
        view
        returns (bytes memory)
    {
        bytes32 digest = vault.hashVoucher(agent, seller, escrowId, sequence, cumulative, validBefore);
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(agentKey, digest);
        return abi.encodePacked(r, s, v);
    }

    function _openEscrow(uint256 maxAmount) internal returns (uint256 escrowId, uint256 validBefore) {
        validBefore = block.timestamp + 3600;
        vm.prank(agent);
        escrowId = vault.openEscrow(agent, seller, maxAmount, validBefore);
    }

    // ---------------------------------------------------------------- exact
    function testSettleExactHappyPath() public {
        _settleExact(2000, keccak256("a"));
        assertEq(usdc.balanceOf(seller), 2000);
        (,,,,, uint256 spentHour, uint256 spentDay) = vault.agentState(agent);
        assertEq(spentHour, 2000);
        assertEq(spentDay, 2000);
    }

    function testSettleExactSellerNotAllowedAndDenied() public {
        bytes32 nonce = keccak256("b");
        bytes memory sigB = _exactSig(otherSeller, 100, nonce);
        vm.expectRevert(abi.encodeWithSelector(AllowanceVault.SellerNotAllowed.selector, agent, otherSeller));
        vault.settleExact(agent, otherSeller, 100, 0, block.timestamp + 3600, nonce, sigB);

        vault.setSellerDenied(agent, seller, true); // deny wins over allow
        bytes memory sigC = _exactSig(seller, 100, keccak256("c"));
        vm.expectRevert(abi.encodeWithSelector(AllowanceVault.SellerDeniedError.selector, agent, seller));
        vault.settleExact(agent, seller, 100, 0, block.timestamp + 3600, keccak256("c"), sigC);
    }

    function testFrozenBlocksExactAndVoucherAndWithdraw() public {
        (uint256 escrowId, uint256 validBefore) = _openEscrow(10_000);
        vm.prank(operator);
        vault.freezeAgent(agent);
        assertTrue(vault.isFrozen(agent));

        bytes memory sigD = _exactSig(seller, 100, keccak256("d"));
        vm.expectRevert(abi.encodeWithSelector(AllowanceVault.AgentFrozenError.selector, agent));
        vault.settleExact(agent, seller, 100, 0, block.timestamp + 3600, keccak256("d"), sigD);

        bytes memory sigV = _voucherSig(escrowId, 1, 100, validBefore);
        vm.expectRevert(abi.encodeWithSelector(AllowanceVault.AgentFrozenError.selector, agent));
        vault.settleVoucher(escrowId, 1, 100, validBefore, sigV);

        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(AllowanceVault.AgentFrozenError.selector, agent));
        vault.withdraw(agent, 100);

        // Operator can still withdraw to the agent while frozen.
        uint256 before = usdc.balanceOf(agent);
        vm.prank(operator);
        vault.withdraw(agent, 100);
        assertEq(usdc.balanceOf(agent), before + 100);

        vm.prank(operator);
        vault.unfreezeAgent(agent);
        _settleExact(100, keccak256("e"));
        assertEq(usdc.balanceOf(seller), 100);
    }

    function testCapEnforcementPerTxHourlyDailyAndWindowReset() public {
        bytes memory sigF = _exactSig(seller, 1_000_001, keccak256("f"));
        vm.expectRevert(abi.encodeWithSelector(AllowanceVault.PerTxCapExceeded.selector, 1_000_001, 1_000_000));
        vault.settleExact(agent, seller, 1_000_001, 0, block.timestamp + 3600, keccak256("f"), sigF);

        for (uint256 i = 0; i < 5; i++) {
            _settleExact(1_000_000, keccak256(abi.encode("h", i)));
        }
        // Hourly $5 exhausted.
        bytes memory sigH = _exactSig(seller, 1, keccak256("h-over"));
        vm.expectRevert();
        vault.settleExact(agent, seller, 1, 0, block.timestamp + 3600, keccak256("h-over"), sigH);

        vm.warp(block.timestamp + 1 hours + 1);
        _settleExact(1_000_000, keccak256("h2")); // hourly reset, daily now $6

        // Fill daily to $20: 14 more $1 settlements across hourly windows.
        for (uint256 i = 0; i < 14; i++) {
            if (i > 0 && i % 4 == 0) vm.warp(block.timestamp + 1 hours + 1);
            _settleExact(1_000_000, keccak256(abi.encode("d", i)));
        }
        vm.warp(block.timestamp + 1 hours + 1); // fresh hour, daily still full
        bytes memory sigDOver = _exactSig(seller, 1_000_000, keccak256("d-over"));
        vm.expectRevert(
            abi.encodeWithSelector(AllowanceVault.DailyCapExceeded.selector, 21_000_000, 20_000_000)
        );
        vault.settleExact(agent, seller, 1_000_000, 0, block.timestamp + 3600, keccak256("d-over"), sigDOver);

        vm.warp(block.timestamp + 1 days + 1);
        _settleExact(1_000_000, keccak256("d2")); // daily reset
    }

    function testTrustTierCapCannotExceedCeiling() public {
        vm.prank(operator);
        vault.setTrustTierCap(agent, 500_000, 2_000_000, 10_000_000); // tighten ok
        (, uint256 perTx,,,,,) = vault.agentState(agent);
        assertEq(perTx, 500_000);

        vm.prank(operator);
        vm.expectRevert(abi.encodeWithSelector(AllowanceVault.CapExceedsCeiling.selector, 1_000_001, 1_000_000));
        vault.setTrustTierCap(agent, 1_000_001, 2_000_000, 10_000_000);

        vm.prank(operator);
        vm.expectRevert(abi.encodeWithSelector(AllowanceVault.CapExceedsCeiling.selector, 20_000_001, 20_000_000));
        vault.setTrustTierCap(agent, 500_000, 2_000_000, 20_000_001);

        // Non-operator cannot set trust caps; owner uses configureAgent.
        vm.expectRevert(abi.encodeWithSelector(AllowanceVault.NotOperator.selector, address(this)));
        vault.setTrustTierCap(agent, 1, 1, 1);
    }

    // ----------------------------------------------------------------- upto
    function testVoucherFlowPaysDeltaOnly() public {
        (uint256 escrowId, uint256 validBefore) = _openEscrow(10_000);
        (uint256 bal,,,,,,) = vault.agentState(agent);
        assertEq(bal, 100_000_000 - 10_000);

        vault.settleVoucher(escrowId, 1, 3_000, validBefore, _voucherSig(escrowId, 1, 3_000, validBefore));
        assertEq(usdc.balanceOf(seller), 3_000);
        vault.settleVoucher(escrowId, 2, 10_000, validBefore, _voucherSig(escrowId, 2, 10_000, validBefore));
        assertEq(usdc.balanceOf(seller), 10_000);

        (,, uint256 maxAmount, uint256 settled, uint64 seq,, bool closed) = vault.escrowState(escrowId);
        assertEq(maxAmount, 10_000);
        assertEq(settled, 10_000);
        assertEq(seq, 2);
        assertFalse(closed);
    }

    function testVoucherSequenceSkipAndReplayRevert() public {
        (uint256 escrowId, uint256 validBefore) = _openEscrow(10_000);
        bytes memory sigSkip = _voucherSig(escrowId, 2, 100, validBefore);
        vm.expectRevert(abi.encodeWithSelector(AllowanceVault.InvalidSequence.selector, uint64(1), uint64(2)));
        vault.settleVoucher(escrowId, 2, 100, validBefore, sigSkip);

        bytes memory sig = _voucherSig(escrowId, 1, 100, validBefore);
        vault.settleVoucher(escrowId, 1, 100, validBefore, sig);
        vm.expectRevert(abi.encodeWithSelector(AllowanceVault.InvalidSequence.selector, uint64(2), uint64(1)));
        vault.settleVoucher(escrowId, 1, 100, validBefore, sig); // replay
    }

    function testVoucherOverClaimAndNonIncreasingRevert() public {
        (uint256 escrowId, uint256 validBefore) = _openEscrow(10_000);
        bytes memory sigOver = _voucherSig(escrowId, 1, 10_001, validBefore);
        vm.expectRevert(abi.encodeWithSelector(AllowanceVault.CumulativeExceedsMax.selector, 10_001, 10_000));
        vault.settleVoucher(escrowId, 1, 10_001, validBefore, sigOver);

        vault.settleVoucher(escrowId, 1, 5_000, validBefore, _voucherSig(escrowId, 1, 5_000, validBefore));
        bytes memory sigFlat = _voucherSig(escrowId, 2, 5_000, validBefore);
        vm.expectRevert(abi.encodeWithSelector(AllowanceVault.CumulativeNotIncreasing.selector, 5_000, 5_000));
        vault.settleVoucher(escrowId, 2, 5_000, validBefore, sigFlat);
    }

    function testVoucherFrontRunThirdPartyPaysSellerOnly() public {
        (uint256 escrowId, uint256 validBefore) = _openEscrow(10_000);
        bytes memory sig = _voucherSig(escrowId, 1, 4_000, validBefore);
        vm.prank(stranger); // front-runner submits first
        vault.settleVoucher(escrowId, 1, 4_000, validBefore, sig);
        assertEq(usdc.balanceOf(seller), 4_000);
        assertEq(usdc.balanceOf(stranger), 0);
    }

    function testVoucherWrongSignerReverts() public {
        (uint256 escrowId, uint256 validBefore) = _openEscrow(10_000);
        (, uint256 strangerKey) = makeAddrAndKey("strangerKey");
        bytes32 digest = vault.hashVoucher(agent, seller, escrowId, 1, 100, validBefore);
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(strangerKey, digest);
        vm.expectRevert(AllowanceVault.InvalidVoucherSignature.selector);
        vault.settleVoucher(escrowId, 1, 100, validBefore, abi.encodePacked(r, s, v));
    }

    function testCloseEscrowRefundsRemainder() public {
        (uint256 escrowId, uint256 validBefore) = _openEscrow(10_000);
        vault.settleVoucher(escrowId, 1, 3_000, validBefore, _voucherSig(escrowId, 1, 3_000, validBefore));

        vm.prank(stranger);
        vm.expectRevert(); // too early for a stranger
        vault.closeEscrow(escrowId);

        vm.warp(validBefore + 1);
        vm.prank(stranger); // anyone after expiry
        vault.closeEscrow(escrowId);
        (uint256 bal,,,,,,) = vault.agentState(agent);
        assertEq(bal, 100_000_000 - 3_000); // 7_000 refunded to vault balance
        (,,,,,, bool closed) = vault.escrowState(escrowId);
        assertTrue(closed);

        vm.expectRevert(abi.encodeWithSelector(AllowanceVault.EscrowAlreadyClosed.selector, escrowId));
        vault.closeEscrow(escrowId);
    }

    function testOpenEscrowInsufficientBalanceReverts() public {
        vm.prank(agent);
        vm.expectRevert();
        vault.openEscrow(agent, seller, 100_000_001, block.timestamp + 3600);
    }

    function testDepositWithdraw() public {
        uint256 before = usdc.balanceOf(agent);
        vm.prank(agent);
        vault.withdraw(agent, 1_000_000);
        assertEq(usdc.balanceOf(agent), before + 1_000_000);
        vm.prank(stranger);
        vm.expectRevert();
        vault.withdraw(agent, 1);
    }

    function testFuzzVoucherDelta(uint256 maxAmount, uint256 first, uint256 second) public {
        maxAmount = bound(maxAmount, 2, 1_000_000);
        first = bound(first, 1, maxAmount - 1);
        second = bound(second, first + 1, maxAmount);
        (uint256 escrowId, uint256 validBefore) = _openEscrow(maxAmount);
        vault.settleVoucher(escrowId, 1, first, validBefore, _voucherSig(escrowId, 1, first, validBefore));
        vault.settleVoucher(escrowId, 2, second, validBefore, _voucherSig(escrowId, 2, second, validBefore));
        assertEq(usdc.balanceOf(seller), second);
    }

    // ------------------------------------------------------------ reentrancy
    function testReentrancyBlockedViaMaliciousToken() public {
        ReentrantToken evil = new ReentrantToken();
        AllowanceVault evilVault = new AllowanceVault(address(evil), operator);
        evil.setVault(evilVault, agent);
        evilVault.configureAgent(agent, 1_000_000, 5_000_000, 20_000_000);
        evilVault.setSellerAllowed(agent, seller, true);
        evil.mint(address(this), 10_000_000);
        evil.mint(agent, 10_000_000);
        evilVault.deposit(agent, 5_000_000);

        // settleExact -> evil.transferWithAuthorization -> reenter deposit
        evilVault.settleExact(agent, seller, 100, 0, block.timestamp + 3600, keccak256("r"), hex"00");
        assertTrue(evil.reentryAttempted());
        assertTrue(evil.reentryBlocked());
        assertEq(evil.balanceOf(seller), 100);
    }

    // ------------------------------------------- security audit regressions
    /// A rogue agent must not edit its own seller lists: that would undo an
    /// operator quarantine and allowlist an attacker seller.
    function testAgentCannotEditOwnSellerLists() public {
        vault.setSellerDenied(agent, seller, true); // operator quarantine (owner here)
        vm.startPrank(agent);
        vm.expectRevert(abi.encodeWithSelector(AllowanceVault.NotOwnerOrOperator.selector, agent));
        vault.setSellerDenied(agent, seller, false);
        vm.expectRevert(abi.encodeWithSelector(AllowanceVault.NotOwnerOrOperator.selector, agent));
        vault.setSellerAllowed(agent, otherSeller, true);
        vm.expectRevert(abi.encodeWithSelector(AllowanceVault.NotOwnerOrOperator.selector, agent));
        vault.setAllowlistEnabled(agent, false);
        vm.stopPrank();
        assertTrue(vault.sellerDenied(agent, seller));
        // Operator can still manage the lists.
        vm.prank(operator);
        vault.setSellerDenied(agent, seller, false);
        assertFalse(vault.sellerDenied(agent, seller));
    }

    function testOpenEscrowValidBeforeCapped() public {
        vm.expectRevert(
            abi.encodeWithSelector(
                AllowanceVault.InvalidValidBefore.selector, block.timestamp + 31 days
            )
        );
        vault.openEscrow(agent, seller, 1_000, block.timestamp + 31 days);
        uint256 id = vault.openEscrow(agent, seller, 1_000, block.timestamp + 30 days);
        assertGt(id, 0);
    }
}
