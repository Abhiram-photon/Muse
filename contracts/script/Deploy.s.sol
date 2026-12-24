// SPDX-License-Identifier: MIT
pragma solidity 0.8.39;

import {Script, console2} from "forge-std/Script.sol";
import {MockUSDC} from "../src/MockUSDC.sol";
import {IdentityRegistry, ReputationRegistry, ValidationRegistry} from "../src/ERC8004Registries.sol";
import {AllowanceVault} from "../src/AllowanceVault.sol";

/// @notice Deploys MockUSDC, the three ERC-8004 registries and AllowanceVault
///         to local Anvil (chainId 31337), wires ValidationRegistry to the
///         IdentityRegistry, and writes deployments/local.json in the exact
///         INTERFACES.md format:
///         {"chainId":31337,"mockUsdc":"0x...","identityRegistry":"0x...",
///          "reputationRegistry":"0x...","validationRegistry":"0x...",
///          "allowanceVault":"0x..."}
/// @dev Broadcaster: OPERATOR_PRIVATE_KEY env var, defaulting to the public
///      Anvil account-0 dev key (local only, never a real key).
///      Run: forge script script/Deploy.s.sol --rpc-url http://127.0.0.1:8545 --broadcast
contract Deploy is Script {
    uint256 internal constant ANVIL_ACCT0_KEY =
        0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80;
    address internal constant OPERATOR = 0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266;

    function run() external {
        uint256 deployerKey = vm.envOr("OPERATOR_PRIVATE_KEY", ANVIL_ACCT0_KEY);
        vm.startBroadcast(deployerKey);

        MockUSDC usdc = new MockUSDC();
        IdentityRegistry identity = new IdentityRegistry();
        ReputationRegistry reputation = new ReputationRegistry(address(identity));
        ValidationRegistry validation = new ValidationRegistry();
        validation.initialize(address(identity));
        AllowanceVault vault = new AllowanceVault(address(usdc), OPERATOR);

        vm.stopBroadcast();

        string memory json = string.concat(
            '{"chainId":',
            vm.toString(block.chainid),
            ',"mockUsdc":"',
            vm.toString(address(usdc)),
            '","identityRegistry":"',
            vm.toString(address(identity)),
            '","reputationRegistry":"',
            vm.toString(address(reputation)),
            '","validationRegistry":"',
            vm.toString(address(validation)),
            '","allowanceVault":"',
            vm.toString(address(vault)),
            '"}'
        );
        vm.writeFile("./deployments/local.json", json);

        console2.log("MockUSDC          ", address(usdc));
        console2.log("IdentityRegistry  ", address(identity));
        console2.log("ReputationRegistry", address(reputation));
        console2.log("ValidationRegistry", address(validation));
        console2.log("AllowanceVault    ", address(vault));
        console2.log("Wrote ./deployments/local.json");
    }
}
