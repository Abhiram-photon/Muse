// SPDX-License-Identifier: MIT
pragma solidity 0.8.39;

/// @notice Minimal view of IdentityRegistry used by the other registries.
interface IIdentityRegistry {
    function ownerOf(uint256 tokenId) external view returns (address);
    function getApproved(uint256 tokenId) external view returns (address);
    function isApprovedForAll(address owner, address operator) external view returns (bool);
    function agentWallet(uint256 agentId) external view returns (address);
    function totalAgents() external view returns (uint256);
}

interface IERC721Receiver {
    function onERC721Received(address operator, address from, uint256 tokenId, bytes calldata data)
        external
        returns (bytes4);
}

/// @title IdentityRegistry
/// @notice ERC-8004-style agent identity registry: a dependency-free ERC-721
///         ("Aegis Agent Identity" / "AGENT") where each token is an agent.
///         tokenURI == agentURI. Agent ids start at 1 and never reuse.
contract IdentityRegistry is IIdentityRegistry {
    string public constant name = "Aegis Agent Identity";
    string public constant symbol = "AGENT";

    uint256 private _nextAgentId = 1;

    mapping(uint256 => address) private _owners;
    mapping(address => uint256) private _balances;
    mapping(uint256 => address) private _tokenApprovals;
    mapping(address => mapping(address => bool)) private _operatorApprovals;
    mapping(uint256 => string) private _agentURIs;
    mapping(uint256 => address) private _agentWallets;

    event Transfer(address indexed from, address indexed to, uint256 indexed tokenId);
    event Approval(address indexed owner, address indexed approved, uint256 indexed tokenId);
    event ApprovalForAll(address indexed owner, address indexed operator, bool approved);
    event AgentRegistered(uint256 indexed agentId, address indexed owner, address agentWallet, string agentURI);
    event AgentWalletUpdated(uint256 indexed agentId, address indexed agentWallet);
    event AgentURIUpdated(uint256 indexed agentId, string agentURI);

    error ZeroAddress();
    error NonexistentAgent(uint256 agentId);
    error NotOwnerOrApproved(address caller, uint256 agentId);
    error TransferFromIncorrectOwner(address from, uint256 agentId);
    error UnsafeRecipient(address to);

    // --------------------------------------------------------------- registry
    /// @notice Register a new agent owned by msg.sender.
    /// @param agentURI_ Agent card URI (also the ERC-721 tokenURI).
    /// @param agentWallet_ Wallet the agent pays from; address(0) defaults
    ///        to msg.sender.
    /// @return agentId The newly minted agent id (starts at 1).
    function register(string calldata agentURI_, address agentWallet_) external returns (uint256 agentId) {
        agentId = _nextAgentId++;
        address wallet = agentWallet_ == address(0) ? msg.sender : agentWallet_;
        _owners[agentId] = msg.sender;
        _balances[msg.sender] += 1;
        _agentURIs[agentId] = agentURI_;
        _agentWallets[agentId] = wallet;
        emit Transfer(address(0), msg.sender, agentId);
        emit AgentRegistered(agentId, msg.sender, wallet, agentURI_);
    }

    function totalAgents() external view override returns (uint256) {
        return _nextAgentId - 1;
    }

    function agentURI(uint256 agentId) external view returns (string memory) {
        _requireExists(agentId);
        return _agentURIs[agentId];
    }

    function agentWallet(uint256 agentId) external view override returns (address) {
        _requireExists(agentId);
        return _agentWallets[agentId];
    }

    /// @notice Owner or approved operator only.
    function setAgentWallet(uint256 agentId, address newWallet) external {
        _requireOwnerOrApproved(agentId);
        if (newWallet == address(0)) revert ZeroAddress();
        _agentWallets[agentId] = newWallet;
        emit AgentWalletUpdated(agentId, newWallet);
    }

    /// @notice Owner or approved operator only.
    function setAgentURI(uint256 agentId, string calldata newURI) external {
        _requireOwnerOrApproved(agentId);
        _agentURIs[agentId] = newURI;
        emit AgentURIUpdated(agentId, newURI);
    }

    /// @notice CAIP-style global id: "eip155:<chainId>:<lowercase address>".
    function globalRegistryId() external view returns (string memory) {
        return string.concat("eip155:", _uintToString(block.chainid), ":", _addressToHexString(address(this)));
    }

    // ---------------------------------------------------------------- ERC-721
    function balanceOf(address owner_) external view returns (uint256) {
        if (owner_ == address(0)) revert ZeroAddress();
        return _balances[owner_];
    }

    function ownerOf(uint256 tokenId) public view override returns (address) {
        address owner_ = _owners[tokenId];
        if (owner_ == address(0)) revert NonexistentAgent(tokenId);
        return owner_;
    }

    function tokenURI(uint256 tokenId) external view returns (string memory) {
        _requireExists(tokenId);
        return _agentURIs[tokenId];
    }

    function approve(address to, uint256 tokenId) external {
        address owner_ = ownerOf(tokenId);
        if (msg.sender != owner_ && !_operatorApprovals[owner_][msg.sender]) {
            revert NotOwnerOrApproved(msg.sender, tokenId);
        }
        _tokenApprovals[tokenId] = to;
        emit Approval(owner_, to, tokenId);
    }

    function getApproved(uint256 tokenId) public view override returns (address) {
        _requireExists(tokenId);
        return _tokenApprovals[tokenId];
    }

    function setApprovalForAll(address operator, bool approved) external {
        if (operator == address(0)) revert ZeroAddress();
        _operatorApprovals[msg.sender][operator] = approved;
        emit ApprovalForAll(msg.sender, operator, approved);
    }

    function isApprovedForAll(address owner_, address operator) public view override returns (bool) {
        return _operatorApprovals[owner_][operator];
    }

    function transferFrom(address from, address to, uint256 tokenId) public {
        _transfer(from, to, tokenId);
    }

    function safeTransferFrom(address from, address to, uint256 tokenId) external {
        _transfer(from, to, tokenId);
        _checkReceiver(from, to, tokenId, "");
    }

    function safeTransferFrom(address from, address to, uint256 tokenId, bytes calldata data) external {
        _transfer(from, to, tokenId);
        _checkReceiver(from, to, tokenId, data);
    }

    /// @notice ERC-165: ERC165 (0x01ffc9a7), ERC721 (0x80ac58cd),
    ///         ERC721Metadata (0x5b5e139f).
    function supportsInterface(bytes4 interfaceId) external pure returns (bool) {
        return interfaceId == 0x01ffc9a7 || interfaceId == 0x80ac58cd || interfaceId == 0x5b5e139f;
    }

    function _transfer(address from, address to, uint256 tokenId) internal {
        address owner_ = ownerOf(tokenId);
        if (owner_ != from) revert TransferFromIncorrectOwner(from, tokenId);
        if (to == address(0)) revert ZeroAddress();
        if (msg.sender != owner_ && msg.sender != _tokenApprovals[tokenId] && !_operatorApprovals[owner_][msg.sender]) {
            revert NotOwnerOrApproved(msg.sender, tokenId);
        }
        delete _tokenApprovals[tokenId];
        unchecked {
            _balances[from] -= 1;
            _balances[to] += 1;
        }
        _owners[tokenId] = to;
        emit Transfer(from, to, tokenId);
    }

    function _checkReceiver(address from, address to, uint256 tokenId, bytes memory data) internal {
        if (to.code.length == 0) return;
        try IERC721Receiver(to).onERC721Received(msg.sender, from, tokenId, data) returns (bytes4 retval) {
            if (retval != IERC721Receiver.onERC721Received.selector) revert UnsafeRecipient(to);
        } catch {
            revert UnsafeRecipient(to);
        }
    }

    function _requireExists(uint256 agentId) internal view {
        if (_owners[agentId] == address(0)) revert NonexistentAgent(agentId);
    }

    function _requireOwnerOrApproved(uint256 agentId) internal view {
        address owner_ = ownerOf(agentId);
        if (msg.sender != owner_ && msg.sender != _tokenApprovals[agentId] && !_operatorApprovals[owner_][msg.sender]) {
            revert NotOwnerOrApproved(msg.sender, agentId);
        }
    }

    function _uintToString(uint256 value) internal pure returns (string memory) {
        if (value == 0) return "0";
        uint256 digits = 0;
        for (uint256 t = value; t != 0; t /= 10) {
            digits++;
        }
        bytes memory buf = new bytes(digits);
        while (value != 0) {
            buf[--digits] = bytes1(uint8(48 + (value % 10)));
            value /= 10;
        }
        return string(buf);
    }

    function _addressToHexString(address account) internal pure returns (string memory) {
        bytes memory buf = new bytes(42);
        buf[0] = "0";
        buf[1] = "x";
        bytes memory hexChars = "0123456789abcdef";
        uint160 value = uint160(account);
        for (uint256 i = 0; i < 20; i++) {
            uint8 b = uint8(value >> (8 * (19 - i)));
            buf[2 + 2 * i] = hexChars[b >> 4];
            buf[3 + 2 * i] = hexChars[b & 0x0f];
        }
        return string(buf);
    }
}

/// @title ReputationRegistry
/// @notice ERC-8004-style feedback registry. Self-feedback by the agent
///         owner, an approved operator, or the agent wallet reverts.
///         Summaries normalize mixed valueDecimals to the maximum decimals
///         present among the included (non-revoked) entries.
contract ReputationRegistry {
    IIdentityRegistry public immutable identityRegistry;

    struct Feedback {
        int128 value;
        uint8 valueDecimals;
        string tag1;
        string tag2;
        string endpoint;
        string feedbackURI;
        bytes32 feedbackHash;
        bool revoked;
        uint256 timestamp;
    }

    mapping(uint256 => mapping(address => Feedback[])) private _feedback;
    mapping(uint256 => address[]) private _clients;
    mapping(uint256 => mapping(address => bool)) private _knownClient;

    event FeedbackGiven(
        uint256 indexed agentId, address indexed client, uint64 index, int128 value, uint8 valueDecimals
    );
    event FeedbackRevoked(uint256 indexed agentId, address indexed client, uint64 index);

    error ZeroAddress();
    error UnknownAgent(uint256 agentId);
    error SelfFeedbackForbidden(uint256 agentId, address caller);
    error InvalidValueDecimals(uint8 valueDecimals);
    error FeedbackIndexOutOfBounds(uint256 agentId, address client, uint64 index);
    error FeedbackAlreadyRevoked(uint256 agentId, address client, uint64 index);
    error SummaryOverflow();
    error SummaryTooManyClients(uint256 provided, uint256 maxClients);

    /// @notice Hard cap on clients scanned per getSummary call (bounds
    ///         the view's gas); duplicate client entries are deduplicated.
    uint256 public constant MAX_SUMMARY_CLIENTS = 64;

    constructor(address identityRegistry_) {
        if (identityRegistry_ == address(0)) revert ZeroAddress();
        identityRegistry = IIdentityRegistry(identityRegistry_);
    }

    /// @notice Leave feedback for an agent. Caller must not be the agent
    ///         owner, an approved operator for the agent, or the agent wallet.
    function giveFeedback(
        uint256 agentId,
        int128 value,
        uint8 valueDecimals,
        string calldata tag1,
        string calldata tag2,
        string calldata endpoint,
        string calldata feedbackURI,
        bytes32 feedbackHash
    ) external {
        if (valueDecimals > 18) revert InvalidValueDecimals(valueDecimals);
        _requireNotSelfFeedback(agentId);
        if (!_knownClient[agentId][msg.sender]) {
            _knownClient[agentId][msg.sender] = true;
            _clients[agentId].push(msg.sender);
        }
        uint64 index = uint64(_feedback[agentId][msg.sender].length);
        _feedback[agentId][msg.sender].push(
            Feedback({
                value: value,
                valueDecimals: valueDecimals,
                tag1: tag1,
                tag2: tag2,
                endpoint: endpoint,
                feedbackURI: feedbackURI,
                feedbackHash: feedbackHash,
                revoked: false,
                timestamp: block.timestamp
            })
        );
        emit FeedbackGiven(agentId, msg.sender, index, value, valueDecimals);
    }

    /// @notice Full feedback entry. Reverts if index is out of bounds.
    function getFeedback(uint256 agentId, address client, uint64 index)
        external
        view
        returns (
            int128 value,
            uint8 valueDecimals,
            string memory tag1,
            string memory tag2,
            string memory endpoint,
            string memory feedbackURI,
            bytes32 feedbackHash,
            bool revoked,
            uint256 timestamp
        )
    {
        Feedback storage f = _entry(agentId, client, index);
        return
            (
                f.value,
                f.valueDecimals,
                f.tag1,
                f.tag2,
                f.endpoint,
                f.feedbackURI,
                f.feedbackHash,
                f.revoked,
                f.timestamp
            );
    }

    function feedbackCount(uint256 agentId, address client) external view returns (uint64) {
        return uint64(_feedback[agentId][client].length);
    }

    /// @notice Aggregate non-revoked feedback. An empty `clients` array means
    ///         all known clients; an empty tag1/tag2 is a wildcard, otherwise
    ///         entries must match exactly. Values are normalized to the
    ///         maximum valueDecimals among included entries, so e.g. 150 at
    ///         2dp (1.50) + 2 at 0dp (2) = 350 at 2dp.
    function getSummary(uint256 agentId, address[] calldata clients, string calldata tag1, string calldata tag2)
        external
        view
        returns (uint64 count, int128 summaryValue, uint8 summaryValueDecimals)
    {
        // Unknown agent reverts even for an empty summary.
        try identityRegistry.ownerOf(agentId) returns (address) {}
        catch {
            revert UnknownAgent(agentId);
        }
        if (clients.length > MAX_SUMMARY_CLIENTS) {
            revert SummaryTooManyClients(clients.length, MAX_SUMMARY_CLIENTS);
        }
        address[] memory scan = clients.length == 0 ? _clients[agentId] : _dedupe(clients);
        if (scan.length > MAX_SUMMARY_CLIENTS) {
            revert SummaryTooManyClients(scan.length, MAX_SUMMARY_CLIENTS);
        }
        uint8 maxDecimals = _maxDecimals(agentId, scan, tag1, tag2);
        (uint64 n, int256 total) = _sumNormalized(agentId, scan, tag1, tag2, maxDecimals);
        if (total > type(int128).max || total < type(int128).min) revert SummaryOverflow();
        return (n, int128(total), maxDecimals);
    }

    function _maxDecimals(uint256 agentId, address[] memory scan, string calldata tag1, string calldata tag2)
        internal
        view
        returns (uint8 maxDecimals)
    {
        for (uint256 i = 0; i < scan.length; i++) {
            Feedback[] storage entries = _feedback[agentId][scan[i]];
            for (uint256 j = 0; j < entries.length; j++) {
                if (_included(entries[j], tag1, tag2) && entries[j].valueDecimals > maxDecimals) {
                    maxDecimals = entries[j].valueDecimals;
                }
            }
        }
    }

    function _sumNormalized(
        uint256 agentId,
        address[] memory scan,
        string calldata tag1,
        string calldata tag2,
        uint8 maxDecimals
    ) internal view returns (uint64 n, int256 total) {
        for (uint256 i = 0; i < scan.length; i++) {
            Feedback[] storage entries = _feedback[agentId][scan[i]];
            for (uint256 j = 0; j < entries.length; j++) {
                Feedback storage f = entries[j];
                if (!_included(f, tag1, tag2)) continue;
                total += int256(f.value) * int256(10 ** uint256(maxDecimals - f.valueDecimals));
                n++;
            }
        }
    }

    /// @notice Revoke one of the caller's own feedback entries; revoked
    ///         entries are excluded from summaries.
    function revokeFeedback(uint256 agentId, uint64 index) external {
        Feedback storage f = _entry(agentId, msg.sender, index);
        if (f.revoked) revert FeedbackAlreadyRevoked(agentId, msg.sender, index);
        f.revoked = true;
        emit FeedbackRevoked(agentId, msg.sender, index);
    }

    function _requireNotSelfFeedback(uint256 agentId) internal view {
        address owner_ = address(0);
        try identityRegistry.ownerOf(agentId) returns (address o) {
            owner_ = o;
        } catch {
            revert UnknownAgent(agentId);
        }
        if (
            msg.sender == owner_ || msg.sender == identityRegistry.getApproved(agentId)
                || identityRegistry.isApprovedForAll(owner_, msg.sender)
                || msg.sender == identityRegistry.agentWallet(agentId)
        ) {
            revert SelfFeedbackForbidden(agentId, msg.sender);
        }
    }

    function _entry(uint256 agentId, address client, uint64 index) internal view returns (Feedback storage) {
        Feedback[] storage entries = _feedback[agentId][client];
        if (index >= entries.length) revert FeedbackIndexOutOfBounds(agentId, client, index);
        return entries[index];
    }

    function _included(Feedback storage f, string calldata tag1, string calldata tag2) internal view returns (bool) {
        if (f.revoked) return false;
        if (bytes(tag1).length != 0 && keccak256(bytes(f.tag1)) != keccak256(bytes(tag1))) return false;
        if (bytes(tag2).length != 0 && keccak256(bytes(f.tag2)) != keccak256(bytes(tag2))) return false;
        return true;
    }

    /// @dev Copy with duplicates removed (first occurrence wins), so a
    ///      repeated client cannot double-count its feedback.
    function _dedupe(address[] calldata src) internal pure returns (address[] memory dst) {
        dst = new address[](src.length);
        uint256 n = 0;
        for (uint256 i = 0; i < src.length; i++) {
            bool seen = false;
            for (uint256 j = 0; j < n; j++) {
                if (dst[j] == src[i]) {
                    seen = true;
                    break;
                }
            }
            if (!seen) dst[n++] = src[i];
        }
        assembly {
            mstore(dst, n)
        }
    }
}

/// @title ValidationRegistry
/// @notice ERC-8004-style validation registry. initialize() wires the
///         identity registry exactly once; only the named validator may
///         submit an attestation for a request, exactly once.
contract ValidationRegistry {
    IIdentityRegistry private _identityRegistry;
    bool private _initialized;
    /// @notice Deployer recorded at construction; only it may initialize,
    ///         so initialize() cannot be front-run between deployment and
    ///         wiring to point the registry at an attacker identity contract.
    address public immutable deployer;

    constructor() {
        deployer = msg.sender;
    }
    uint256 private _requestNonce;

    struct Validation {
        uint256 agentId;
        address validator;
        address requester;
        string requestURI;
        bytes32 requestHash;
        bool submitted;
        bool passed;
        string responseURI;
        bytes32 responseHash;
        uint256 requestedAt;
        uint256 submittedAt;
    }

    mapping(bytes32 => Validation) private _validations;

    event Initialized(address indexed identityRegistry);
    event ValidationRequested(
        bytes32 indexed requestId, uint256 indexed agentId, address indexed validator, address requester
    );
    event ValidationSubmitted(bytes32 indexed requestId, address indexed validator, bool passed);

    error ZeroAddress();
    error NotDeployer(address caller);
    error AlreadyInitialized();
    error NotInitialized();
    error UnknownAgent(uint256 agentId);
    error UnknownRequest(bytes32 requestId);
    error NotValidator(address caller, bytes32 requestId);
    error AlreadySubmitted(bytes32 requestId);
    error SelfValidationForbidden(uint256 agentId, address validator);

    /// @notice Wire the identity registry. Deployer-only, exactly once.
    function initialize(address identityRegistry_) external {
        if (msg.sender != deployer) revert NotDeployer(msg.sender);
        if (_initialized) revert AlreadyInitialized();
        if (identityRegistry_ == address(0)) revert ZeroAddress();
        _initialized = true;
        _identityRegistry = IIdentityRegistry(identityRegistry_);
        emit Initialized(identityRegistry_);
    }

    function getIdentityRegistry() external view returns (address) {
        return address(_identityRegistry);
    }

    /// @notice Request validation of an agent by a named validator.
    /// @return requestId Unique id (bound to a monotone nonce).
    function requestValidation(uint256 agentId, address validator, string calldata requestURI, bytes32 requestHash)
        external
        returns (bytes32 requestId)
    {
        if (!_initialized) revert NotInitialized();
        if (validator == address(0)) revert ZeroAddress();
        address owner_ = address(0);
        try _identityRegistry.ownerOf(agentId) returns (address o) {
            owner_ = o;
        } catch {
            revert UnknownAgent(agentId);
        }
        // No self-dealing: the validator must be independent of the agent
        // (not its owner or wallet) and of the requester.
        if (validator == owner_ || validator == _identityRegistry.agentWallet(agentId) || validator == msg.sender) {
            revert SelfValidationForbidden(agentId, validator);
        }
        requestId = keccak256(abi.encode(agentId, validator, msg.sender, requestHash, _requestNonce++));
        Validation storage v = _validations[requestId];
        v.agentId = agentId;
        v.validator = validator;
        v.requester = msg.sender;
        v.requestURI = requestURI;
        v.requestHash = requestHash;
        v.requestedAt = block.timestamp;
        emit ValidationRequested(requestId, agentId, validator, msg.sender);
    }

    /// @notice Validator-only, single-shot attestation.
    function submitValidation(bytes32 requestId, bool passed, string calldata responseURI, bytes32 responseHash)
        external
    {
        Validation storage v = _validations[requestId];
        if (v.validator == address(0)) revert UnknownRequest(requestId);
        if (msg.sender != v.validator) revert NotValidator(msg.sender, requestId);
        if (v.submitted) revert AlreadySubmitted(requestId);
        v.submitted = true;
        v.passed = passed;
        v.responseURI = responseURI;
        v.responseHash = responseHash;
        v.submittedAt = block.timestamp;
        emit ValidationSubmitted(requestId, msg.sender, passed);
    }

    /// @notice Full validation record. Reverts for an unknown requestId.
    function getValidation(bytes32 requestId)
        external
        view
        returns (
            uint256 agentId,
            address validator,
            address requester,
            string memory requestURI,
            bytes32 requestHash,
            bool submitted,
            bool passed,
            string memory responseURI,
            bytes32 responseHash,
            uint256 requestedAt,
            uint256 submittedAt
        )
    {
        Validation storage v = _validations[requestId];
        if (v.validator == address(0)) revert UnknownRequest(requestId);
        return (
            v.agentId,
            v.validator,
            v.requester,
            v.requestURI,
            v.requestHash,
            v.submitted,
            v.passed,
            v.responseURI,
            v.responseHash,
            v.requestedAt,
            v.submittedAt
        );
    }
}
