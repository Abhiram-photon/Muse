// SPDX-License-Identifier: MIT
pragma solidity 0.8.39;

import {Test} from "forge-std/Test.sol";
import {IdentityRegistry, ReputationRegistry, ValidationRegistry} from "../src/ERC8004Registries.sol";

contract BadReceiver {
    function onERC721Received(address, address, uint256, bytes calldata) external pure returns (bytes4) {
        return 0xdeadbeef;
    }
}

contract GoodReceiver {
    function onERC721Received(address, address, uint256, bytes calldata) external pure returns (bytes4) {
        return 0x150b7a02;
    }
}

contract RegistriesTest is Test {
    IdentityRegistry internal identity;
    ReputationRegistry internal reputation;
    ValidationRegistry internal validation;

    address internal agentOwner = makeAddr("agentOwner");
    address internal agentWallet = makeAddr("agentWallet");
    address internal operator = makeAddr("operator");
    address internal clientA = makeAddr("clientA");
    address internal clientB = makeAddr("clientB");
    address internal validator = makeAddr("validator");
    uint256 internal agentId;

    function setUp() public {
        vm.warp(1_700_000_000);
        identity = new IdentityRegistry();
        reputation = new ReputationRegistry(address(identity));
        validation = new ValidationRegistry();
        validation.initialize(address(identity));
        vm.prank(agentOwner);
        agentId = identity.register("ipfs://agent.json", agentWallet);
    }

    // ------------------------------------------------------------ identity
    function testRegisterAndViews() public view {
        assertEq(agentId, 1);
        assertEq(identity.totalAgents(), 1);
        assertEq(identity.ownerOf(agentId), agentOwner);
        assertEq(identity.balanceOf(agentOwner), 1);
        assertEq(identity.agentURI(agentId), "ipfs://agent.json");
        assertEq(identity.tokenURI(agentId), "ipfs://agent.json");
        assertEq(identity.agentWallet(agentId), agentWallet);
        assertEq(identity.name(), "Aegis Agent Identity");
        assertEq(identity.symbol(), "AGENT");
    }

    function testGlobalRegistryId() public view {
        string memory id = identity.globalRegistryId();
        // eip155:<chainId>:0x<40 lowercase hex>
        bytes memory b = bytes(id);
        assertEq(b.length, 7 + bytes(vm.toString(block.chainid)).length + 1 + 42);
        assertEq(string.concat("eip155:", vm.toString(block.chainid), ":"), _prefix(id));
        for (uint256 i = b.length - 40; i < b.length; i++) {
            bytes1 c = b[i];
            assertTrue((c >= "0" && c <= "9") || (c >= "a" && c <= "f"));
        }
    }

    function _prefix(string memory s) internal view returns (string memory) {
        bytes memory b = bytes(s);
        uint256 len = 7 + bytes(vm.toString(block.chainid)).length + 1;
        bytes memory out = new bytes(len);
        for (uint256 i = 0; i < len; i++) out[i] = b[i];
        return string(out);
    }

    function testSupportsInterface() public view {
        assertTrue(identity.supportsInterface(0x01ffc9a7));
        assertTrue(identity.supportsInterface(0x80ac58cd));
        assertTrue(identity.supportsInterface(0x5b5e139f));
        assertFalse(identity.supportsInterface(0xffffffff));
    }

    function testSetWalletAndUriPermissions() public {
        vm.prank(clientA);
        vm.expectRevert();
        identity.setAgentWallet(agentId, clientA);

        vm.prank(agentOwner);
        identity.setApprovalForAll(operator, true);
        vm.prank(operator);
        identity.setAgentWallet(agentId, operator);
        assertEq(identity.agentWallet(agentId), operator);
        vm.prank(operator);
        identity.setAgentURI(agentId, "ipfs://new.json");
        assertEq(identity.agentURI(agentId), "ipfs://new.json");
    }

    function testTransferAndSafeTransfer() public {
        GoodReceiver good = new GoodReceiver();
        BadReceiver bad = new BadReceiver();
        vm.prank(agentOwner);
        vm.expectRevert();
        identity.safeTransferFrom(agentOwner, address(bad), agentId);
        vm.prank(agentOwner);
        identity.safeTransferFrom(agentOwner, address(good), agentId);
        assertEq(identity.ownerOf(agentId), address(good));
        assertEq(identity.balanceOf(agentOwner), 0);

        vm.prank(agentOwner);
        uint256 id2 = identity.register("ipfs://b.json", agentWallet);
        vm.prank(agentOwner);
        identity.approve(operator, id2);
        assertEq(identity.getApproved(id2), operator);
        vm.prank(operator);
        identity.transferFrom(agentOwner, clientA, id2);
        assertEq(identity.ownerOf(id2), clientA);
        assertEq(identity.getApproved(id2), address(0));
    }

    // ---------------------------------------------------------- reputation
    function testSelfFeedbackRevertsOwnerOperatorWallet() public {
        vm.prank(agentOwner);
        vm.expectRevert(
            abi.encodeWithSelector(ReputationRegistry.SelfFeedbackForbidden.selector, agentId, agentOwner)
        );
        reputation.giveFeedback(agentId, 5, 0, "quality", "", "", "", bytes32(0));

        vm.prank(agentOwner);
        identity.approve(operator, agentId);
        vm.prank(operator);
        vm.expectRevert(
            abi.encodeWithSelector(ReputationRegistry.SelfFeedbackForbidden.selector, agentId, operator)
        );
        reputation.giveFeedback(agentId, 5, 0, "quality", "", "", "", bytes32(0));

        vm.prank(agentOwner);
        identity.setApprovalForAll(operator, true);
        vm.prank(operator);
        vm.expectRevert();
        reputation.giveFeedback(agentId, 5, 0, "quality", "", "", "", bytes32(0));

        vm.prank(agentWallet);
        vm.expectRevert(
            abi.encodeWithSelector(ReputationRegistry.SelfFeedbackForbidden.selector, agentId, agentWallet)
        );
        reputation.giveFeedback(agentId, 5, 0, "quality", "", "", "", bytes32(0));
    }

    function testValueDecimalsBoundsAndUnknownAgent() public {
        vm.prank(clientA);
        vm.expectRevert(abi.encodeWithSelector(ReputationRegistry.InvalidValueDecimals.selector, uint8(19)));
        reputation.giveFeedback(agentId, 1, 19, "", "", "", "", bytes32(0));

        vm.prank(clientA);
        reputation.giveFeedback(agentId, 1, 18, "", "", "", "", bytes32(0)); // boundary ok

        vm.prank(clientA);
        vm.expectRevert(abi.encodeWithSelector(ReputationRegistry.UnknownAgent.selector, uint256(999)));
        reputation.giveFeedback(999, 1, 0, "", "", "", "", bytes32(0));
    }

    function testSummaryNormalizesDecimals() public {
        vm.prank(clientA);
        reputation.giveFeedback(agentId, 150, 2, "quality", "", "", "", bytes32(0)); // 1.50
        vm.prank(clientB);
        reputation.giveFeedback(agentId, 2, 0, "quality", "", "", "", bytes32(0)); // 2
        vm.prank(clientB);
        reputation.giveFeedback(agentId, -25, 1, "speed", "", "", "", bytes32(0)); // -2.5

        address[] memory clients = new address[](2);
        clients[0] = clientA;
        clients[1] = clientB;
        (uint64 count, int128 value, uint8 dec) = reputation.getSummary(agentId, clients, "", "");
        assertEq(count, 3);
        assertEq(dec, 2);
        assertEq(value, 150 + 200 - 250); // 100 == 1.00

        // Tag filter.
        (count, value, dec) = reputation.getSummary(agentId, clients, "quality", "");
        assertEq(count, 2);
        assertEq(value, 350);
        assertEq(dec, 2);

        // Empty clients = all known clients.
        (count, value, dec) = reputation.getSummary(agentId, new address[](0), "", "");
        assertEq(count, 3);
        assertEq(value, 100);
    }

    function testRevokeExcludesFromSummary() public {
        vm.prank(clientA);
        reputation.giveFeedback(agentId, 10, 0, "", "", "", "", bytes32(0));
        assertEq(reputation.feedbackCount(agentId, clientA), 1);
        vm.prank(clientA);
        reputation.revokeFeedback(agentId, 0);
        (uint64 count, int128 value,) = reputation.getSummary(agentId, new address[](0), "", "");
        assertEq(count, 0);
        assertEq(value, 0);
        vm.prank(clientA);
        vm.expectRevert();
        reputation.revokeFeedback(agentId, 0); // double revoke
        vm.prank(clientB);
        vm.expectRevert();
        reputation.revokeFeedback(agentId, 0); // not own feedback
    }

    function testFuzzSummary(int64 a, uint8 decA, int64 b, uint8 decB) public {
        decA = uint8(bound(decA, 0, 6));
        decB = uint8(bound(decB, 0, 6));
        vm.prank(clientA);
        reputation.giveFeedback(agentId, int128(a), decA, "", "", "", "", bytes32(0));
        vm.prank(clientB);
        reputation.giveFeedback(agentId, int128(b), decB, "", "", "", "", bytes32(0));
        (uint64 count, int128 value, uint8 dec) = reputation.getSummary(agentId, new address[](0), "", "");
        uint8 expectedDec = decA > decB ? decA : decB;
        int256 expected = int256(a) * int256(10 ** uint256(expectedDec - decA))
            + int256(b) * int256(10 ** uint256(expectedDec - decB));
        assertEq(count, 2);
        assertEq(dec, expectedDec);
        assertEq(int256(value), expected);
    }

    // ---------------------------------------------------------- validation
    function testValidationFlow() public {
        assertEq(validation.getIdentityRegistry(), address(identity));
        vm.expectRevert(ValidationRegistry.AlreadyInitialized.selector);
        validation.initialize(address(identity));

        bytes32 requestId = validation.requestValidation(agentId, validator, "ipfs://req.json", keccak256("req"));
        vm.prank(clientA);
        vm.expectRevert();
        validation.submitValidation(requestId, true, "ipfs://res.json", keccak256("res"));

        vm.prank(validator);
        validation.submitValidation(requestId, true, "ipfs://res.json", keccak256("res"));

        (uint256 gotAgent, address gotValidator,,,, bool submitted, bool passed,,,,) =
            validation.getValidation(requestId);
        assertEq(gotAgent, agentId);
        assertEq(gotValidator, validator);
        assertTrue(submitted);
        assertTrue(passed);

        vm.prank(validator);
        vm.expectRevert(abi.encodeWithSelector(ValidationRegistry.AlreadySubmitted.selector, requestId));
        validation.submitValidation(requestId, false, "", bytes32(0));

        vm.expectRevert();
        validation.requestValidation(999, validator, "", bytes32(0));
        vm.expectRevert();
        validation.getValidation(keccak256("nope"));
    }

    /// G9: duplicate clients are deduplicated; >64 clients revert.
    function testSummaryDedupesClientsAndCapsLength() public {
        vm.prank(clientA);
        reputation.giveFeedback(agentId, 10, 0, "", "", "", "", bytes32(0));
        vm.prank(clientB);
        reputation.giveFeedback(agentId, 20, 0, "", "", "", "", bytes32(0));
        address[] memory dup = new address[](4);
        dup[0] = clientA;
        dup[1] = clientA;
        dup[2] = clientB;
        dup[3] = clientA;
        (uint64 count, int128 value,) = reputation.getSummary(agentId, dup, "", "");
        assertEq(count, 2);
        assertEq(value, 30);

        address[] memory tooMany = new address[](65);
        for (uint256 i = 0; i < tooMany.length; i++) tooMany[i] = clientA;
        vm.expectRevert(
            abi.encodeWithSelector(ReputationRegistry.SummaryTooManyClients.selector, uint256(65), uint256(64))
        );
        reputation.getSummary(agentId, tooMany, "", "");
    }

    /// G10: validator must not be the agent owner, wallet, or requester.
    function testValidationSelfDealingReverts() public {
        address[3] memory bad = [agentOwner, agentWallet, address(this)];
        for (uint256 i = 0; i < bad.length; i++) {
            vm.expectRevert(
                abi.encodeWithSelector(ValidationRegistry.SelfValidationForbidden.selector, agentId, bad[i])
            );
            validation.requestValidation(agentId, bad[i], "", bytes32(0));
        }
        // Independent validator still works.
        bytes32 id = validation.requestValidation(agentId, validator, "", bytes32(0));
        assertTrue(id != bytes32(0));
    }

    /// initialize() must not be front-runnable: only the deployer may wire
    /// the identity registry, exactly once.
    function testValidationInitializeDeployerOnly() public {
        ValidationRegistry fresh = new ValidationRegistry();
        assertEq(fresh.deployer(), address(this));
        vm.prank(clientA);
        vm.expectRevert(abi.encodeWithSelector(ValidationRegistry.NotDeployer.selector, clientA));
        fresh.initialize(address(identity));
        fresh.initialize(address(identity));
        assertEq(fresh.getIdentityRegistry(), address(identity));
    }
}
