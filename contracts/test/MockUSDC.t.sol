// SPDX-License-Identifier: MIT
pragma solidity 0.8.39;

import {Test} from "forge-std/Test.sol";
import {MockUSDC} from "../src/MockUSDC.sol";

contract MockUSDCTest is Test {
    MockUSDC internal usdc;
    address internal alice;
    uint256 internal aliceKey;
    address internal bob = makeAddr("bob");
    address internal carol = makeAddr("carol");

    uint256 internal constant SECP256K1N =
        0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEBAAEDCE6AF48A03BBFD25E8CD0364141;

    function setUp() public {
        vm.warp(1_700_000_000);
        usdc = new MockUSDC();
        (alice, aliceKey) = makeAddrAndKey("alice");
        usdc.mint(alice, 1_000_000_000);
    }

    function _signTransfer(
        uint256 key,
        address from,
        address to,
        uint256 value,
        uint256 validAfter,
        uint256 validBefore,
        bytes32 nonce,
        bytes32 domainSeparator
    ) internal pure returns (bytes memory) {
        bytes32 structHash = keccak256(
            abi.encode(
                keccak256(
                    "TransferWithAuthorization(address from,address to,uint256 value,uint256 validAfter,uint256 validBefore,bytes32 nonce)"
                ),
                from,
                to,
                value,
                validAfter,
                validBefore,
                nonce
            )
        );
        bytes32 digest = keccak256(abi.encodePacked("\x19\x01", domainSeparator, structHash));
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(key, digest);
        return abi.encodePacked(r, s, v);
    }

    function _auth(address to, uint256 value, bytes32 nonce) internal view returns (bytes memory) {
        return _signTransfer(
            aliceKey, alice, to, value, 0, block.timestamp + 3600, nonce, usdc.DOMAIN_SEPARATOR()
        );
    }

    function testMetadataAndErc20() public {
        assertEq(usdc.name(), "Mock USD Coin");
        assertEq(usdc.symbol(), "mUSDC");
        assertEq(usdc.decimals(), 6);
        vm.prank(alice);
        assertTrue(usdc.transfer(bob, 500));
        assertEq(usdc.balanceOf(bob), 500);
        vm.prank(alice);
        usdc.approve(carol, 300);
        vm.prank(carol);
        assertTrue(usdc.transferFrom(alice, bob, 300));
        assertEq(usdc.allowance(alice, carol), 0);
        vm.prank(bob);
        vm.expectRevert();
        usdc.mint(bob, 1); // owner-only
    }

    function testTransferWithAuthorizationHappyPath() public {
        bytes32 nonce = keccak256("n1");
        bytes memory sig = _auth(bob, 2000, nonce);
        // Submitted by an unrelated third party.
        vm.prank(carol);
        usdc.transferWithAuthorization(alice, bob, 2000, 0, block.timestamp + 3600, nonce, sig);
        assertEq(usdc.balanceOf(bob), 2000);
        assertTrue(usdc.authorizationState(alice, nonce));
    }

    function testReplayReverts() public {
        bytes32 nonce = keccak256("n2");
        bytes memory sig = _auth(bob, 2000, nonce);
        usdc.transferWithAuthorization(alice, bob, 2000, 0, block.timestamp + 3600, nonce, sig);
        vm.expectRevert(
            abi.encodeWithSelector(MockUSDC.AuthorizationAlreadyUsed.selector, alice, nonce)
        );
        usdc.transferWithAuthorization(alice, bob, 2000, 0, block.timestamp + 3600, nonce, sig);
    }

    function testExpiredAndNotYetValidRevert() public {
        bytes32 nonce = keccak256("n3");
        bytes memory sigExpired = _signTransfer(
            aliceKey, alice, bob, 1, 0, block.timestamp - 1, nonce, usdc.DOMAIN_SEPARATOR()
        );
        vm.expectRevert();
        usdc.transferWithAuthorization(alice, bob, 1, 0, block.timestamp - 1, nonce, sigExpired);

        bytes memory sigEarly = _signTransfer(
            aliceKey, alice, bob, 1, block.timestamp + 100, block.timestamp + 3600, nonce, usdc.DOMAIN_SEPARATOR()
        );
        vm.expectRevert();
        usdc.transferWithAuthorization(
            alice, bob, 1, block.timestamp + 100, block.timestamp + 3600, nonce, sigEarly
        );
        assertFalse(usdc.authorizationState(alice, nonce));
    }

    function testMalleableSReverts() public {
        bytes32 nonce = keccak256("n4");
        bytes memory sig = _auth(bob, 2000, nonce);
        bytes32 r;
        bytes32 s;
        uint8 v;
        assembly {
            r := mload(add(sig, 32))
            s := mload(add(sig, 64))
            v := byte(0, mload(add(sig, 96)))
        }
        bytes32 sMalleable = bytes32(SECP256K1N - uint256(s));
        uint8 vFlipped = v == 27 ? 28 : 27;
        bytes memory bad = abi.encodePacked(r, sMalleable, vFlipped);
        vm.expectRevert(MockUSDC.MalleableSignature.selector);
        usdc.transferWithAuthorization(alice, bob, 2000, 0, block.timestamp + 3600, nonce, bad);
    }

    function testWrongChainDomainSignatureReverts() public {
        bytes32 nonce = keccak256("n5");
        // Domain separator for chainId 1 instead of the current chain.
        bytes32 wrongDomain = keccak256(
            abi.encode(
                keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"),
                keccak256(bytes("Mock USD Coin")),
                keccak256(bytes("2")),
                uint256(1),
                address(usdc)
            )
        );
        bytes memory sig = _signTransfer(aliceKey, alice, bob, 2000, 0, block.timestamp + 3600, nonce, wrongDomain);
        vm.expectRevert(MockUSDC.InvalidSignature.selector);
        usdc.transferWithAuthorization(alice, bob, 2000, 0, block.timestamp + 3600, nonce, sig);

        // Wrong verifying contract (another MockUSDC instance) also fails.
        MockUSDC other = new MockUSDC();
        bytes memory sig2 =
            _signTransfer(aliceKey, alice, bob, 2000, 0, block.timestamp + 3600, nonce, other.DOMAIN_SEPARATOR());
        vm.expectRevert(MockUSDC.InvalidSignature.selector);
        usdc.transferWithAuthorization(alice, bob, 2000, 0, block.timestamp + 3600, nonce, sig2);
    }

    function testReceiveWithAuthorizationOnlyPayee() public {
        bytes32 nonce = keccak256("n6");
        bytes32 structHash = keccak256(
            abi.encode(
                keccak256(
                    "ReceiveWithAuthorization(address from,address to,uint256 value,uint256 validAfter,uint256 validBefore,bytes32 nonce)"
                ),
                alice,
                bob,
                uint256(777),
                uint256(0),
                block.timestamp + 3600,
                nonce
            )
        );
        bytes32 digest = keccak256(abi.encodePacked("\x19\x01", usdc.DOMAIN_SEPARATOR(), structHash));
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(aliceKey, digest);
        bytes memory sig = abi.encodePacked(r, s, v);

        vm.prank(carol);
        vm.expectRevert(abi.encodeWithSelector(MockUSDC.CallerMustBePayee.selector, carol, bob));
        usdc.receiveWithAuthorization(alice, bob, 777, 0, block.timestamp + 3600, nonce, sig);

        vm.prank(bob);
        usdc.receiveWithAuthorization(alice, bob, 777, 0, block.timestamp + 3600, nonce, sig);
        assertEq(usdc.balanceOf(bob), 777);
    }

    function testTamperedValueReverts() public {
        bytes32 nonce = keccak256("n7");
        bytes memory sig = _auth(bob, 2000, nonce);
        vm.expectRevert(MockUSDC.InvalidSignature.selector);
        usdc.transferWithAuthorization(alice, bob, 2001, 0, block.timestamp + 3600, nonce, sig);
    }

    function testFuzzTransferWithAuthorization(uint256 value, bytes32 nonce) public {
        value = bound(value, 1, 1_000_000_000);
        bytes memory sig = _auth(bob, value, nonce);
        usdc.transferWithAuthorization(alice, bob, value, 0, block.timestamp + 3600, nonce, sig);
        assertEq(usdc.balanceOf(bob), value);
        assertEq(usdc.balanceOf(alice), 1_000_000_000 - value);
    }
}
