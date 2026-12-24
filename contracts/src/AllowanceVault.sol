// SPDX-License-Identifier: MIT
pragma solidity 0.8.39;

/// @notice Minimal MockUSDC surface the vault depends on.
interface IMockUSDC {
    function transfer(address to, uint256 value) external returns (bool);
    function transferFrom(address from, address to, uint256 value) external returns (bool);
    function balanceOf(address account) external view returns (uint256);
    function DOMAIN_SEPARATOR() external view returns (bytes32);
    function authorizationState(address authorizer, bytes32 nonce) external view returns (bool);
    function transferWithAuthorization(
        address from,
        address to,
        uint256 value,
        uint256 validAfter,
        uint256 validBefore,
        bytes32 nonce,
        bytes calldata signature
    ) external;
}

/// @title AllowanceVault
/// @notice On-chain guardrail + settlement vault for x402 agent payments.
///
/// Roles:
///  - owner:    deployer; configures agents (sets cap CEILINGS), freezes,
///              manages seller lists, withdraws.
///  - operator: gateway/remediation key; freezes, manages seller lists, and
///              may setTrustTierCap only at or below the owner ceilings.
///  - agent:    the paying wallet; may deposit/withdraw (unfrozen), open
///              escrows, and sign EIP-3009 authorizations / vouchers.
///
/// Settlement:
///  - exact: settleExact checks frozen/allow-deny/caps BEFORE calling
///    MockUSDC.transferWithAuthorization(agent -> seller); funds move
///    directly from the agent wallet to the seller, never via the vault.
///  - upto: openEscrow locks funds from the agent's vault balance;
///    settleVoucher pays only the cumulative delta to the escrow seller
///    against the agent's EIP-712 voucher signature (domain
///    "AegisAllowanceVault"/"1"). Sequence must increase by exactly 1 and
///    cumulativeAmount must strictly increase and stay <= maxAmount, so
///    replay/over-claim is impossible and any third party may submit a
///    voucher safely (funds can only go to the escrow seller).
///    closeEscrow refunds the unspent remainder to the agent's vault
///    balance (after validBefore anyone may close; before that only the
///    agent, owner, or operator).
///
/// Rolling windows (documented approximation): hourly/daily spend uses a
/// window-start timestamp plus a spent counter; the counter resets when
/// block.timestamp >= windowStart + 1 hours / 1 days. This is a fixed
/// window anchored at the first spend after a reset, not a sliding window;
/// the gateway enforces exact rolling windows off-chain. Caps apply to the
/// settled amount (exact value, or voucher delta).
///
/// Seller lists: deny always wins. If an allowlist has been enabled for an
/// agent (setSellerAllowed(...,true) or setAllowlistEnabled), the seller
/// must be on it. Checks run at settle time for both schemes.
///
/// Reservations/session keys/HITL: reserveFunds hard-locks vault balance,
/// reserveExact locks an EIP-3009 authorization against wallet balance+caps,
/// reserveVoucher locks the next escrow delta; caps (and session call/spend
/// budgets) are charged at reservation time so concurrent locks cannot
/// over-commit. Held reservations are the HITL escrow state: only an
/// owner/operator approve makes them settleable, reject/expiry refunds.
/// Session keys are ephemeral policies (seller/tool scope, maxCalls,
/// maxSpend, expiry, instant revoke) enforced in every reserve path and
/// authorizable by the session key's own EIP-712 signature.
///
/// Safety: in-file reentrancy guard on every state-changing entry point,
/// checks-effects-interactions (counters/escrow state updated before token
/// calls; a reverting token call rolls the whole settlement back), custom
/// errors, and an event for every state change.
contract AllowanceVault {
    IMockUSDC public immutable usdc;
    address public owner;
    address public operator;

    // ------------------------------------------------------------- reentrancy
    uint256 private _guard = 1;

    error Reentrancy();

    modifier nonReentrant() {
        if (_guard != 1) revert Reentrancy();
        _guard = 2;
        _;
        _guard = 1;
    }

    // ------------------------------------------------------------------ state
    struct AgentConfig {
        bool configured;
        bool frozen;
        bool allowlistEnabled;
        uint256 balance; // vault-held USDC credited to the agent
        uint256 perTxCap; // effective caps (<= ceilings)
        uint256 hourlyCap;
        uint256 dailyCap;
        uint256 ceilingPerTxCap; // owner-set ceilings
        uint256 ceilingHourlyCap;
        uint256 ceilingDailyCap;
        uint256 hourWindowStart;
        uint256 spentHour;
        uint256 dayWindowStart;
        uint256 spentDay;
        uint256 reservedTotal; // sum of active/held reservation amounts
        uint256 walletReserved; // subset locked against the agent wallet (exact)
    }

    struct Escrow {
        address agent;
        address seller;
        uint256 maxAmount;
        uint256 settledAmount;
        uint64 lastSequence;
        uint256 validBefore;
        bool closed;
        uint256 pendingReservationId; // upto delta lock, 0 = none
    }

    mapping(address => AgentConfig) private _agents;
    mapping(address => mapping(address => bool)) public sellerAllowed;
    mapping(address => mapping(address => bool)) public sellerDenied;
    mapping(uint256 => Escrow) private _escrows;
    uint256 private _nextEscrowId = 1;

    // ------------------------------------------------- reservations (locks)
    /// @notice Lifecycle: Active -> Settled | Released; Held (HITL) ->
    ///         Active (approve) | Released (reject/timeout release).
    ///         Expiry is lazy: an Active/Held reservation past expiresAt
    ///         can never settle and anyone may release it for a refund.
    enum ReservationState {
        None,
        Active,
        Held,
        Settled,
        Released
    }
    /// @notice Where the locked funds came from (drives the refund path).
    enum ReservationSource {
        VaultBalance,
        ExactAuthorization,
        EscrowDelta
    }

    struct Reservation {
        address agent;
        address seller;
        uint256 amount;
        uint256 expiresAt;
        ReservationState state;
        ReservationSource source;
        bytes32 paymentRef; // caller idempotency reference, 0 = none
        uint256 sessionId; // 0 = not session-key authorized
        bytes32 toolHash;
        uint256 escrowId; // EscrowDelta only
        uint64 sequence; // EscrowDelta only
        uint256 cumulativeAmount; // EscrowDelta only
        uint256 validAfter; // ExactAuthorization only
        uint256 validBefore; // ExactAuthorization only
        bytes32 nonce; // ExactAuthorization only
        bytes signature; // ExactAuthorization only
        // Cap-window anchors charged at reservation time. A release may
        // refund a window counter only while that exact window is still
        // current; otherwise the refund would subtract from a later
        // window's spend (see _refundCaps).
        uint256 hourWindowStart;
        uint256 dayWindowStart;
    }

    /// @dev Memory parameter packs (avoids stack-too-deep on wide calls).
    struct ReserveParams {
        address agent;
        address seller;
        uint256 amount;
        uint256 ttlSeconds;
        bytes32 paymentRef;
        bool holdForApproval;
        uint256 sessionId;
        bytes32 toolHash;
    }

    struct ExactReserveParams {
        ReserveParams base;
        uint256 validAfter;
        uint256 validBefore;
        bytes32 nonce;
        bytes signature;
    }

    struct VoucherReserveParams {
        uint256 escrowId;
        uint64 sequence;
        uint256 cumulativeAmount;
        uint256 validBefore;
        bytes signature;
        uint256 ttlSeconds;
        bytes32 paymentRef;
        bool holdForApproval;
        uint256 sessionId;
        bytes32 toolHash;
    }

    mapping(uint256 => Reservation) private _reservations;
    uint256 private _nextReservationId = 1;
    mapping(bytes32 => uint256) public reservationByPaymentRef;
    mapping(address => mapping(bytes32 => uint256)) public reservationByNonce;

    uint256 public constant MAX_RESERVATION_TTL = 7 days;

    // ------------------------------------------------------- session keys
    struct SessionPolicy {
        address agent;
        address sessionKey;
        uint256 maxCalls;
        uint256 callsUsed;
        uint256 maxSpend;
        uint256 spent;
        uint256 expiresAt;
        bool revoked;
        bool exists;
        bool hasSellerScope;
        bool hasToolScope;
    }

    mapping(uint256 => SessionPolicy) private _sessions;
    uint256 private _nextSessionId = 1;
    /// @dev sessionKey -> sessionId of its live (non-revoked, unexpired)
    ///      registration; enforces one active policy per session key so
    ///      implicit session detection can never be ambiguous.
    mapping(address => uint256) private _activeSessionByKey;
    mapping(uint256 => mapping(address => bool)) public sessionSellerAllowed;
    mapping(uint256 => mapping(bytes32 => bool)) public sessionToolAllowed;
    mapping(address => mapping(bytes32 => bool)) private _sessionNonceUsed;

    uint256 public constant MAX_SESSION_DURATION = 30 days;

    /// @notice Upper bound on escrow lifetime: locked funds always become
    ///         refundable (anyone may close after validBefore) within 30d.
    uint256 public constant MAX_ESCROW_DURATION = 30 days;

    // ----------------------------------------------------------------- events
    event AgentConfigured(address indexed agent, uint256 perTxCap, uint256 hourlyCap, uint256 dailyCap);
    event TrustTierCapSet(address indexed agent, uint256 perTxCap, uint256 hourlyCap, uint256 dailyCap);
    event SellerAllowedSet(address indexed agent, address indexed seller, bool allowed);
    event SellerDeniedSet(address indexed agent, address indexed seller, bool denied);
    event AllowlistEnabledSet(address indexed agent, bool enabled);
    event AgentFrozen(address indexed agent, address indexed by);
    event AgentUnfrozen(address indexed agent, address indexed by);
    event Deposited(address indexed agent, address indexed from, uint256 amount);
    event Withdrawn(address indexed agent, address indexed by, uint256 amount);
    event ExactSettled(address indexed agent, address indexed seller, uint256 value, bytes32 nonce);
    event EscrowOpened(
        uint256 indexed escrowId, address indexed agent, address indexed seller, uint256 maxAmount, uint256 validBefore
    );
    event VoucherSettled(
        uint256 indexed escrowId, uint64 sequence, uint256 cumulativeAmount, uint256 delta, address indexed submitter
    );
    event EscrowClosed(uint256 indexed escrowId, uint256 refunded, address indexed by);
    event ReservationCreated(
        uint256 indexed reservationId,
        address indexed agent,
        address indexed seller,
        uint256 amount,
        uint256 expiresAt,
        bool held,
        bytes32 paymentRef,
        uint256 sessionId
    );
    event ReservationSettled(uint256 indexed reservationId, address indexed seller, uint256 amount);
    event ReservationReleased(uint256 indexed reservationId, address indexed by, uint256 refunded);
    event ReservationApproved(uint256 indexed reservationId, address indexed by);
    event SessionKeyRegistered(
        uint256 indexed sessionId,
        address indexed agent,
        address indexed sessionKey,
        uint256 maxCalls,
        uint256 maxSpend,
        uint256 expiresAt
    );
    event SessionKeyRevoked(uint256 indexed sessionId, address indexed by);
    event SessionKeyCharged(uint256 indexed sessionId, uint256 amount, uint256 callsUsed, uint256 spent);
    event OperatorUpdated(address indexed previousOperator, address indexed newOperator);
    event OwnershipTransferred(address indexed previousOwner, address indexed newOwner);

    // ----------------------------------------------------------------- errors
    error NotOwner(address caller);
    error NotOperator(address caller);
    error NotOwnerOrOperator(address caller);
    error NotAgentOwnerOrOperator(address caller);
    error ZeroAddress();
    error ZeroAmount();
    error AgentNotConfigured(address agent);
    error AgentFrozenError(address agent);
    error SellerDeniedError(address agent, address seller);
    error SellerNotAllowed(address agent, address seller);
    error PerTxCapExceeded(uint256 value, uint256 cap);
    error HourlyCapExceeded(uint256 spentPlusValue, uint256 cap);
    error DailyCapExceeded(uint256 spentPlusValue, uint256 cap);
    error CapExceedsCeiling(uint256 cap, uint256 ceiling);
    error InsufficientVaultBalance(address agent, uint256 balance, uint256 amount);
    error EscrowNotFound(uint256 escrowId);
    error EscrowAlreadyClosed(uint256 escrowId);
    error EscrowExpired(uint256 escrowId, uint256 validBefore);
    error InvalidValidBefore(uint256 validBefore);
    error InvalidSequence(uint64 expected, uint64 provided);
    error CumulativeNotIncreasing(uint256 settledAmount, uint256 cumulativeAmount);
    error CumulativeExceedsMax(uint256 cumulativeAmount, uint256 maxAmount);
    error InvalidVoucherSignature();
    error TokenTransferFailed();
    error EscrowNotClosable(uint256 escrowId, address caller);
    error ReservationNotFound(uint256 reservationId);
    error ReservationNotActive(uint256 reservationId, ReservationState state);
    error ReservationHeldError(uint256 reservationId);
    error ReservationExpired(uint256 reservationId, uint256 expiresAt);
    error InvalidReservationTtl(uint256 ttlSeconds);
    error DuplicatePaymentRef(bytes32 paymentRef, uint256 reservationId);
    error EscrowReservationPending(uint256 escrowId, uint256 reservationId);
    error SessionNotFound(uint256 sessionId);
    error SessionRevokedError(uint256 sessionId);
    error SessionExpiredError(uint256 sessionId, uint256 expiresAt);
    error SessionAgentMismatch(uint256 sessionId, address agent);
    error SessionSellerNotAllowed(uint256 sessionId, address seller);
    error SessionToolNotAllowed(uint256 sessionId, bytes32 toolHash);
    error SessionCallLimitExceeded(uint256 sessionId, uint256 maxCalls);
    error SessionSpendLimitExceeded(uint256 sessionId, uint256 spentPlusAmount, uint256 maxSpend);
    error InvalidSessionPolicy();
    error SessionKeyCollision(address sessionKey);
    error DuplicateActiveSessionKey(address sessionKey, uint256 sessionId);
    error InvalidSessionSignature();
    error SessionNonceReplay(address sessionKey, bytes32 nonce);
    error AuthorizationReserved(address agent, bytes32 nonce, uint256 reservationId);
    error InsufficientWalletBalance(address agent, uint256 available, uint256 amount);
    error InvalidAuthorizationSignature();
    error AuthorizationAlreadyUsed(address agent, bytes32 nonce);

    constructor(address usdc_, address operator_) {
        if (usdc_ == address(0) || operator_ == address(0)) revert ZeroAddress();
        usdc = IMockUSDC(usdc_);
        owner = msg.sender;
        operator = operator_;
        emit OwnershipTransferred(address(0), msg.sender);
        emit OperatorUpdated(address(0), operator_);
    }

    // ------------------------------------------------------------------ roles
    function setOperator(address newOperator) external nonReentrant {
        _requireOwner();
        _requireNonZero(newOperator);
        emit OperatorUpdated(operator, newOperator);
        operator = newOperator;
    }

    function transferOwnership(address newOwner) external nonReentrant {
        _requireOwner();
        _requireNonZero(newOwner);
        emit OwnershipTransferred(owner, newOwner);
        owner = newOwner;
    }

    // ------------------------------------------------------------ agent admin
    /// @notice Owner-only. Sets the cap ceilings AND the effective caps.
    ///         Reconfiguring resets effective caps to the new ceilings
    ///         (spend windows and balance are preserved).
    function configureAgent(address agent, uint256 perTxCap, uint256 hourlyCap, uint256 dailyCap)
        external
        nonReentrant
    {
        _requireOwner();
        _requireNonZero(agent);
        AgentConfig storage cfg = _agents[agent];
        cfg.configured = true;
        cfg.ceilingPerTxCap = perTxCap;
        cfg.ceilingHourlyCap = hourlyCap;
        cfg.ceilingDailyCap = dailyCap;
        cfg.perTxCap = perTxCap;
        cfg.hourlyCap = hourlyCap;
        cfg.dailyCap = dailyCap;
        emit AgentConfigured(agent, perTxCap, hourlyCap, dailyCap);
    }

    /// @notice Operator-only trust-tier adjustment. Every cap must be at or
    ///         below the owner-set ceiling; the operator can therefore only
    ///         tighten relative to what the owner authorized (raising back
    ///         up to, but never beyond, the ceiling is permitted).
    function setTrustTierCap(address agent, uint256 perTxCap, uint256 hourlyCap, uint256 dailyCap)
        external
        nonReentrant
    {
        if (msg.sender != operator) revert NotOperator(msg.sender);
        AgentConfig storage cfg = _configured(agent);
        if (perTxCap > cfg.ceilingPerTxCap) revert CapExceedsCeiling(perTxCap, cfg.ceilingPerTxCap);
        if (hourlyCap > cfg.ceilingHourlyCap) revert CapExceedsCeiling(hourlyCap, cfg.ceilingHourlyCap);
        if (dailyCap > cfg.ceilingDailyCap) revert CapExceedsCeiling(dailyCap, cfg.ceilingDailyCap);
        cfg.perTxCap = perTxCap;
        cfg.hourlyCap = hourlyCap;
        cfg.dailyCap = dailyCap;
        emit TrustTierCapSet(agent, perTxCap, hourlyCap, dailyCap);
    }

    /// @notice Owner/operator only. The agent is the untrusted party: letting
    ///         it edit its own seller lists would let a rogue agent undo a
    ///         quarantine (setSellerDenied(false)), disable its allowlist,
    ///         or allowlist an attacker seller.
    function setSellerAllowed(address agent, address seller, bool allowed) external nonReentrant {
        _requireOwnerOrOperator();
        _requireNonZero(seller);
        sellerAllowed[agent][seller] = allowed;
        if (allowed && !_agents[agent].allowlistEnabled) {
            _agents[agent].allowlistEnabled = true;
            emit AllowlistEnabledSet(agent, true);
        }
        emit SellerAllowedSet(agent, seller, allowed);
    }

    function setSellerDenied(address agent, address seller, bool denied) external nonReentrant {
        _requireOwnerOrOperator();
        _requireNonZero(seller);
        sellerDenied[agent][seller] = denied;
        emit SellerDeniedSet(agent, seller, denied);
    }

    function setAllowlistEnabled(address agent, bool enabled) external nonReentrant {
        _requireOwnerOrOperator();
        _agents[agent].allowlistEnabled = enabled;
        emit AllowlistEnabledSet(agent, enabled);
    }

    /// @notice Kill-switch: owner or operator. Blocks settleExact,
    ///         settleVoucher, openEscrow, and agent self-withdraw.
    function freezeAgent(address agent) external nonReentrant {
        _requireOwnerOrOperator();
        _configured(agent).frozen = true;
        emit AgentFrozen(agent, msg.sender);
    }

    function unfreezeAgent(address agent) external nonReentrant {
        _requireOwnerOrOperator();
        _configured(agent).frozen = false;
        emit AgentUnfrozen(agent, msg.sender);
    }

    function isFrozen(address agent) external view returns (bool) {
        return _agents[agent].frozen;
    }

    // ------------------------------------------------------------------ funds
    /// @notice Pull `amount` USDC from msg.sender and credit the agent's
    ///         vault balance. Anyone may fund an agent.
    function deposit(address agent, uint256 amount) external nonReentrant {
        if (amount == 0) revert ZeroAmount();
        AgentConfig storage cfg = _configured(agent);
        cfg.balance += amount;
        emit Deposited(agent, msg.sender, amount);
        if (!usdc.transferFrom(msg.sender, address(this), amount)) revert TokenTransferFailed();
    }

    /// @notice Withdraw vault balance back to the agent wallet. The agent
    ///         itself may withdraw only while unfrozen; owner/operator may
    ///         withdraw at any time. Funds always go to the agent.
    function withdraw(address agent, uint256 amount) external nonReentrant {
        if (amount == 0) revert ZeroAmount();
        AgentConfig storage cfg = _configured(agent);
        if (msg.sender == agent) {
            if (cfg.frozen) revert AgentFrozenError(agent);
        } else if (msg.sender != owner && msg.sender != operator) {
            revert NotAgentOwnerOrOperator(msg.sender);
        }
        if (cfg.balance < amount) revert InsufficientVaultBalance(agent, cfg.balance, amount);
        cfg.balance -= amount;
        emit Withdrawn(agent, msg.sender, amount);
        if (!usdc.transfer(agent, amount)) revert TokenTransferFailed();
    }

    // ---------------------------------------------------------- exact scheme
    /// @notice Guardrail-check then settle an EIP-3009 authorization from the
    ///         agent wallet directly to the seller. All checks (configured,
    ///         frozen, allow/deny, per-tx/hourly/daily caps) run BEFORE the
    ///         token call; spend counters are updated first (CEI) and roll
    ///         back if the token transfer reverts.
    function settleExact(
        address agent,
        address seller,
        uint256 value,
        uint256 validAfter,
        uint256 validBefore,
        bytes32 nonce,
        bytes calldata signature
    ) external nonReentrant {
        if (value == 0) revert ZeroAmount();
        _requireNonZero(seller);
        AgentConfig storage cfg = _configured(agent);
        _requireSettleable(agent, seller, cfg);
        uint256 reservedId = reservationByNonce[agent][nonce];
        if (reservedId != 0) revert AuthorizationReserved(agent, nonce, reservedId);
        // A direct settlement must not spend wallet funds locked by an
        // outstanding exact reservation.
        uint256 walletBal = usdc.balanceOf(agent);
        if (walletBal < cfg.walletReserved + value) {
            revert InsufficientWalletBalance(
                agent, walletBal > cfg.walletReserved ? walletBal - cfg.walletReserved : 0, value
            );
        }
        _chargeCaps(cfg, value);
        emit ExactSettled(agent, seller, value, nonce);
        usdc.transferWithAuthorization(agent, seller, value, validAfter, validBefore, nonce, signature);
    }

    // ----------------------------------------------------------- upto scheme
    /// @notice Lock `maxAmount` from the agent's vault balance into an
    ///         escrow for `seller`, expiring at `validBefore`. Caller must
    ///         be the agent, owner, or operator; agent must be unfrozen and
    ///         the seller settleable. Caps are charged per voucher delta at
    ///         settle time, not on the locked maximum.
    function openEscrow(address agent, address seller, uint256 maxAmount, uint256 validBefore)
        external
        nonReentrant
        returns (uint256 escrowId)
    {
        if (maxAmount == 0) revert ZeroAmount();
        _requireNonZero(seller);
        if (validBefore <= block.timestamp || validBefore > block.timestamp + MAX_ESCROW_DURATION) {
            revert InvalidValidBefore(validBefore);
        }
        _requireAgentOwnerOrOperator(agent);
        AgentConfig storage cfg = _configured(agent);
        _requireSettleable(agent, seller, cfg);
        if (cfg.balance < maxAmount) revert InsufficientVaultBalance(agent, cfg.balance, maxAmount);
        cfg.balance -= maxAmount;
        escrowId = _nextEscrowId++;
        _escrows[escrowId] = Escrow({
            agent: agent,
            seller: seller,
            maxAmount: maxAmount,
            settledAmount: 0,
            lastSequence: 0,
            validBefore: validBefore,
            closed: false,
            pendingReservationId: 0
        });
        emit EscrowOpened(escrowId, agent, seller, maxAmount, validBefore);
    }

    /// @notice Settle a cumulative voucher: pays (cumulativeAmount -
    ///         alreadySettled) to the escrow seller. Anyone may submit;
    ///         the agent's EIP-712 signature plus strict sequence/cumulative
    ///         monotonicity make replay and redirection impossible.
    /// @param validBefore Voucher expiry; must be <= escrow validBefore and
    ///        in the future.
    function settleVoucher(
        uint256 escrowId,
        uint64 sequence,
        uint256 cumulativeAmount,
        uint256 validBefore,
        bytes calldata signature
    ) external nonReentrant {
        Escrow storage esc = _escrow(escrowId);
        if (esc.closed) revert EscrowAlreadyClosed(escrowId);
        if (esc.pendingReservationId != 0) {
            revert EscrowReservationPending(escrowId, esc.pendingReservationId);
        }
        if (block.timestamp >= esc.validBefore) revert EscrowExpired(escrowId, esc.validBefore);
        if (validBefore > esc.validBefore || block.timestamp >= validBefore) {
            revert InvalidValidBefore(validBefore);
        }
        if (sequence != esc.lastSequence + 1) revert InvalidSequence(esc.lastSequence + 1, sequence);
        if (cumulativeAmount <= esc.settledAmount) {
            revert CumulativeNotIncreasing(esc.settledAmount, cumulativeAmount);
        }
        if (cumulativeAmount > esc.maxAmount) revert CumulativeExceedsMax(cumulativeAmount, esc.maxAmount);

        AgentConfig storage cfg = _configured(esc.agent);
        _requireSettleable(esc.agent, esc.seller, cfg);

        bytes32 digest = hashVoucher(esc.agent, esc.seller, escrowId, sequence, cumulativeAmount, validBefore);
        if (_recover(digest, signature) != esc.agent) revert InvalidVoucherSignature();

        uint256 delta = cumulativeAmount - esc.settledAmount;
        _chargeCaps(cfg, delta);
        esc.settledAmount = cumulativeAmount;
        esc.lastSequence = sequence;
        emit VoucherSettled(escrowId, sequence, cumulativeAmount, delta, msg.sender);
        if (!usdc.transfer(esc.seller, delta)) revert TokenTransferFailed();
    }

    /// @notice Close an escrow and refund the unspent remainder to the
    ///         agent's vault balance. After validBefore anyone may close;
    ///         before that only the agent, owner, or operator.
    function closeEscrow(uint256 escrowId) external nonReentrant {
        Escrow storage esc = _escrow(escrowId);
        if (esc.closed) revert EscrowAlreadyClosed(escrowId);
        if (esc.pendingReservationId != 0) {
            revert EscrowReservationPending(escrowId, esc.pendingReservationId);
        }
        if (
            block.timestamp < esc.validBefore && msg.sender != esc.agent && msg.sender != owner
                && msg.sender != operator
        ) {
            revert EscrowNotClosable(escrowId, msg.sender);
        }
        esc.closed = true;
        uint256 refund = esc.maxAmount - esc.settledAmount;
        if (refund > 0) _agents[esc.agent].balance += refund;
        emit EscrowClosed(escrowId, refund, msg.sender);
    }

    // ------------------------------------------- reservations & session keys
    /// @notice Register an ephemeral, task-scoped session key for an agent.
    ///         Caller: vault owner, operator, or the agent itself (a session
    ///         can only ever narrow what the agent could already do: agent
    ///         caps, seller allow/deny and freeze still apply on top).
    ///         Empty seller/tool arrays mean UNRESTRICTED on that axis
    ///         (no scope restriction); non-empty arrays are an allowlist.
    ///         Callers wanting a scoped key must pass non-empty arrays.
    ///         toolHashes are keccak256 of the tool/resource identifier
    ///         string. The session key must differ from the agent, the
    ///         vault owner and the operator, and must not already have a
    ///         live (non-revoked, unexpired) registration.
    function registerSessionKey(
        address agent,
        address sessionKey,
        address[] calldata allowedSellers,
        bytes32[] calldata allowedToolHashes,
        uint256 maxCalls,
        uint256 maxSpend,
        uint256 expiresAt
    ) external nonReentrant returns (uint256 sessionId) {
        if (msg.sender != agent && msg.sender != owner && msg.sender != operator) {
            revert NotAgentOwnerOrOperator(msg.sender);
        }
        if (agent == address(0) || sessionKey == address(0)) revert ZeroAddress();
        if (sessionKey == agent || sessionKey == owner || sessionKey == operator) {
            revert SessionKeyCollision(sessionKey);
        }
        uint256 existingId = _activeSessionByKey[sessionKey];
        if (existingId != 0) {
            SessionPolicy storage existing = _sessions[existingId];
            if (existing.exists && !existing.revoked && block.timestamp < existing.expiresAt) {
                revert DuplicateActiveSessionKey(sessionKey, existingId);
            }
        }
        _configured(agent);
        if (
            maxCalls == 0 || maxSpend == 0 || expiresAt <= block.timestamp
                || expiresAt > block.timestamp + MAX_SESSION_DURATION
        ) {
            revert InvalidSessionPolicy();
        }
        sessionId = _nextSessionId++;
        _activeSessionByKey[sessionKey] = sessionId;
        SessionPolicy storage pol = _sessions[sessionId];
        pol.agent = agent;
        pol.sessionKey = sessionKey;
        pol.maxCalls = maxCalls;
        pol.maxSpend = maxSpend;
        pol.expiresAt = expiresAt;
        pol.exists = true;
        pol.hasSellerScope = allowedSellers.length > 0;
        pol.hasToolScope = allowedToolHashes.length > 0;
        for (uint256 i = 0; i < allowedSellers.length; i++) {
            if (allowedSellers[i] == address(0)) revert ZeroAddress();
            sessionSellerAllowed[sessionId][allowedSellers[i]] = true;
        }
        for (uint256 i = 0; i < allowedToolHashes.length; i++) {
            sessionToolAllowed[sessionId][allowedToolHashes[i]] = true;
        }
        emit SessionKeyRegistered(sessionId, agent, sessionKey, maxCalls, maxSpend, expiresAt);
    }

    /// @notice Instant revocation by the agent, owner, or operator. A
    ///         session key itself can never revoke (or register) sessions:
    ///         that would be scope self-administration.
    function revokeSessionKey(uint256 sessionId) external nonReentrant {
        SessionPolicy storage pol = _session(sessionId);
        if (msg.sender != pol.agent && msg.sender != owner && msg.sender != operator) {
            revert NotAgentOwnerOrOperator(msg.sender);
        }
        pol.revoked = true;
        if (_activeSessionByKey[pol.sessionKey] == sessionId) {
            delete _activeSessionByKey[pol.sessionKey];
        }
        emit SessionKeyRevoked(sessionId, msg.sender);
    }

    function sessionCount() external view returns (uint256) {
        return _nextSessionId - 1;
    }

    function sessionState(uint256 sessionId)
        external
        view
        returns (
            address agent,
            address sessionKey,
            uint256 maxCalls,
            uint256 callsUsed,
            uint256 maxSpend,
            uint256 spent,
            uint256 expiresAt,
            bool revoked,
            bool hasSellerScope,
            bool hasToolScope
        )
    {
        SessionPolicy storage pol = _session(sessionId);
        return (
            pol.agent,
            pol.sessionKey,
            pol.maxCalls,
            pol.callsUsed,
            pol.maxSpend,
            pol.spent,
            pol.expiresAt,
            pol.revoked,
            pol.hasSellerScope,
            pol.hasToolScope
        );
    }

    /// @notice Non-reverting session scope check for gateways.
    /// @return ok True when the session may pay.
    /// @return reason 0=ok 1=not-found 2=revoked 3=expired 4=agent-mismatch
    ///         5=seller-not-allowed 6=tool-not-allowed 7=call-limit 8=spend-limit
    function checkSessionKey(uint256 sessionId, address agent, address seller, bytes32 toolHash, uint256 amount)
        external
        view
        returns (bool ok, uint8 reason)
    {
        SessionPolicy storage pol = _sessions[sessionId];
        if (!pol.exists) return (false, 1);
        if (pol.revoked) return (false, 2);
        if (block.timestamp >= pol.expiresAt) return (false, 3);
        if (pol.agent != agent) return (false, 4);
        if (pol.hasSellerScope && !sessionSellerAllowed[sessionId][seller]) return (false, 5);
        if (pol.hasToolScope && !sessionToolAllowed[sessionId][toolHash]) return (false, 6);
        if (pol.callsUsed + 1 > pol.maxCalls) return (false, 7);
        if (pol.spent + amount > pol.maxSpend) return (false, 8);
        return (true, 0);
    }

    bytes32 public constant SESSION_PAYMENT_TYPEHASH = keccak256(
        "SessionPayment(address agent,uint256 sessionId,address seller,uint256 amount,bytes32 toolHash,uint256 validBefore,bytes32 nonce)"
    );
    bytes32 private constant _TRANSFER_WITH_AUTHORIZATION_TYPEHASH = keccak256(
        "TransferWithAuthorization(address from,address to,uint256 value,uint256 validAfter,uint256 validBefore,bytes32 nonce)"
    );

    /// @notice EIP-712 digest a session key signs to authorize one payment
    ///         out of the agent's vault balance (vault domain).
    function hashSessionPayment(
        address agent,
        uint256 sessionId,
        address seller,
        uint256 amount,
        bytes32 toolHash,
        uint256 validBefore,
        bytes32 nonce
    ) public view returns (bytes32) {
        bytes32 structHash = keccak256(
            abi.encode(SESSION_PAYMENT_TYPEHASH, agent, sessionId, seller, amount, toolHash, validBefore, nonce)
        );
        return keccak256(abi.encodePacked("\x19\x01", DOMAIN_SEPARATOR(), structHash));
    }

    function sessionNonceUsed(address sessionKey, bytes32 nonce) external view returns (bool) {
        return _sessionNonceUsed[sessionKey][nonce];
    }

    /// @notice Lock `amount` of the agent's vault balance for `seller`
    ///         (hard lock: balance is debited until settle/release).
    ///         Caps are charged now, so concurrent reservations cannot
    ///         over-commit balance or caps. `holdForApproval` parks the
    ///         lock in Held (HITL escrow) until approve/reject.
    function reserveFunds(
        address agent,
        address seller,
        uint256 amount,
        uint256 ttlSeconds,
        bytes32 paymentRef,
        bool holdForApproval
    ) external nonReentrant returns (uint256 reservationId) {
        _requireAgentOwnerOrOperator(agent);
        ReserveParams memory rp;
        rp.agent = agent;
        rp.seller = seller;
        rp.amount = amount;
        rp.ttlSeconds = ttlSeconds;
        rp.paymentRef = paymentRef;
        rp.holdForApproval = holdForApproval;
        return _reserveVaultBalance(rp);
    }

    /// @notice reserveFunds authorized under a session policy. Caller may be
    ///         the session key itself, the agent, owner, or operator; scope
    ///         (seller/tool/calls/spend/expiry/revocation) is enforced and
    ///         charged atomically at reservation time.
    function reserveFundsWithSession(
        address agent,
        address seller,
        uint256 amount,
        uint256 ttlSeconds,
        bytes32 paymentRef,
        bool holdForApproval,
        uint256 sessionId,
        bytes32 toolHash
    ) external nonReentrant returns (uint256 reservationId) {
        _requireSessionCaller(agent, sessionId);
        ReserveParams memory rp;
        rp.agent = agent;
        rp.seller = seller;
        rp.amount = amount;
        rp.ttlSeconds = ttlSeconds;
        rp.paymentRef = paymentRef;
        rp.holdForApproval = holdForApproval;
        rp.sessionId = sessionId;
        rp.toolHash = toolHash;
        return _reserveVaultBalance(rp);
    }

    /// @notice Session-key-signed payment reservation: anyone may submit,
    ///         the session key's EIP-712 signature (single-use nonce) is
    ///         the authorization. Funds lock from the vault balance.
    function reserveSessionPayment(
        uint256 sessionId,
        address seller,
        uint256 amount,
        bytes32 toolHash,
        bytes32 paymentRef,
        bool holdForApproval,
        uint256 validBefore,
        bytes32 nonce,
        bytes calldata signature
    ) external nonReentrant returns (uint256 reservationId) {
        SessionPolicy storage pol = _session(sessionId);
        if (validBefore <= block.timestamp) revert InvalidValidBefore(validBefore);
        if (_sessionNonceUsed[pol.sessionKey][nonce]) revert SessionNonceReplay(pol.sessionKey, nonce);
        bytes32 digest = hashSessionPayment(pol.agent, sessionId, seller, amount, toolHash, validBefore, nonce);
        if (_recover(digest, signature) != pol.sessionKey) revert InvalidSessionSignature();
        _sessionNonceUsed[pol.sessionKey][nonce] = true;
        // Lock expiry is the signed validBefore (bounded by the TTL cap in
        // _reserveVaultBalance via _checkTtl).
        ReserveParams memory rp;
        rp.agent = pol.agent;
        rp.seller = seller;
        rp.amount = amount;
        rp.ttlSeconds = validBefore - block.timestamp;
        rp.paymentRef = paymentRef;
        rp.holdForApproval = holdForApproval;
        rp.sessionId = sessionId;
        rp.toolHash = toolHash;
        return _reserveVaultBalance(rp);
    }

    /// @notice Verify-then-lock for an exact (EIP-3009) payment: validates
    ///         the authorization signature/window/nonce, locks `value`
    ///         against the agent wallet balance and caps, and stores the
    ///         authorization so settleReservation can execute it exactly
    ///         once. The authorization binds payTo=seller, so funds cannot
    ///         be pulled into the vault at lock time without a second
    ///         signature; the lock is therefore an accounting lock on the
    ///         wallet (direct vault settlements cannot spend locked funds,
    ///         and the nonce cannot settle outside the reservation). An
    ///         agent transferring wallet funds away outside the vault can
    ///         still starve settlement, which then fails closed and the
    ///         lock is released; reserveFunds is the hard-lock path.
    function reserveExact(
        address agent,
        address seller,
        uint256 value,
        uint256 validAfter,
        uint256 validBefore,
        bytes32 nonce,
        bytes calldata signature,
        uint256 ttlSeconds,
        bytes32 paymentRef,
        bool holdForApproval
    ) external nonReentrant returns (uint256 reservationId) {
        _requireAgentOwnerOrOperator(agent);
        ExactReserveParams memory ep;
        ep.base.agent = agent;
        ep.base.seller = seller;
        ep.base.amount = value;
        ep.base.ttlSeconds = ttlSeconds;
        ep.base.paymentRef = paymentRef;
        ep.base.holdForApproval = holdForApproval;
        ep.validAfter = validAfter;
        ep.validBefore = validBefore;
        ep.nonce = nonce;
        ep.signature = signature;
        return _reserveExact(ep);
    }

    /// @notice reserveExact under a session policy (struct-packed params).
    function reserveExactWithSession(ExactReserveParams calldata ep)
        external
        nonReentrant
        returns (uint256 reservationId)
    {
        _requireSessionCaller(ep.base.agent, ep.base.sessionId);
        ExactReserveParams memory m = ep;
        return _reserveExact(m);
    }

    function reserveVoucher(
        uint256 escrowId,
        uint64 sequence,
        uint256 cumulativeAmount,
        uint256 validBefore,
        bytes calldata signature,
        uint256 ttlSeconds,
        bytes32 paymentRef,
        bool holdForApproval
    ) external nonReentrant returns (uint256 reservationId) {
        Escrow storage esc = _escrow(escrowId);
        _requireAgentOwnerOrOperator(esc.agent);
        VoucherReserveParams memory vp;
        vp.escrowId = escrowId;
        vp.sequence = sequence;
        vp.cumulativeAmount = cumulativeAmount;
        vp.validBefore = validBefore;
        vp.signature = signature;
        vp.ttlSeconds = ttlSeconds;
        vp.paymentRef = paymentRef;
        vp.holdForApproval = holdForApproval;
        return _reserveVoucher(vp);
    }

    /// @notice reserveVoucher under a session policy (struct-packed params).
    function reserveVoucherWithSession(VoucherReserveParams calldata vp)
        external
        nonReentrant
        returns (uint256 reservationId)
    {
        Escrow storage esc = _escrow(vp.escrowId);
        _requireSessionCaller(esc.agent, vp.sessionId);
        VoucherReserveParams memory m = vp;
        return _reserveVoucher(m);
    }

    /// @notice Settle an Active reservation. Caller must be the agent,
    ///         owner, or operator (the gateway submits as operator): a
    ///         third party must not force settlement timing (e.g. ahead
    ///         of a freeze/HITL decision or into a price window).
    function settleReservation(uint256 reservationId) external nonReentrant {
        Reservation storage res = _reservation(reservationId);
        if (msg.sender != res.agent && msg.sender != owner && msg.sender != operator) {
            revert NotAgentOwnerOrOperator(msg.sender);
        }
        if (res.state == ReservationState.Held) revert ReservationHeldError(reservationId);
        if (res.state != ReservationState.Active) revert ReservationNotActive(reservationId, res.state);
        if (block.timestamp >= res.expiresAt) revert ReservationExpired(reservationId, res.expiresAt);
        AgentConfig storage cfg = _configured(res.agent);
        // Reservations are commitments, but they are not permission to
        // bypass a later kill-switch or seller quarantine. Recheck the
        // same policy as direct settlement before moving any funds.
        _requireSettleable(res.agent, res.seller, cfg);
        _requireSessionActive(res.sessionId);
        res.state = ReservationState.Settled;
        cfg.reservedTotal -= res.amount;
        // paymentRef stays mapped after settlement: replaying it must
        // never create a second lock for an already-settled payment.
        emit ReservationSettled(reservationId, res.seller, res.amount);
        if (res.source == ReservationSource.ExactAuthorization) {
            cfg.walletReserved -= res.amount;
            delete reservationByNonce[res.agent][res.nonce];
            emit ExactSettled(res.agent, res.seller, res.amount, res.nonce);
            usdc.transferWithAuthorization(
                res.agent, res.seller, res.amount, res.validAfter, res.validBefore, res.nonce, res.signature
            );
        } else if (res.source == ReservationSource.EscrowDelta) {
            Escrow storage esc = _escrows[res.escrowId];
            // Recheck the escrow at settle time: it may have been closed
            // or expired while the delta was locked.
            if (esc.closed) revert EscrowAlreadyClosed(res.escrowId);
            if (block.timestamp >= esc.validBefore) revert EscrowExpired(res.escrowId, esc.validBefore);
            esc.pendingReservationId = 0;
            esc.settledAmount = res.cumulativeAmount;
            esc.lastSequence = res.sequence;
            emit VoucherSettled(res.escrowId, res.sequence, res.cumulativeAmount, res.amount, msg.sender);
            if (!usdc.transfer(res.seller, res.amount)) revert TokenTransferFailed();
        } else {
            if (!usdc.transfer(res.seller, res.amount)) revert TokenTransferFailed();
        }
    }

    /// @notice Release an Active/Held reservation and refund the lock
    ///         (vault balance, wallet accounting, or escrow delta) plus the
    ///         cap and session charges. Agent/owner/operator may release
    ///         any time; anyone may release after expiry.
    function releaseReservation(uint256 reservationId) external nonReentrant {
        Reservation storage res = _reservation(reservationId);
        if (res.state != ReservationState.Active && res.state != ReservationState.Held) {
            revert ReservationNotActive(reservationId, res.state);
        }
        if (block.timestamp < res.expiresAt && msg.sender != res.agent && msg.sender != owner && msg.sender != operator)
        {
            revert NotAgentOwnerOrOperator(msg.sender);
        }
        _releaseReservation(reservationId, res);
    }

    /// @notice HITL approval: Held -> Active (owner/operator = approver).
    ///         Settlement is a separate settleReservation call so approval
    ///         and payout remain individually auditable.
    function approveReservation(uint256 reservationId) external nonReentrant {
        _requireOwnerOrOperator();
        Reservation storage res = _reservation(reservationId);
        if (res.state != ReservationState.Held) revert ReservationNotActive(reservationId, res.state);
        if (block.timestamp >= res.expiresAt) revert ReservationExpired(reservationId, res.expiresAt);
        res.state = ReservationState.Active;
        emit ReservationApproved(reservationId, msg.sender);
    }

    /// @notice HITL rejection: refund a Held reservation immediately.
    function rejectReservation(uint256 reservationId) external nonReentrant {
        _requireOwnerOrOperator();
        Reservation storage res = _reservation(reservationId);
        if (res.state != ReservationState.Held) revert ReservationNotActive(reservationId, res.state);
        _releaseReservation(reservationId, res);
    }

    function reservationCount() external view returns (uint256) {
        return _nextReservationId - 1;
    }

    function agentReserved(address agent) external view returns (uint256 reservedTotal, uint256 walletReserved) {
        AgentConfig storage cfg = _agents[agent];
        return (cfg.reservedTotal, cfg.walletReserved);
    }

    function reservationState(uint256 reservationId)
        external
        view
        returns (
            address agent,
            address seller,
            uint256 amount,
            uint256 expiresAt,
            ReservationState state,
            ReservationSource source,
            bytes32 paymentRef,
            uint256 sessionId,
            bytes32 toolHash,
            uint256 escrowId
        )
    {
        Reservation storage res = _reservation(reservationId);
        return (
            res.agent,
            res.seller,
            res.amount,
            res.expiresAt,
            res.state,
            res.source,
            res.paymentRef,
            res.sessionId,
            res.toolHash,
            res.escrowId
        );
    }

    // ------------------------------------------------- reservation internals
    function _session(uint256 sessionId) internal view returns (SessionPolicy storage pol) {
        pol = _sessions[sessionId];
        if (!pol.exists) revert SessionNotFound(sessionId);
    }

    function _reservation(uint256 reservationId) internal view returns (Reservation storage res) {
        res = _reservations[reservationId];
        if (res.state == ReservationState.None) revert ReservationNotFound(reservationId);
    }

    function _requireSessionCaller(address agent, uint256 sessionId) internal view {
        if (msg.sender == agent || msg.sender == owner || msg.sender == operator) return;
        SessionPolicy storage pol = _sessions[sessionId];
        if (pol.exists && msg.sender == pol.sessionKey) return;
        revert NotAgentOwnerOrOperator(msg.sender);
    }

    /// @dev Enforce + charge session scope. Charged at reservation time so
    ///      concurrent reservations cannot over-commit calls/spend; a
    ///      release refunds both (the payment never happened).
    function _chargeSession(uint256 sessionId, address agent, address seller, bytes32 toolHash, uint256 amount)
        internal
    {
        if (sessionId == 0) return;
        SessionPolicy storage pol = _session(sessionId);
        if (pol.revoked) revert SessionRevokedError(sessionId);
        if (block.timestamp >= pol.expiresAt) revert SessionExpiredError(sessionId, pol.expiresAt);
        if (pol.agent != agent) revert SessionAgentMismatch(sessionId, agent);
        if (pol.hasSellerScope && !sessionSellerAllowed[sessionId][seller]) {
            revert SessionSellerNotAllowed(sessionId, seller);
        }
        if (pol.hasToolScope && !sessionToolAllowed[sessionId][toolHash]) {
            revert SessionToolNotAllowed(sessionId, toolHash);
        }
        if (pol.callsUsed + 1 > pol.maxCalls) revert SessionCallLimitExceeded(sessionId, pol.maxCalls);
        if (pol.spent + amount > pol.maxSpend) {
            revert SessionSpendLimitExceeded(sessionId, pol.spent + amount, pol.maxSpend);
        }
        pol.callsUsed += 1;
        pol.spent += amount;
        emit SessionKeyCharged(sessionId, amount, pol.callsUsed, pol.spent);
    }

    function _refundSession(uint256 sessionId, uint256 amount) internal {
        if (sessionId == 0) return;
        SessionPolicy storage pol = _sessions[sessionId];
        if (!pol.exists) return;
        if (pol.callsUsed > 0) pol.callsUsed -= 1;
        pol.spent = pol.spent >= amount ? pol.spent - amount : 0;
    }

    /// @dev A reserved session payment is still subject to revocation and
    ///      expiry at settlement. Release remains available so the lock can
    ///      always be refunded after either terminal policy change.
    function _requireSessionActive(uint256 sessionId) internal view {
        if (sessionId == 0) return;
        SessionPolicy storage pol = _session(sessionId);
        if (pol.revoked) revert SessionRevokedError(sessionId);
        if (block.timestamp >= pol.expiresAt) {
            revert SessionExpiredError(sessionId, pol.expiresAt);
        }
    }

    /// @dev Undo a cap charge on release. A counter is decremented only
    ///      when the window charged at reservation time (its anchor) is
    ///      still the current window. Checking merely "inside some
    ///      window" would subtract an old reservation's amount from a
    ///      NEW window's spend, under-counting current usage.
    function _refundCaps(AgentConfig storage cfg, Reservation storage res) internal {
        if (
            res.hourWindowStart != 0 && cfg.hourWindowStart == res.hourWindowStart
                && block.timestamp < cfg.hourWindowStart + 1 hours
        ) {
            cfg.spentHour = cfg.spentHour >= res.amount ? cfg.spentHour - res.amount : 0;
        }
        if (
            res.dayWindowStart != 0 && cfg.dayWindowStart == res.dayWindowStart
                && block.timestamp < cfg.dayWindowStart + 1 days
        ) {
            cfg.spentDay = cfg.spentDay >= res.amount ? cfg.spentDay - res.amount : 0;
        }
    }

    function _checkTtl(uint256 ttlSeconds) internal pure {
        if (ttlSeconds == 0 || ttlSeconds > MAX_RESERVATION_TTL) revert InvalidReservationTtl(ttlSeconds);
    }

    function _createReservation(ReserveParams memory rp, ReservationSource source)
        internal
        returns (uint256 reservationId, Reservation storage res)
    {
        if (rp.paymentRef != bytes32(0)) {
            uint256 existing = reservationByPaymentRef[rp.paymentRef];
            if (existing != 0) {
                ReservationState st = _reservations[existing].state;
                if (st == ReservationState.Active || st == ReservationState.Held || st == ReservationState.Settled) {
                    revert DuplicatePaymentRef(rp.paymentRef, existing);
                }
            }
        }
        reservationId = _nextReservationId++;
        res = _reservations[reservationId];
        res.agent = rp.agent;
        res.seller = rp.seller;
        res.amount = rp.amount;
        res.expiresAt = block.timestamp + rp.ttlSeconds;
        res.state = rp.holdForApproval ? ReservationState.Held : ReservationState.Active;
        res.source = source;
        res.paymentRef = rp.paymentRef;
        res.sessionId = rp.sessionId;
        res.toolHash = rp.toolHash;
        // Every reserve path charges caps immediately before creating the
        // reservation, so the agent's current anchors are the charged ones.
        res.hourWindowStart = _agents[rp.agent].hourWindowStart;
        res.dayWindowStart = _agents[rp.agent].dayWindowStart;
        if (rp.paymentRef != bytes32(0)) reservationByPaymentRef[rp.paymentRef] = reservationId;
        _agents[rp.agent].reservedTotal += rp.amount;
        emit ReservationCreated(
            reservationId,
            rp.agent,
            rp.seller,
            rp.amount,
            res.expiresAt,
            rp.holdForApproval,
            rp.paymentRef,
            rp.sessionId
        );
    }

    function _reserveVaultBalance(ReserveParams memory rp) internal returns (uint256 reservationId) {
        if (rp.amount == 0) revert ZeroAmount();
        _requireNonZero(rp.seller);
        _checkTtl(rp.ttlSeconds);
        AgentConfig storage cfg = _configured(rp.agent);
        _requireSettleable(rp.agent, rp.seller, cfg);
        if (cfg.balance < rp.amount) revert InsufficientVaultBalance(rp.agent, cfg.balance, rp.amount);
        _chargeSession(rp.sessionId, rp.agent, rp.seller, rp.toolHash, rp.amount);
        _chargeCaps(cfg, rp.amount);
        cfg.balance -= rp.amount;
        (reservationId,) = _createReservation(rp, ReservationSource.VaultBalance);
    }

    function _reserveExact(ExactReserveParams memory ep) internal returns (uint256 reservationId) {
        ReserveParams memory rp = ep.base;
        if (rp.amount == 0) revert ZeroAmount();
        _requireNonZero(rp.seller);
        _checkTtl(rp.ttlSeconds);
        AgentConfig storage cfg = _configured(rp.agent);
        _requireSettleable(rp.agent, rp.seller, cfg);
        if (ep.validAfter >= block.timestamp || ep.validBefore <= block.timestamp) {
            revert InvalidValidBefore(ep.validBefore);
        }
        if (block.timestamp + rp.ttlSeconds > ep.validBefore) revert InvalidValidBefore(ep.validBefore);
        if (usdc.authorizationState(rp.agent, ep.nonce)) revert AuthorizationAlreadyUsed(rp.agent, ep.nonce);
        uint256 reservedId = reservationByNonce[rp.agent][ep.nonce];
        if (reservedId != 0) revert AuthorizationReserved(rp.agent, ep.nonce, reservedId);
        bytes32 structHash = keccak256(
            abi.encode(
                _TRANSFER_WITH_AUTHORIZATION_TYPEHASH,
                rp.agent,
                rp.seller,
                rp.amount,
                ep.validAfter,
                ep.validBefore,
                ep.nonce
            )
        );
        bytes32 digest = keccak256(abi.encodePacked("\x19\x01", usdc.DOMAIN_SEPARATOR(), structHash));
        if (_recover(digest, ep.signature) != rp.agent) revert InvalidAuthorizationSignature();
        uint256 walletBal = usdc.balanceOf(rp.agent);
        if (walletBal < cfg.walletReserved + rp.amount) {
            revert InsufficientWalletBalance(
                rp.agent, walletBal > cfg.walletReserved ? walletBal - cfg.walletReserved : 0, rp.amount
            );
        }
        _chargeSession(rp.sessionId, rp.agent, rp.seller, rp.toolHash, rp.amount);
        _chargeCaps(cfg, rp.amount);
        cfg.walletReserved += rp.amount;
        Reservation storage res;
        (reservationId, res) = _createReservation(rp, ReservationSource.ExactAuthorization);
        res.validAfter = ep.validAfter;
        res.validBefore = ep.validBefore;
        res.nonce = ep.nonce;
        res.signature = ep.signature;
        reservationByNonce[rp.agent][ep.nonce] = reservationId;
    }

    function _reserveVoucher(VoucherReserveParams memory vp) internal returns (uint256 reservationId) {
        _checkTtl(vp.ttlSeconds);
        Escrow storage esc = _escrow(vp.escrowId);
        if (esc.closed) revert EscrowAlreadyClosed(vp.escrowId);
        if (esc.pendingReservationId != 0) {
            revert EscrowReservationPending(vp.escrowId, esc.pendingReservationId);
        }
        if (block.timestamp >= esc.validBefore) revert EscrowExpired(vp.escrowId, esc.validBefore);
        if (vp.validBefore > esc.validBefore || block.timestamp >= vp.validBefore) {
            revert InvalidValidBefore(vp.validBefore);
        }
        if (block.timestamp + vp.ttlSeconds > vp.validBefore) revert InvalidValidBefore(vp.validBefore);
        if (vp.sequence != esc.lastSequence + 1) revert InvalidSequence(esc.lastSequence + 1, vp.sequence);
        if (vp.cumulativeAmount <= esc.settledAmount) {
            revert CumulativeNotIncreasing(esc.settledAmount, vp.cumulativeAmount);
        }
        if (vp.cumulativeAmount > esc.maxAmount) revert CumulativeExceedsMax(vp.cumulativeAmount, esc.maxAmount);
        AgentConfig storage cfg = _configured(esc.agent);
        _requireSettleable(esc.agent, esc.seller, cfg);
        bytes32 digest =
            hashVoucher(esc.agent, esc.seller, vp.escrowId, vp.sequence, vp.cumulativeAmount, vp.validBefore);
        if (_recover(digest, vp.signature) != esc.agent) revert InvalidVoucherSignature();
        ReserveParams memory rp;
        rp.agent = esc.agent;
        rp.seller = esc.seller;
        rp.amount = vp.cumulativeAmount - esc.settledAmount;
        rp.ttlSeconds = vp.ttlSeconds;
        rp.paymentRef = vp.paymentRef;
        rp.holdForApproval = vp.holdForApproval;
        rp.sessionId = vp.sessionId;
        rp.toolHash = vp.toolHash;
        _chargeSession(rp.sessionId, rp.agent, rp.seller, rp.toolHash, rp.amount);
        _chargeCaps(cfg, rp.amount);
        Reservation storage res;
        (reservationId, res) = _createReservation(rp, ReservationSource.EscrowDelta);
        res.escrowId = vp.escrowId;
        res.sequence = vp.sequence;
        res.cumulativeAmount = vp.cumulativeAmount;
        esc.pendingReservationId = reservationId;
    }

    function _releaseReservation(uint256 reservationId, Reservation storage res) internal {
        res.state = ReservationState.Released;
        AgentConfig storage cfg = _agents[res.agent];
        cfg.reservedTotal -= res.amount;
        _refundCaps(cfg, res);
        _refundSession(res.sessionId, res.amount);
        uint256 refunded = 0;
        if (res.source == ReservationSource.VaultBalance) {
            cfg.balance += res.amount;
            refunded = res.amount;
        } else if (res.source == ReservationSource.ExactAuthorization) {
            cfg.walletReserved -= res.amount;
            delete reservationByNonce[res.agent][res.nonce];
            refunded = res.amount;
        } else {
            Escrow storage esc = _escrows[res.escrowId];
            if (esc.pendingReservationId == reservationId) esc.pendingReservationId = 0;
        }
        emit ReservationReleased(reservationId, msg.sender, refunded);
    }

    // ------------------------------------------------------------------ views
    /// @notice Agent snapshot; spent windows report 0 once expired.
    function agentState(address agent)
        external
        view
        returns (
            uint256 balance,
            uint256 perTxCap,
            uint256 hourlyCap,
            uint256 dailyCap,
            bool frozen,
            uint256 spentLastHour,
            uint256 spentLastDay
        )
    {
        AgentConfig storage cfg = _agents[agent];
        return (
            cfg.balance,
            cfg.perTxCap,
            cfg.hourlyCap,
            cfg.dailyCap,
            cfg.frozen,
            _windowSpent(cfg.hourWindowStart, cfg.spentHour, 1 hours),
            _windowSpent(cfg.dayWindowStart, cfg.spentDay, 1 days)
        );
    }

    function escrowState(uint256 escrowId)
        external
        view
        returns (
            address agent,
            address seller,
            uint256 maxAmount,
            uint256 settledAmount,
            uint64 lastSequence,
            uint256 validBefore,
            bool closed
        )
    {
        Escrow storage esc = _escrow(escrowId);
        return (esc.agent, esc.seller, esc.maxAmount, esc.settledAmount, esc.lastSequence, esc.validBefore, esc.closed);
    }

    /// @notice Number of escrows ever opened (ids are 1..escrowCount()).
    function escrowCount() external view returns (uint256) {
        return _nextEscrowId - 1;
    }

    function isConfigured(address agent) external view returns (bool) {
        return _agents[agent].configured;
    }

    // ---------------------------------------------------------------- EIP-712
    bytes32 public constant VOUCHER_TYPEHASH = keccak256(
        "Voucher(address agent,address seller,uint256 escrowId,uint64 sequence,uint256 cumulativeAmount,uint256 validBefore)"
    );
    bytes32 private constant _DOMAIN_TYPEHASH =
        keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)");
    bytes32 private constant _NAME_HASH = keccak256(bytes("AegisAllowanceVault"));
    bytes32 private constant _VERSION_HASH = keccak256(bytes("1"));
    uint256 private constant _SECP256K1N_HALF = 0x7FFFFFFFFFFFFFFFFFFFFFFFFFFFFFFF5D576E7357A4501DDFE92F46681B20A0;

    /// @notice EIP-712 domain separator: name "AegisAllowanceVault",
    ///         version "1", current chainId, this contract.
    function DOMAIN_SEPARATOR() public view returns (bytes32) {
        return keccak256(abi.encode(_DOMAIN_TYPEHASH, _NAME_HASH, _VERSION_HASH, block.chainid, address(this)));
    }

    /// @notice Full EIP-712 digest an agent signs for a voucher.
    function hashVoucher(
        address agent,
        address seller,
        uint256 escrowId,
        uint64 sequence,
        uint256 cumulativeAmount,
        uint256 validBefore
    ) public view returns (bytes32) {
        bytes32 structHash = keccak256(
            abi.encode(VOUCHER_TYPEHASH, agent, seller, escrowId, sequence, cumulativeAmount, validBefore)
        );
        return keccak256(abi.encodePacked("\x19\x01", DOMAIN_SEPARATOR(), structHash));
    }

    // --------------------------------------------------------------- internal
    function _configured(address agent) internal view returns (AgentConfig storage cfg) {
        cfg = _agents[agent];
        if (!cfg.configured) revert AgentNotConfigured(agent);
    }

    function _escrow(uint256 escrowId) internal view returns (Escrow storage esc) {
        esc = _escrows[escrowId];
        if (esc.agent == address(0)) revert EscrowNotFound(escrowId);
    }

    function _requireOwner() internal view {
        if (msg.sender != owner) revert NotOwner(msg.sender);
    }

    function _requireNonZero(address account) internal pure {
        if (account == address(0)) revert ZeroAddress();
    }

    function _requireOwnerOrOperator() internal view {
        if (msg.sender != owner && msg.sender != operator) revert NotOwnerOrOperator(msg.sender);
    }

    function _requireAgentOwnerOrOperator(address agent) internal view {
        if (msg.sender != agent && msg.sender != owner && msg.sender != operator) {
            revert NotAgentOwnerOrOperator(msg.sender);
        }
    }

    function _requireSettleable(address agent, address seller, AgentConfig storage cfg) internal view {
        if (cfg.frozen) revert AgentFrozenError(agent);
        if (sellerDenied[agent][seller]) revert SellerDeniedError(agent, seller);
        if (cfg.allowlistEnabled && !sellerAllowed[agent][seller]) revert SellerNotAllowed(agent, seller);
    }

    /// @dev Fixed-window caps: reset counter+anchor once the window lapses,
    ///      then check and charge. Reverts before any state change if a cap
    ///      would be exceeded (checks computed on view values first).
    function _chargeCaps(AgentConfig storage cfg, uint256 value) internal {
        if (value > cfg.perTxCap) revert PerTxCapExceeded(value, cfg.perTxCap);
        uint256 spentHour = _windowSpent(cfg.hourWindowStart, cfg.spentHour, 1 hours);
        uint256 spentDay = _windowSpent(cfg.dayWindowStart, cfg.spentDay, 1 days);
        if (spentHour + value > cfg.hourlyCap) revert HourlyCapExceeded(spentHour + value, cfg.hourlyCap);
        if (spentDay + value > cfg.dailyCap) revert DailyCapExceeded(spentDay + value, cfg.dailyCap);

        if (spentHour == 0 && (cfg.hourWindowStart == 0 || block.timestamp >= cfg.hourWindowStart + 1 hours)) {
            cfg.hourWindowStart = block.timestamp;
        }
        if (spentDay == 0 && (cfg.dayWindowStart == 0 || block.timestamp >= cfg.dayWindowStart + 1 days)) {
            cfg.dayWindowStart = block.timestamp;
        }
        cfg.spentHour = spentHour + value;
        cfg.spentDay = spentDay + value;
    }

    function _windowSpent(uint256 windowStart, uint256 spent, uint256 window) internal view returns (uint256) {
        if (windowStart == 0 || block.timestamp >= windowStart + window) return 0;
        return spent;
    }

    /// @dev Strict ECDSA recovery (same rules as MockUSDC): 65 bytes,
    ///      v in {27,28}, s <= secp256k1n/2, non-zero recovery.
    function _recover(bytes32 digest, bytes memory signature) internal pure returns (address) {
        if (signature.length != 65) return address(0);
        bytes32 r;
        bytes32 s;
        uint8 v;
        assembly {
            r := mload(add(signature, 32))
            s := mload(add(signature, 64))
            v := byte(0, mload(add(signature, 96)))
        }
        if (uint256(s) > _SECP256K1N_HALF) return address(0);
        if (v != 27 && v != 28) return address(0);
        return ecrecover(digest, v, r, s);
    }
}
