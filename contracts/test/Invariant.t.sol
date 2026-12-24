// SPDX-License-Identifier: MIT
pragma solidity 0.8.39;

import {Test} from "forge-std/Test.sol";
import {MockUSDC} from "../src/MockUSDC.sol";
import {AllowanceVault} from "../src/AllowanceVault.sol";

/// @notice Handler driving randomized deposit/withdraw/escrow/voucher/close
///         sequences across three agents for the solvency invariant.
contract VaultHandler is Test {
    MockUSDC public usdc;
    AllowanceVault public vault;
    address public seller;
    address[3] public agents;
    uint256[3] public agentKeys;

    constructor(MockUSDC usdc_, AllowanceVault vault_, address seller_) {
        usdc = usdc_;
        vault = vault_;
        seller = seller_;
    }

    /// @notice Called once ownership of token+vault has been handed over.
    function init() external {
        for (uint256 i = 0; i < 3; i++) {
            (agents[i], agentKeys[i]) = makeAddrAndKey(string.concat("inv-agent-", vm.toString(i)));
            vault.configureAgent(agents[i], 1_000_000_000, 1_000_000_000, 1_000_000_000);
            vault.setSellerAllowed(agents[i], seller, true);
            usdc.mint(agents[i], 1_000_000_000);
            vm.prank(agents[i]);
            usdc.approve(address(vault), type(uint256).max);
        }
    }

    function _agent(uint256 seed) internal view returns (uint256 idx, address agent) {
        idx = seed % 3;
        agent = agents[idx];
    }

    function deposit(uint256 seed, uint256 amount) external {
        (, address agent) = _agent(seed);
        amount = bound(amount, 1, 10_000_000);
        vm.prank(agent);
        try vault.deposit(agent, amount) {} catch {}
    }

    function withdraw(uint256 seed, uint256 amount) external {
        (, address agent) = _agent(seed);
        (uint256 bal,,,,,,) = vault.agentState(agent);
        if (bal == 0) return;
        amount = bound(amount, 1, bal);
        vm.prank(agent);
        try vault.withdraw(agent, amount) {} catch {}
    }

    function openEscrow(uint256 seed, uint256 maxAmount) external {
        (, address agent) = _agent(seed);
        (uint256 bal,,,,,,) = vault.agentState(agent);
        if (bal == 0) return;
        maxAmount = bound(maxAmount, 1, bal);
        vm.prank(agent);
        try vault.openEscrow(agent, seller, maxAmount, block.timestamp + 1 days) {} catch {}
    }

    function settleVoucher(uint256 seed, uint256 cumulative) external {
        uint256 count = vault.escrowCount();
        if (count == 0) return;
        uint256 escrowId = (seed % count) + 1;
        (bool ok, uint64 seq, uint256 validBefore, uint256 bounded) = _voucherParams(escrowId, cumulative);
        if (!ok) return;
        bytes memory sig = _signVoucher(escrowId, seq + 1, bounded, validBefore);
        if (sig.length == 0) return;
        try vault.settleVoucher(escrowId, seq + 1, bounded, validBefore, sig) {} catch {}
    }

    function _voucherParams(uint256 escrowId, uint256 cumulative)
        internal
        view
        returns (bool ok, uint64 seq, uint256 validBefore, uint256 bounded)
    {
        (,, uint256 maxAmount, uint256 settled, uint64 lastSeq, uint256 vb, bool closed) = vault.escrowState(escrowId);
        if (closed || settled >= maxAmount || block.timestamp >= vb) return (false, 0, 0, 0);
        return (true, lastSeq, vb, bound(cumulative, settled + 1, maxAmount));
    }

    function _signVoucher(uint256 escrowId, uint64 sequence, uint256 cumulative, uint256 validBefore)
        internal
        view
        returns (bytes memory)
    {
        (address agent, address escSeller,,,,,) = vault.escrowState(escrowId);
        uint256 key;
        for (uint256 i = 0; i < 3; i++) {
            if (agents[i] == agent) key = agentKeys[i];
        }
        if (key == 0) return "";
        bytes32 digest = vault.hashVoucher(agent, escSeller, escrowId, sequence, cumulative, validBefore);
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(key, digest);
        return abi.encodePacked(r, s, v);
    }

    function closeEscrow(uint256 seed) external {
        uint256 count = vault.escrowCount();
        if (count == 0) return;
        uint256 escrowId = (seed % count) + 1;
        (address agent,,,,,,) = vault.escrowState(escrowId);
        vm.prank(agent);
        try vault.closeEscrow(escrowId) {} catch {}
    }

    function reserveFunds(uint256 seed, uint256 amount) external {
        (, address agent) = _agent(seed);
        (uint256 bal,,,,,,) = vault.agentState(agent);
        if (bal == 0) return;
        amount = bound(amount, 1, bal > 10_000_000 ? 10_000_000 : bal);
        vm.prank(agent);
        try vault.reserveFunds(agent, seller, amount, 1 days, bytes32(0), seed % 2 == 0) {} catch {}
    }

    function settleOrReleaseReservation(uint256 seed) external {
        uint256 count = vault.reservationCount();
        if (count == 0) return;
        uint256 id = (seed % count) + 1;
        if (seed % 3 == 0) {
            try vault.approveReservation(id) {} catch {}
        } else if (seed % 3 == 1) {
            try vault.settleReservation(id) {} catch {}
        } else {
            try vault.releaseReservation(id) {} catch {}
        }
    }

    function warp(uint256 secondsForward) external {
        vm.warp(block.timestamp + bound(secondsForward, 0, 2 days));
    }
}

contract VaultInvariantTest is Test {
    MockUSDC internal usdc;
    AllowanceVault internal vault;
    VaultHandler internal handler;
    address internal seller = makeAddr("inv-seller");

    function setUp() public {
        vm.warp(1_700_000_000);
        usdc = new MockUSDC();
        vault = new AllowanceVault(address(usdc), makeAddr("inv-operator"));
        // Handler must be vault owner to configure agents, and token owner to mint.
        handler = new VaultHandler(usdc, vault, seller);
        usdc.transferOwnership(address(handler));
        vault.transferOwnership(address(handler));
        handler.init();
        targetContract(address(handler));
        excludeSelector(FuzzSelector({addr: address(handler), selectors: _initSelector()}));
    }

    function _initSelector() internal pure returns (bytes4[] memory selectors) {
        selectors = new bytes4[](1);
        selectors[0] = VaultHandler.init.selector;
    }

    /// @notice Vault USDC balance always covers agent balances + open escrow
    ///         remainders (solvency).
    function invariant_vaultSolvency() public view {
        uint256 obligations = 0;
        for (uint256 i = 0; i < 3; i++) {
            (uint256 bal,,,,,,) = vault.agentState(handler.agents(i));
            obligations += bal;
        }
        uint256 count = vault.escrowCount();
        for (uint256 id = 1; id <= count; id++) {
            (,, uint256 maxAmount, uint256 settled,,, bool closed) = vault.escrowState(id);
            if (!closed) obligations += maxAmount - settled;
        }
        uint256 rCount = vault.reservationCount();
        for (uint256 id = 1; id <= rCount; id++) {
            (,, uint256 amount,, AllowanceVault.ReservationState state,, bytes32 ref,,,) = vault.reservationState(id);
            // Handler reservations are vault-balance locks; escrow-delta
            // locks would already be counted via the escrow remainder.
            if (state == AllowanceVault.ReservationState.Active || state == AllowanceVault.ReservationState.Held) {
                obligations += amount;
            }
            ref;
        }
        assertGe(usdc.balanceOf(address(vault)), obligations);
    }
}
