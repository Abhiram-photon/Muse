// SPDX-License-Identifier: MIT
pragma solidity 0.8.39;

import {Test} from "forge-std/Test.sol";
import {MockUSDC} from "../src/MockUSDC.sol";
import {AllowanceVault} from "../src/AllowanceVault.sol";

/// @notice Upgrades 1 (atomic verify->settle fund-locking), 2 (ephemeral
///         task-scoped session keys), 4-backend (HITL hold/approve/reject).
contract UpgradesTest is Test {
    MockUSDC internal usdc;
    AllowanceVault internal vault;
    address internal operator = makeAddr("operator");
    address internal agent;
    uint256 internal agentKey;
    address internal seller = makeAddr("seller");
    address internal otherSeller = makeAddr("otherSeller");
    address internal stranger = makeAddr("stranger");
    address internal sessionKey;
    uint256 internal sessionKeyPk;
    bytes32 internal toolHash = keccak256("market_alpha");
    bytes32 internal otherToolHash = keccak256("deep_scrape");

    function setUp() public {
        vm.warp(1_700_000_000);
        usdc = new MockUSDC();
        vault = new AllowanceVault(address(usdc), operator);
        (agent, agentKey) = makeAddrAndKey("agent");
        (sessionKey, sessionKeyPk) = makeAddrAndKey("sessionKey");
        usdc.mint(agent, 1_000_000_000);
        usdc.mint(address(this), 1_000_000_000);
        vault.configureAgent(agent, 1_000_000, 5_000_000, 20_000_000);
        vault.setSellerAllowed(agent, seller, true);
        vault.setSellerAllowed(agent, otherSeller, true);
        usdc.approve(address(vault), type(uint256).max);
        vault.deposit(agent, 100_000_000);
    }

    function _exactSig(uint256 value, bytes32 nonce) internal view returns (bytes memory) {
        bytes32 structHash = keccak256(
            abi.encode(
                keccak256(
                    "TransferWithAuthorization(address from,address to,uint256 value,uint256 validAfter,uint256 validBefore,bytes32 nonce)"
                ),
                agent,
                seller,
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

    function _reserveExact(uint256 value, bytes32 nonce, bool hold) internal returns (uint256) {
        return vault.reserveExact(
            agent, seller, value, 0, block.timestamp + 3600, nonce, _exactSig(value, nonce), 600, bytes32(0), hold
        );
    }

    function _registerSession(uint256 maxCalls, uint256 maxSpend, uint256 ttl) internal returns (uint256) {
        address[] memory sellers = new address[](1);
        sellers[0] = seller;
        bytes32[] memory tools = new bytes32[](1);
        tools[0] = toolHash;
        return vault.registerSessionKey(agent, sessionKey, sellers, tools, maxCalls, maxSpend, block.timestamp + ttl);
    }

    function _voucherSig(uint256 escrowId, uint64 seq, uint256 cum, uint256 validBefore)
        internal
        view
        returns (bytes memory)
    {
        bytes32 digest = vault.hashVoucher(agent, seller, escrowId, seq, cum, validBefore);
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(agentKey, digest);
        return abi.encodePacked(r, s, v);
    }

    function _sessionSig(uint256 sessionId, address to, uint256 amount, uint256 validBefore, bytes32 nonce, uint256 key)
        internal
        view
        returns (bytes memory)
    {
        bytes32 digest = vault.hashSessionPayment(agent, sessionId, to, amount, toolHash, validBefore, nonce);
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(key, digest);
        return abi.encodePacked(r, s, v);
    }

    // ------------------------------------------------------------ upgrade 1
    function testReserveFundsSettlesExactlyOnce() public {
        uint256 id = vault.reserveFunds(agent, seller, 2000, 600, keccak256("ref1"), false);
        (uint256 bal,,,,, uint256 spentHour,) = vault.agentState(agent);
        assertEq(bal, 100_000_000 - 2000); // hard-locked out of vault balance
        assertEq(spentHour, 2000); // caps charged at lock time
        (uint256 reserved,) = vault.agentReserved(agent);
        assertEq(reserved, 2000);

        vault.settleReservation(id);
        assertEq(usdc.balanceOf(seller), 2000);
        (,,,,, spentHour,) = vault.agentState(agent);
        assertEq(spentHour, 2000); // not double-charged at settle
        (reserved,) = vault.agentReserved(agent);
        assertEq(reserved, 0);

        vm.expectRevert(); // double-settle
        vault.settleReservation(id);
        vm.expectRevert(); // release after settle
        vault.releaseReservation(id);
        assertEq(usdc.balanceOf(seller), 2000);
    }

    function testConcurrentReservationsCannotOverCommitCaps() public {
        // Race-equivalent sequential: five $1 locks fill the $5 hourly cap.
        for (uint256 i = 0; i < 5; i++) {
            vault.reserveFunds(agent, seller, 1_000_000, 600, bytes32(0), false);
        }
        vm.expectRevert(abi.encodeWithSelector(AllowanceVault.HourlyCapExceeded.selector, 6_000_000, 5_000_000));
        vault.reserveFunds(agent, seller, 1_000_000, 600, bytes32(0), false);
        // Releasing one frees exactly one slot.
        vault.releaseReservation(1);
        vault.reserveFunds(agent, seller, 1_000_000, 600, bytes32(0), false);
    }

    function testConcurrentReservationsCannotOverCommitBalance() public {
        address agent2 = makeAddr("agent2");
        vault.configureAgent(agent2, 10_000_000, 10_000_000, 10_000_000);
        vault.setSellerAllowed(agent2, seller, true);
        vault.deposit(agent2, 1500);
        vault.reserveFunds(agent2, seller, 1000, 600, bytes32(0), false);
        vm.expectRevert(abi.encodeWithSelector(AllowanceVault.InsufficientVaultBalance.selector, agent2, 500, 1000));
        vault.reserveFunds(agent2, seller, 1000, 600, bytes32(0), false);
    }

    function testSettleAfterExpiryRevertsAndAnyoneCanRelease() public {
        uint256 id = vault.reserveFunds(agent, seller, 2000, 60, bytes32(0), false);
        vm.warp(block.timestamp + 61);
        vm.expectRevert(abi.encodeWithSelector(AllowanceVault.ReservationExpired.selector, id, 1_700_000_060));
        vault.settleReservation(id);
        vm.prank(stranger); // anyone may release an expired lock
        vault.releaseReservation(id);
        (uint256 bal,,,,, uint256 spentHour,) = vault.agentState(agent);
        assertEq(bal, 100_000_000); // refunded
        assertEq(spentHour, 0); // cap charge refunded
        vm.expectRevert(); // release-then-settle
        vault.settleReservation(id);
    }

    function testReleaseThenSettleReverts() public {
        uint256 id = vault.reserveFunds(agent, seller, 2000, 600, bytes32(0), false);
        vm.prank(stranger);
        vm.expectRevert(); // stranger cannot release a live lock early
        vault.releaseReservation(id);
        vault.releaseReservation(id);
        vm.expectRevert();
        vault.settleReservation(id);
        assertEq(usdc.balanceOf(seller), 0);
    }

    function testDuplicatePaymentRefRejectedUntilReleased() public {
        bytes32 ref = keccak256("idem-1");
        uint256 id = vault.reserveFunds(agent, seller, 100, 600, ref, false);
        vm.expectRevert(abi.encodeWithSelector(AllowanceVault.DuplicatePaymentRef.selector, ref, id));
        vault.reserveFunds(agent, seller, 100, 600, ref, false);
        vault.releaseReservation(id);
        uint256 id2 = vault.reserveFunds(agent, seller, 100, 600, ref, false);
        vault.settleReservation(id2);
        vm.expectRevert(abi.encodeWithSelector(AllowanceVault.DuplicatePaymentRef.selector, ref, id2));
        vault.reserveFunds(agent, seller, 100, 600, ref, false);
    }

    function testReserveExactLocksWalletAndSettlesOnce() public {
        bytes32 nonce = keccak256("exact-1");
        uint256 id = _reserveExact(2000, nonce, false);
        (uint256 reserved, uint256 walletReserved) = vault.agentReserved(agent);
        assertEq(reserved, 2000);
        assertEq(walletReserved, 2000);
        // The locked authorization cannot settle outside the reservation.
        bytes memory sig = _exactSig(2000, nonce);
        vm.expectRevert(abi.encodeWithSelector(AllowanceVault.AuthorizationReserved.selector, agent, nonce, id));
        vault.settleExact(agent, seller, 2000, 0, block.timestamp + 3600, nonce, sig);
        // Nor can the same nonce be reserved twice.
        vm.expectRevert();
        vault.reserveExact(agent, seller, 2000, 0, block.timestamp + 3600, nonce, sig, 600, bytes32(0), false);

        vault.settleReservation(id);
        assertEq(usdc.balanceOf(seller), 2000);
        assertTrue(usdc.authorizationState(agent, nonce));
        vm.expectRevert(); // double-settle
        vault.settleReservation(id);
    }

    function testReserveExactBadSignatureAndWalletOverCommit() public {
        bytes32 nonce = keccak256("exact-bad");
        (, uint256 badKey) = makeAddrAndKey("bad");
        bytes32 structHash = keccak256(
            abi.encode(
                keccak256(
                    "TransferWithAuthorization(address from,address to,uint256 value,uint256 validAfter,uint256 validBefore,bytes32 nonce)"
                ),
                agent,
                seller,
                uint256(100),
                uint256(0),
                block.timestamp + 3600,
                nonce
            )
        );
        bytes32 digest = keccak256(abi.encodePacked("\x19\x01", usdc.DOMAIN_SEPARATOR(), structHash));
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(badKey, digest);
        vm.expectRevert(AllowanceVault.InvalidAuthorizationSignature.selector);
        vault.reserveExact(
            agent, seller, 100, 0, block.timestamp + 3600, nonce, abi.encodePacked(r, s, v), 600, bytes32(0), false
        );

        // Wallet over-commit: drain the wallet, then reservations that
        // exceed the remaining balance revert even though caps allow them.
        vm.prank(agent);
        usdc.transfer(stranger, 999_999_000); // leaves 1000
        _reserveExact(1000, keccak256("exact-w1"), false);
        bytes memory sigW2 = _exactSig(1, keccak256("exact-w2"));
        vm.expectRevert();
        vault.reserveExact(
            agent, seller, 1, 0, block.timestamp + 3600, keccak256("exact-w2"), sigW2, 600, bytes32(0), false
        );
    }

    function testReserveExactStarvedSettlementFailsClosed() public {
        uint256 id = _reserveExact(500_000, keccak256("exact-starve"), false);
        vm.prank(agent); // agent moves wallet funds outside the vault
        usdc.transfer(stranger, 999_600_000);
        vm.expectRevert(); // token transfer fails; lock stays releasable
        vault.settleReservation(id);
        vault.releaseReservation(id);
        (uint256 reserved,) = vault.agentReserved(agent);
        assertEq(reserved, 0);
    }

    function testReserveVoucherLocksEscrowDelta() public {
        uint256 validBefore = block.timestamp + 3600;
        vm.prank(agent);
        uint256 escrowId = vault.openEscrow(agent, seller, 10_000, validBefore);
        bytes memory sig = _voucherSig(escrowId, 1, 4000, validBefore);

        uint256 id = vault.reserveVoucher(escrowId, 1, 4000, validBefore, sig, 600, bytes32(0), false);
        // Direct voucher settlement and escrow close cannot race the lock.
        vm.expectRevert(abi.encodeWithSelector(AllowanceVault.EscrowReservationPending.selector, escrowId, id));
        vault.settleVoucher(escrowId, 1, 4000, validBefore, sig);
        vm.expectRevert();
        vault.closeEscrow(escrowId);
        // A second reservation for the same delta is blocked too.
        vm.expectRevert();
        vault.reserveVoucher(escrowId, 1, 4000, validBefore, sig, 600, bytes32(0), false);

        vault.settleReservation(id);
        assertEq(usdc.balanceOf(seller), 4000);
        (,,, uint256 settled, uint64 seq,,) = vault.escrowState(escrowId);
        assertEq(settled, 4000);
        assertEq(seq, 1);
        vm.expectRevert(); // double-settle
        vault.settleReservation(id);

        // Release path: reserve seq 2, release, re-reserve the same voucher.
        bytes memory sig2 = _voucherSig(escrowId, 2, 6000, validBefore);
        uint256 id2 = vault.reserveVoucher(escrowId, 2, 6000, validBefore, sig2, 600, bytes32(0), false);
        vault.releaseReservation(id2);
        vm.expectRevert(); // released lock cannot settle
        vault.settleReservation(id2);
        uint256 id3 = vault.reserveVoucher(escrowId, 2, 6000, validBefore, sig2, 600, bytes32(0), false);
        vault.settleReservation(id3);
        assertEq(usdc.balanceOf(seller), 6000);
    }

    function testFrozenBlocksReserveAndSettleReservation() public {
        uint256 id = vault.reserveFunds(agent, seller, 100, 600, bytes32(0), false);
        vm.prank(operator);
        vault.freezeAgent(agent);
        vm.expectRevert();
        vault.reserveFunds(agent, seller, 100, 600, bytes32(0), false);
        vm.expectRevert();
        vault.settleReservation(id);
        vault.releaseReservation(id); // refund path stays open while frozen
    }

    function testFuzzReserveSettleConservesFunds(uint256 a1, uint256 a2) public {
        a1 = bound(a1, 1, 1_000_000);
        a2 = bound(a2, 1, 1_000_000);
        uint256 id1 = vault.reserveFunds(agent, seller, a1, 600, bytes32(0), false);
        uint256 id2 = vault.reserveFunds(agent, seller, a2, 600, bytes32(0), false);
        (uint256 reserved,) = vault.agentReserved(agent);
        assertEq(reserved, a1 + a2);
        vault.settleReservation(id1);
        vault.releaseReservation(id2);
        assertEq(usdc.balanceOf(seller), a1);
        (uint256 bal,,,,,,) = vault.agentState(agent);
        assertEq(bal, 100_000_000 - a1);
    }

    // ------------------------------------------------------------ upgrade 2
    function testSessionKeyScopedHappyPath() public {
        uint256 sessionId = _registerSession(2, 5000, 3600);
        vm.prank(sessionKey); // session key itself may authorize
        uint256 id = vault.reserveFundsWithSession(agent, seller, 2000, 600, bytes32(0), false, sessionId, toolHash);
        vault.settleReservation(id);
        assertEq(usdc.balanceOf(seller), 2000);
        (,, uint256 maxCalls, uint256 callsUsed,, uint256 spent,,,,) = vault.sessionState(sessionId);
        assertEq(maxCalls, 2);
        assertEq(callsUsed, 1);
        assertEq(spent, 2000);
        (bool ok, uint8 reason) = vault.checkSessionKey(sessionId, agent, seller, toolHash, 3000);
        assertTrue(ok);
        assertEq(reason, 0);
    }

    function testSessionWrongSellerAndToolRejected() public {
        uint256 sessionId = _registerSession(10, 100_000, 3600);
        vm.expectRevert(abi.encodeWithSelector(AllowanceVault.SessionSellerNotAllowed.selector, sessionId, otherSeller));
        vault.reserveFundsWithSession(agent, otherSeller, 100, 600, bytes32(0), false, sessionId, toolHash);
        vm.expectRevert(abi.encodeWithSelector(AllowanceVault.SessionToolNotAllowed.selector, sessionId, otherToolHash));
        vault.reserveFundsWithSession(agent, seller, 100, 600, bytes32(0), false, sessionId, otherToolHash);
        (, uint8 reason) = vault.checkSessionKey(sessionId, agent, otherSeller, toolHash, 100);
        assertEq(reason, 5);
        (, reason) = vault.checkSessionKey(sessionId, agent, seller, otherToolHash, 100);
        assertEq(reason, 6);
    }

    function testSessionExpiryRevocationAndAgentMismatch() public {
        uint256 sessionId = _registerSession(10, 100_000, 60);
        vm.warp(block.timestamp + 61);
        vm.expectRevert();
        vault.reserveFundsWithSession(agent, seller, 100, 600, bytes32(0), false, sessionId, toolHash);
        (, uint8 reason) = vault.checkSessionKey(sessionId, agent, seller, toolHash, 100);
        assertEq(reason, 3);

        uint256 sessionId2 = _registerSession(10, 100_000, 3600);
        vault.revokeSessionKey(sessionId2);
        vm.expectRevert(abi.encodeWithSelector(AllowanceVault.SessionRevokedError.selector, sessionId2));
        vault.reserveFundsWithSession(agent, seller, 100, 600, bytes32(0), false, sessionId2, toolHash);

        uint256 sessionId3 = _registerSession(10, 100_000, 3600);
        address agent2 = makeAddr("agent2");
        vault.configureAgent(agent2, 1_000_000, 5_000_000, 20_000_000);
        vault.setSellerAllowed(agent2, seller, true);
        vault.deposit(agent2, 10_000);
        vm.expectRevert(abi.encodeWithSelector(AllowanceVault.SessionAgentMismatch.selector, sessionId3, agent2));
        vault.reserveFundsWithSession(agent2, seller, 100, 600, bytes32(0), false, sessionId3, toolHash);
    }

    function testSessionCallAndSpendExhaustion() public {
        uint256 sessionId = _registerSession(1, 100_000, 3600);
        uint256 id = vault.reserveFundsWithSession(agent, seller, 100, 600, bytes32(0), false, sessionId, toolHash);
        // Concurrent second reservation already sees the call as spent.
        vm.expectRevert(abi.encodeWithSelector(AllowanceVault.SessionCallLimitExceeded.selector, sessionId, 1));
        vault.reserveFundsWithSession(agent, seller, 100, 600, bytes32(0), false, sessionId, toolHash);
        vault.releaseReservation(id); // release refunds the call
        uint256 id2 = vault.reserveFundsWithSession(agent, seller, 100, 600, bytes32(0), false, sessionId, toolHash);
        vault.settleReservation(id2);
        vm.expectRevert();
        vault.reserveFundsWithSession(agent, seller, 100, 600, bytes32(0), false, sessionId, toolHash);

        vault.revokeSessionKey(sessionId); // one live policy per session key
        uint256 spendSession = _registerSession(10, 3000, 3600);
        vault.reserveFundsWithSession(agent, seller, 2000, 600, bytes32(0), false, spendSession, toolHash);
        vm.expectRevert(
            abi.encodeWithSelector(AllowanceVault.SessionSpendLimitExceeded.selector, spendSession, 4000, 3000)
        );
        vault.reserveFundsWithSession(agent, seller, 2000, 600, bytes32(0), false, spendSession, toolHash);
    }

    function testSessionScopeEscalationRejected() public {
        uint256 sessionId = _registerSession(10, 100_000, 3600);
        // Session key cannot administer sessions (register/revoke).
        address[] memory sellers = new address[](1);
        sellers[0] = otherSeller;
        bytes32[] memory tools = new bytes32[](1);
        tools[0] = otherToolHash;
        vm.startPrank(sessionKey);
        vm.expectRevert();
        vault.registerSessionKey(agent, sessionKey, sellers, tools, 100, 10_000_000, block.timestamp + 3600);
        vm.expectRevert();
        vault.revokeSessionKey(sessionId);
        vm.stopPrank();
        // Strangers cannot register sessions for an agent either.
        vm.prank(stranger);
        vm.expectRevert();
        vault.registerSessionKey(agent, stranger, sellers, tools, 100, 10_000_000, block.timestamp + 3600);
        // Invalid policies revert (fresh key: sessionKey already has a
        // live registration, which is itself rejected as a duplicate).
        address freshKey = makeAddr("freshKey");
        vm.expectRevert(AllowanceVault.InvalidSessionPolicy.selector);
        vault.registerSessionKey(agent, freshKey, sellers, tools, 0, 1000, block.timestamp + 3600);
        vm.expectRevert(AllowanceVault.InvalidSessionPolicy.selector);
        vault.registerSessionKey(agent, freshKey, sellers, tools, 1, 1000, block.timestamp + 31 days);
    }

    function testSessionSignedPaymentAndReplay() public {
        uint256 sessionId = _registerSession(10, 100_000, 3600);
        uint256 validBefore = block.timestamp + 600;
        bytes32 nonce = keccak256("sess-nonce-1");
        bytes memory sig = _sessionSig(sessionId, seller, 1500, validBefore, nonce, sessionKeyPk);
        vm.prank(stranger); // anyone may submit; signature is the authority
        uint256 id =
            vault.reserveSessionPayment(sessionId, seller, 1500, toolHash, bytes32(0), false, validBefore, nonce, sig);
        vault.settleReservation(id);
        assertEq(usdc.balanceOf(seller), 1500);
        vm.expectRevert(abi.encodeWithSelector(AllowanceVault.SessionNonceReplay.selector, sessionKey, nonce));
        vault.reserveSessionPayment(sessionId, seller, 1500, toolHash, bytes32(0), false, validBefore, nonce, sig);

        // Wrong signer (agent key instead of session key) is rejected.
        bytes32 nonce2 = keccak256("sess-nonce-2");
        bytes memory sig2 = _sessionSig(sessionId, seller, 100, validBefore, nonce2, agentKey);
        vm.expectRevert(AllowanceVault.InvalidSessionSignature.selector);
        vault.reserveSessionPayment(sessionId, seller, 100, toolHash, bytes32(0), false, validBefore, nonce2, sig2);
        // Out-of-scope seller is rejected even with a valid signature.
        bytes32 nonce3 = keccak256("sess-nonce-3");
        bytes memory sig3 = _sessionSig(sessionId, otherSeller, 100, validBefore, nonce3, sessionKeyPk);
        vm.expectRevert();
        vault.reserveSessionPayment(sessionId, otherSeller, 100, toolHash, bytes32(0), false, validBefore, nonce3, sig3);
    }

    function testSessionExactAndVoucherStructVariants() public {
        uint256 sessionId = _registerSession(10, 100_000, 3600);
        bytes32 nonce = keccak256("sess-exact");
        AllowanceVault.ExactReserveParams memory ep;
        ep.base.agent = agent;
        ep.base.seller = seller;
        ep.base.amount = 2000;
        ep.base.ttlSeconds = 600;
        ep.base.sessionId = sessionId;
        ep.base.toolHash = toolHash;
        ep.validBefore = block.timestamp + 3600;
        ep.nonce = nonce;
        ep.signature = _exactSig(2000, nonce);
        uint256 id = vault.reserveExactWithSession(ep);
        vault.settleReservation(id);
        assertEq(usdc.balanceOf(seller), 2000);

        uint256 validBefore = block.timestamp + 3600;
        vm.prank(agent);
        uint256 escrowId = vault.openEscrow(agent, seller, 10_000, validBefore);
        AllowanceVault.VoucherReserveParams memory vp;
        vp.escrowId = escrowId;
        vp.sequence = 1;
        vp.cumulativeAmount = 3000;
        vp.validBefore = validBefore;
        vp.signature = _voucherSig(escrowId, 1, 3000, validBefore);
        vp.ttlSeconds = 600;
        vp.sessionId = sessionId;
        vp.toolHash = toolHash;
        uint256 id2 = vault.reserveVoucherWithSession(vp);
        vault.settleReservation(id2);
        assertEq(usdc.balanceOf(seller), 5000);
        (,,, uint256 callsUsed,, uint256 spent,,,,) = vault.sessionState(sessionId);
        assertEq(callsUsed, 2);
        assertEq(spent, 5000);
    }

    function testFuzzSessionSpendCap(uint256 maxSpend, uint256 amount) public {
        maxSpend = bound(maxSpend, 1, 1_000_000);
        amount = bound(amount, 1, 1_000_000);
        uint256 sessionId = _registerSession(10, maxSpend, 3600);
        if (amount > maxSpend) {
            vm.expectRevert();
            vault.reserveFundsWithSession(agent, seller, amount, 600, bytes32(0), false, sessionId, toolHash);
        } else {
            uint256 id =
                vault.reserveFundsWithSession(agent, seller, amount, 600, bytes32(0), false, sessionId, toolHash);
            vault.settleReservation(id);
            assertEq(usdc.balanceOf(seller), amount);
        }
    }

    // --------------------------------------------------------- upgrade 4 HITL
    function testHitlHeldApproveThenSettle() public {
        uint256 id = vault.reserveFunds(agent, seller, 5000, 3600, bytes32(0), true);
        vm.expectRevert(abi.encodeWithSelector(AllowanceVault.ReservationHeldError.selector, id));
        vault.settleReservation(id);
        vm.prank(stranger); // unauthorized approver
        vm.expectRevert();
        vault.approveReservation(id);
        vm.prank(agent); // agent cannot approve its own held payment
        vm.expectRevert();
        vault.approveReservation(id);
        vm.prank(operator);
        vault.approveReservation(id);
        vm.expectRevert(); // double-approve
        vault.approveReservation(id);
        vault.settleReservation(id);
        assertEq(usdc.balanceOf(seller), 5000);
    }

    function testHitlRejectRefunds() public {
        uint256 id = _reserveExact(5000, keccak256("hitl-reject"), true);
        vm.prank(stranger);
        vm.expectRevert();
        vault.rejectReservation(id);
        vm.prank(operator);
        vault.rejectReservation(id);
        (uint256 reserved, uint256 walletReserved) = vault.agentReserved(agent);
        assertEq(reserved, 0);
        assertEq(walletReserved, 0);
        vm.expectRevert(); // rejected lock can never settle
        vault.settleReservation(id);
        vm.expectRevert(); // approve after reject: exactly one terminal outcome
        vault.approveReservation(id);
    }

    /// G4 regression: releasing a reservation charged in an OLD cap window
    /// must not subtract from the CURRENT window's spend.
    function testReleaseRefundsOnlyChargedWindow() public {
        uint256 a = vault.reserveFunds(agent, seller, 400_000, 3 days, bytes32(0), false);
        vm.warp(block.timestamp + 2 hours); // hour window rolls, day does not
        uint256 b = vault.reserveFunds(agent, seller, 300_000, 3 days, bytes32(0), false);
        (,,,,, uint256 spentHour, uint256 spentDay) = vault.agentState(agent);
        assertEq(spentHour, 300_000);
        assertEq(spentDay, 700_000);
        vault.releaseReservation(a);
        (,,,,, spentHour, spentDay) = vault.agentState(agent);
        assertEq(spentHour, 300_000); // old-window refund must not touch new hour
        assertEq(spentDay, 300_000); // same day window: refunded

        vm.warp(block.timestamp + 2 days); // both windows roll
        vault.reserveFunds(agent, seller, 200_000, 3 days, bytes32(0), false);
        vault.releaseReservation(b);
        (,,,,, spentHour, spentDay) = vault.agentState(agent);
        assertEq(spentHour, 200_000);
        assertEq(spentDay, 200_000);
    }

    /// A reservation must not bypass a quarantine/allowlist change made
    /// after the lock was created. Release remains available for refund.
    function testSettleReservationRechecksSellerLists() public {
        uint256 deniedId = vault.reserveFunds(agent, seller, 1000, 600, bytes32(0), false);
        vault.setSellerDenied(agent, seller, true);
        vm.expectRevert(
            abi.encodeWithSelector(AllowanceVault.SellerDeniedError.selector, agent, seller)
        );
        vault.settleReservation(deniedId);
        vault.releaseReservation(deniedId);

        vault.setSellerDenied(agent, seller, false);
        uint256 removedId = vault.reserveFunds(agent, seller, 1000, 600, bytes32(0), false);
        vault.setSellerAllowed(agent, seller, false);
        vm.expectRevert(
            abi.encodeWithSelector(AllowanceVault.SellerNotAllowed.selector, agent, seller)
        );
        vault.settleReservation(removedId);
        vault.releaseReservation(removedId);
        assertEq(usdc.balanceOf(seller), 0);
    }

    /// Revocation/expiry is instantaneous for an already reserved session
    /// payment too; the lock can still be released and refunded.
    function testSettleReservationRechecksSessionRevocation() public {
        uint256 sessionId = _registerSession(10, 100_000, 3600);
        uint256 id = vault.reserveFundsWithSession(
            agent, seller, 1000, 600, bytes32(0), false, sessionId, toolHash
        );
        vault.revokeSessionKey(sessionId);
        vm.expectRevert(abi.encodeWithSelector(AllowanceVault.SessionRevokedError.selector, sessionId));
        vault.settleReservation(id);
        vault.releaseReservation(id);
        assertEq(usdc.balanceOf(seller), 0);
    }

    /// A session can expire while its reservation is still active. Settlement
    /// must fail closed, but the reservation remains releasable for refund.
    function testSettleReservationRechecksSessionExpiry() public {
        uint256 sessionId = _registerSession(10, 100_000, 60);
        uint256 id = vault.reserveFundsWithSession(
            agent, seller, 1000, 600, bytes32(0), false, sessionId, toolHash
        );
        vm.warp(block.timestamp + 61);
        vm.expectRevert(abi.encodeWithSelector(
            AllowanceVault.SessionExpiredError.selector, sessionId, 1_700_000_060
        ));
        vault.settleReservation(id);
        vault.releaseReservation(id);
        assertEq(usdc.balanceOf(seller), 0);
        (uint256 balance,,,,,,) = vault.agentState(agent);
        assertEq(balance, 100_000_000);
    }

    /// G5: only agent/owner/operator may settle a reservation.
    function testSettleReservationCallerRestriction() public {
        uint256 id = vault.reserveFunds(agent, seller, 2000, 600, bytes32(0), false);
        vm.prank(stranger);
        vm.expectRevert(
            abi.encodeWithSelector(AllowanceVault.NotAgentOwnerOrOperator.selector, stranger)
        );
        vault.settleReservation(id);
        vm.prank(agent);
        vault.settleReservation(id);
        assertEq(usdc.balanceOf(seller), 2000);

        uint256 id2 = vault.reserveFunds(agent, seller, 3000, 600, bytes32(0), false);
        vm.prank(operator); // gateway path
        vault.settleReservation(id2);
        assertEq(usdc.balanceOf(seller), 5000);
    }

    /// G8: session key must not collide with agent/owner/operator and must
    /// not have a second live registration; revoke/expiry frees the key.
    function testSessionKeyCollisionsAndDuplicateActive() public {
        address[] memory sellers = new address[](1);
        sellers[0] = seller;
        bytes32[] memory tools = new bytes32[](1);
        tools[0] = toolHash;
        address[3] memory collisions = [agent, address(this), operator];
        for (uint256 i = 0; i < collisions.length; i++) {
            vm.expectRevert(
                abi.encodeWithSelector(AllowanceVault.SessionKeyCollision.selector, collisions[i])
            );
            vault.registerSessionKey(
                agent, collisions[i], sellers, tools, 5, 100_000, block.timestamp + 3600
            );
        }
        uint256 id = _registerSession(5, 100_000, 3600);
        vm.expectRevert(
            abi.encodeWithSelector(AllowanceVault.DuplicateActiveSessionKey.selector, sessionKey, id)
        );
        _registerSession(5, 100_000, 3600);
        vault.revokeSessionKey(id);
        uint256 id2 = _registerSession(5, 100_000, 60); // freed by revoke
        vm.warp(block.timestamp + 61); // id2 expires
        _registerSession(5, 100_000, 3600); // freed by expiry
        assertTrue(id2 != 0);
    }

    function testHitlApproveAfterExpiryReverts() public {
        uint256 id = vault.reserveFunds(agent, seller, 5000, 60, bytes32(0), true);
        vm.warp(block.timestamp + 61);
        vm.prank(operator);
        vm.expectRevert();
        vault.approveReservation(id);
        vm.prank(stranger); // timeout path: anyone releases for refund
        vault.releaseReservation(id);
        (uint256 bal,,,,,,) = vault.agentState(agent);
        assertEq(bal, 100_000_000);
    }
}
