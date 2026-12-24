// SPDX-License-Identifier: MIT
pragma solidity 0.8.39;

import {Script, console2} from "forge-std/Script.sol";
import {MockUSDC} from "../src/MockUSDC.sol";
import {IdentityRegistry} from "../src/ERC8004Registries.sol";
import {AllowanceVault} from "../src/AllowanceVault.sol";

/// @notice Seeds a deployed AegisGraph stack (reads deployments/local.json):
///         mints MockUSDC to the Anvil dev accounts, registers three agents
///         (normal / rogue / sybil-leader), configures vault caps
///         (per-tx $1, hourly $5, daily $20 in 6dp atomic units), allowlists
///         the seller for each agent, and deposits $100 of vault balance per
///         agent for upto escrows. Run once after Deploy.s.sol:
///         forge script script/Seed.s.sol --rpc-url http://127.0.0.1:8545 --broadcast
/// @dev All seed txs broadcast from the operator (Anvil acct0), so the
///      operator owns the three identity NFTs while each agent's
///      agentWallet is its own dev account. Broadcaster key:
///      OPERATOR_PRIVATE_KEY env var, defaulting to the public Anvil
///      account-0 dev key (local only).
contract Seed is Script {
    uint256 internal constant ANVIL_ACCT0_KEY =
        0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80;

    address internal constant OPERATOR = 0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266;
    address internal constant NORMAL_AGENT = 0x70997970C51812dc3A010C7d01b50e0d17dc79C8;
    address internal constant SELLER = 0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC;
    address internal constant ROGUE_AGENT = 0x90F79bf6EB2c4f870365E785982E1f101E93b906;
    address internal constant SYBIL_LEADER = 0x15d34AAf54267DB7D7c367839AAf71A00a2C6A65;

    uint256 internal constant PER_TX_CAP = 1_000_000; // $1.00
    uint256 internal constant HOURLY_CAP = 5_000_000; // $5.00
    uint256 internal constant DAILY_CAP = 20_000_000; // $20.00
    uint256 internal constant VAULT_DEPOSIT = 100_000_000; // $100.00

    function run() external {
        string memory json = vm.readFile("./deployments/local.json");
        MockUSDC usdc = MockUSDC(vm.parseJsonAddress(json, ".mockUsdc"));
        IdentityRegistry identity = IdentityRegistry(vm.parseJsonAddress(json, ".identityRegistry"));
        AllowanceVault vault = AllowanceVault(vm.parseJsonAddress(json, ".allowanceVault"));

        uint256 operatorKey = vm.envOr("OPERATOR_PRIVATE_KEY", ANVIL_ACCT0_KEY);
        vm.startBroadcast(operatorKey);

        // Mint operating balances (6dp atomic units).
        usdc.mint(OPERATOR, 10_000_000_000); // $10,000
        usdc.mint(NORMAL_AGENT, 1_000_000_000); // $1,000
        usdc.mint(SELLER, 100_000_000); // $100
        usdc.mint(ROGUE_AGENT, 1_000_000_000); // $1,000
        usdc.mint(SYBIL_LEADER, 1_000_000_000); // $1,000

        // Register the three demo agents.
        uint256 normalId = identity.register("ipfs://aegis/agents/normal.json", NORMAL_AGENT);
        uint256 rogueId = identity.register("ipfs://aegis/agents/rogue.json", ROGUE_AGENT);
        uint256 sybilId = identity.register("ipfs://aegis/agents/sybil-leader.json", SYBIL_LEADER);

        // Configure vault caps, allowlist the seller, fund escrow balance.
        address[3] memory agents = [NORMAL_AGENT, ROGUE_AGENT, SYBIL_LEADER];
        usdc.approve(address(vault), VAULT_DEPOSIT * 3);
        for (uint256 i = 0; i < agents.length; i++) {
            vault.configureAgent(agents[i], PER_TX_CAP, HOURLY_CAP, DAILY_CAP);
            vault.setSellerAllowed(agents[i], SELLER, true);
            vault.deposit(agents[i], VAULT_DEPOSIT);
        }

        vm.stopBroadcast();

        console2.log("normal agentId     ", normalId);
        console2.log("rogue agentId      ", rogueId);
        console2.log("sybil-leader agentId", sybilId);
        console2.log("Seed complete.");
    }
}
