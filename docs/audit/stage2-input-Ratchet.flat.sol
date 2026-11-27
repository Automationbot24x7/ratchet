// SPDX-License-Identifier: MIT
// Ratchet v2 (after QCAI Stage 1): MockPool.sol + RatchetController.sol in one file for the QCAI audit (no code changes).
pragma solidity ^0.8.28;


/// @notice A risk target: anything whose risk settings are numbered dials.
interface IRiskTarget {
    function riskParam(uint8 id) external view returns (uint256);
    function setRiskParam(uint8 id, uint256 value) external;
}

/// @title MockPool
/// @notice Stand-in for a lending pool's risk settings, enough to show what
/// the dials mean to a borrower. Only the attached controller may turn them.
///   0 ltv_bps        loan-to-value in basis points (lower is safer)
///   1 borrow_cap     total that may be borrowed, 18 decimals (lower is safer)
///   2 fee_floor_bps  minimum borrow fee in basis points (higher is safer)
///   3 paused         1 = new borrows stopped (higher is safer)
contract MockPool is IRiskTarget {
    uint8 public constant PARAMS = 4;

    address public immutable deployer;
    address public controller;
    uint256[4] private values;

    event Attached(address indexed controller);
    event RiskParamSet(uint8 indexed id, uint256 previous, uint256 value);

    error NotController();
    error AlreadyAttached();
    error UnknownParam(uint8 id);

    constructor(uint256 ltvBps, uint256 borrowCap, uint256 feeFloorBps) {
        deployer = msg.sender;
        values[0] = ltvBps;
        values[1] = borrowCap;
        values[2] = feeFloorBps;
    }

    /// @notice One-time hand-over of the dials to the controller.
    function attach(address controller_) external {
        if (msg.sender != deployer) revert NotController();
        if (controller != address(0)) revert AlreadyAttached();
        controller = controller_;
        emit Attached(controller_);
    }

    function riskParam(uint8 id) external view returns (uint256) {
        if (id >= PARAMS) revert UnknownParam(id);
        return values[id];
    }

    function setRiskParam(uint8 id, uint256 value) external {
        if (msg.sender != controller || controller == address(0)) revert NotController();
        if (id >= PARAMS) revert UnknownParam(id);
        emit RiskParamSet(id, values[id], value);
        values[id] = value;
    }

    /// @notice What a borrower posting `collateral` could borrow right now
    /// (before the fee), given the dials and what is already out.
    function quote(uint256 collateral, uint256 alreadyBorrowed) external view returns (uint256 maxBorrow, uint256 fee) {
        if (values[3] != 0) return (0, 0);
        uint256 byLtv = (collateral * values[0]) / 10_000;
        uint256 room = values[1] > alreadyBorrowed ? values[1] - alreadyBorrowed : 0;
        maxBorrow = byLtv < room ? byLtv : room;
        fee = (maxBorrow * values[2]) / 10_000;
    }
}



/// @notice QoreChain post-quantum precompiles. pqcVerify lives at 0x...0a01 and
/// pqcKeyStatus at 0x...0a02 (written in lowercase so they are not read as
/// checksummed addresses).
interface IQorePQC {
    function pqcVerify(bytes calldata pubkey, bytes calldata signature, bytes calldata message)
        external
        view
        returns (bool);

    function pqcKeyStatus(address account)
        external
        view
        returns (bool registered, uint8 algorithmId, bytes memory pubkey);
}

/// @title RatchetController
/// @notice Risk settings that are easy to tighten and hard to loosen.
///
/// Two keys, two speeds:
///   * The steward is a hot key. It sends ordinary EVM transactions through a
///     QoreChain EVM window scoped to this contract, and every one of its
///     calls can only move a dial toward safety: pause, lower the LTV, lower
///     the borrow cap, raise the fee floor. It acts at once.
///   * The guardian is a cold key: a QoreChain account with a registered
///     ML-DSA-87 key. Loosening a dial needs the guardian's ML-DSA-87
///     signature over a human-readable approval (checked here with the
///     pqcVerify precompile against the key pqcKeyStatus reports), then a
///     delay, and even then the dial moves at most `maxStep` per epoch.
///
/// Invariant: without a guardian approval, no sequence of calls (by the
/// steward or anyone else) moves any dial in the loosening direction.
contract RatchetController {
    IQorePQC internal constant PQC_VERIFY = IQorePQC(0x0000000000000000000000000000000000000a01);
    IQorePQC internal constant PQC_KEY_STATUS = IQorePQC(0x0000000000000000000000000000000000000a02);
    /// @notice pqcKeyStatus algorithm id of ML-DSA-87.
    uint8 public constant ML_DSA_87 = 1;
    uint256 public constant MAX_PARAMS = 16;
    /// @notice Upper bound for delay, grace and epoch lengths (about 5 months
    /// at 1.5 s blocks). Keeps `eta + graceBlocks` far from uint64 overflow, so
    /// a misconfigured deployment cannot make `execute` revert forever.
    uint64 public constant MAX_BLOCKS = 10_000_000;
    /// @notice Most history lines one `historyRange` call returns.
    uint256 public constant MAX_PAGE = 200;

    enum Op {
        Loosen,
        SetSteward,
        SetGuardian
    }

    enum Kind {
        Tighten,
        Queue,
        Execute,
        Veto
    }

    enum State {
        None,
        Queued,
        Executed,
        Vetoed
    }

    /// @notice Derived status of a queued approval, for readers.
    enum Status {
        None,
        Waiting,
        Ready,
        Lapsed,
        Superseded,
        Stale,
        Executed,
        Vetoed
    }

    /// @notice How one dial may move. `saferUp` is true when a higher value is
    /// safer (fee floor, paused). `tightest` and `loosest` are hard bounds no
    /// call can cross; `maxStep` is the most it may loosen in one epoch, summed
    /// over every loosening executed in that epoch.
    struct Rule {
        string name;
        bool saferUp;
        uint256 tightest;
        uint256 loosest;
        uint256 maxStep;
    }

    /// @notice What the guardian signs. For Loosen: param, from (the dial's
    /// value when signed) and to; account is zero. For SetSteward and
    /// SetGuardian: account; param, from and to are zero.
    struct Approval {
        Op op;
        uint8 param;
        uint256 from;
        uint256 to;
        address account;
        uint64 nonce;
        uint64 validUntil;
    }

    struct Pending {
        Approval approval;
        uint64 eta;
        uint64 generation;
        State state;
    }

    /// @notice One line of the on-chain history. For role changes `from` and
    /// `to` hold the old and new addresses. `ref` is the queue id (0 for Tighten).
    struct Entry {
        Kind kind;
        Op op;
        uint8 param;
        uint64 blockNumber;
        address actor;
        uint256 from;
        uint256 to;
        uint256 ref;
    }

    struct Budget {
        uint64 epoch;
        uint256 used;
    }

    struct Dial {
        string name;
        bool saferUp;
        uint256 value;
        uint256 tightest;
        uint256 loosest;
        uint256 maxStep;
        uint256 usedThisEpoch;
    }

    IRiskTarget public immutable target;
    uint64 public immutable delayBlocks;
    uint64 public immutable graceBlocks;
    uint64 public immutable epochBlocks;
    /// @notice Cosmos chain id the wallet message envelope carries ("qorechain-diana").
    string public cosmosChainId;

    address public steward;
    address public guardian;
    /// @notice The nonce the next approval must carry.
    uint64 public nonce;
    /// @notice Bumped when the guardian changes; older queued approvals die.
    uint64 public generation;

    Rule[] internal rules;
    mapping(uint8 => Budget) internal budgets;
    Pending[] internal queue_;
    Entry[] internal history;

    event Tightened(uint8 indexed param, uint256 from, uint256 to, address indexed by);
    event Queued(uint256 indexed id, Op op, uint8 param, uint256 from, uint256 to, address account, uint64 eta);
    event Executed(uint256 indexed id, address indexed by);
    event Vetoed(uint256 indexed id, address indexed by);

    error NotSteward();
    error UnknownParam(uint8 param);
    error NotTighter(uint8 param, uint256 current, uint256 proposed);
    error NotLooser(uint8 param, uint256 current, uint256 proposed);
    error OutOfBounds(uint8 param, uint256 value);
    error StepOverCap(uint8 param, uint256 step, uint256 maxStep);
    error EpochCapSpent(uint8 param, uint256 used, uint256 step, uint256 maxStep);
    error BadNonce(uint64 expected, uint64 got);
    error ApprovalExpired(uint64 validUntil);
    error BadApproval();
    error GuardianKeyUnavailable(address guardian);
    error BadSignature();
    error StaleApproval(uint8 param, uint256 current, uint256 approvedFrom);
    error NotQueued(uint256 id);
    error Superseded(uint256 id);
    error TooEarly(uint64 eta);
    error Lapsed(uint64 lastBlock);
    error VetoNotAllowed();
    error LengthMismatch();
    error BadConfig();

    modifier onlySteward() {
        if (msg.sender != steward) revert NotSteward();
        _;
    }

    constructor(
        IRiskTarget target_,
        address steward_,
        address guardian_,
        string memory cosmosChainId_,
        uint64 delayBlocks_,
        uint64 graceBlocks_,
        uint64 epochBlocks_,
        Rule[] memory rules_
    ) {
        if (
            address(target_) == address(0) || steward_ == address(0) || guardian_ == address(0)
                || graceBlocks_ == 0 || epochBlocks_ == 0 || rules_.length == 0 || rules_.length > MAX_PARAMS
                || delayBlocks_ > MAX_BLOCKS || graceBlocks_ > MAX_BLOCKS || epochBlocks_ > MAX_BLOCKS
        ) revert BadConfig();
        for (uint256 i; i < rules_.length; ++i) {
            Rule memory r = rules_[i];
            // The tight bound must lie on the safe side of the loose bound.
            if (r.saferUp ? r.tightest < r.loosest : r.tightest > r.loosest) revert BadConfig();
            rules.push(r);
        }
        target = target_;
        steward = steward_;
        guardian = guardian_;
        cosmosChainId = cosmosChainId_;
        delayBlocks = delayBlocks_;
        graceBlocks = graceBlocks_;
        epochBlocks = epochBlocks_;
    }

    // ---------------------------------------------------------------- steward

    /// @notice Move one dial toward safety, at once. Anything else reverts.
    function tighten(uint8 param, uint256 value) external onlySteward {
        _tighten(param, value);
    }

    /// @notice Several tightenings in one transaction (a scoped window admits
    /// few transactions, so an emergency fits in one).
    function tightenMany(uint8[] calldata params, uint256[] calldata values) external onlySteward {
        if (params.length != values.length) revert LengthMismatch();
        for (uint256 i; i < params.length; ++i) _tighten(params[i], values[i]);
    }

    /// @notice Every dial to its tightest bound in one call (pause included).
    function panic() external onlySteward {
        for (uint256 i; i < rules.length; ++i) {
            uint8 p = uint8(i);
            uint256 cur = target.riskParam(p);
            if (_tighter(rules[i], cur, rules[i].tightest)) _tighten(p, rules[i].tightest);
        }
    }

    /// @notice Cancel a queued loosening or guardian change during its delay.
    /// The steward cannot veto its own replacement (SetSteward), so a stolen
    /// hot key cannot keep itself in office.
    function veto(uint256 id) external onlySteward {
        Pending storage p = _pendingRef(id);
        if (p.state != State.Queued) revert NotQueued(id);
        if (p.approval.op == Op.SetSteward) revert VetoNotAllowed();
        p.state = State.Vetoed;
        _log(Kind.Veto, p.approval, id);
        emit Vetoed(id, msg.sender);
    }

    // --------------------------------------------------------------- guardian

    /// @notice Queue a guardian-signed approval. Anyone may relay it: the
    /// ML-DSA-87 signature is the authority, not the sender.
    function queue(Approval calldata a, bytes calldata pqSignature) external returns (uint256 id) {
        if (a.nonce != nonce) revert BadNonce(nonce, a.nonce);
        if (block.number > a.validUntil) revert ApprovalExpired(a.validUntil);
        if (a.op == Op.Loosen) {
            if (a.account != address(0)) revert BadApproval();
            _checkLoosen(a.param, a.from, a.to);
        } else {
            if (a.account == address(0) || a.param != 0 || a.from != 0 || a.to != 0) revert BadApproval();
        }
        _verify(a, pqSignature);

        nonce = a.nonce + 1;
        id = queue_.length;
        uint64 eta = uint64(block.number) + delayBlocks;
        queue_.push(Pending({approval: a, eta: eta, generation: generation, state: State.Queued}));
        _log(Kind.Queue, a, id);
        emit Queued(id, a.op, a.param, a.from, a.to, a.account, eta);
    }

    /// @notice Apply a queued approval once its delay has passed. Anyone may
    /// call it. A loosening is checked again: the dial must still be at the
    /// approved `from` value and the epoch budget must cover the step.
    function execute(uint256 id) external {
        Pending storage p = _pendingRef(id);
        if (p.state != State.Queued) revert NotQueued(id);
        if (p.generation != generation) revert Superseded(id);
        if (block.number < p.eta) revert TooEarly(p.eta);
        if (block.number > p.eta + graceBlocks) revert Lapsed(p.eta + graceBlocks);
        p.state = State.Executed;

        Approval memory a = p.approval;
        Entry memory e = Entry(Kind.Execute, a.op, a.param, uint64(block.number), msg.sender, a.from, a.to, id);
        if (a.op == Op.Loosen) {
            uint256 step = _checkLoosen(a.param, a.from, a.to);
            Budget storage b = budgets[a.param];
            uint64 epoch = currentEpoch();
            if (b.epoch != epoch) {
                b.epoch = epoch;
                b.used = 0;
            }
            uint256 maxStep = rules[a.param].maxStep;
            if (b.used + step > maxStep) revert EpochCapSpent(a.param, b.used, step, maxStep);
            b.used += step;
            target.setRiskParam(a.param, a.to);
        } else if (a.op == Op.SetSteward) {
            e.from = uint160(steward);
            e.to = uint160(a.account);
            steward = a.account;
        } else {
            e.from = uint160(guardian);
            e.to = uint160(a.account);
            guardian = a.account;
            generation += 1;
        }
        history.push(e);
        emit Executed(id, msg.sender);
    }

    // ---------------------------------------------------------- the approval

    /// @notice The exact text the guardian approves. The wallet envelope adds
    /// "qorechain-msg-v1|<chain id>|" in front (see signedBytes), so the same
    /// bytes can be signed by the offline CLI or by QoreX signArbitrary.
    function approvalText(Approval memory a) public view returns (string memory) {
        bytes memory body;
        if (a.op == Op.Loosen) {
            body = abi.encodePacked(
                "op: loosen\nparameter: ", _rule(a.param).name, "\nfrom: ", _dec(a.from), "\nto: ", _dec(a.to)
            );
        } else {
            body = abi.encodePacked(
                a.op == Op.SetSteward ? "op: set steward" : "op: set guardian", "\naccount: ", _hex(a.account)
            );
        }
        bytes memory tail = abi.encodePacked(
            "\ncontroller: ", _hex(address(this)), "\nevm chain: ", _dec(block.chainid), "\nnonce: ", _dec(a.nonce)
        );
        return string(abi.encodePacked("Ratchet approval\n", body, tail, "\nvalid until block: ", _dec(a.validUntil)));
    }

    /// @notice The bytes the ML-DSA-87 signature covers.
    function signedBytes(Approval memory a) public view returns (bytes memory) {
        return abi.encodePacked("qorechain-msg-v1|", cosmosChainId, "|", approvalText(a));
    }

    // ------------------------------------------------------------------ views

    function currentEpoch() public view returns (uint64) {
        return uint64(block.number / epochBlocks);
    }

    function ruleCount() external view returns (uint256) {
        return rules.length;
    }

    /// @notice Every dial with its bounds and what its budget has spent this epoch.
    function dials() external view returns (Dial[] memory out) {
        out = new Dial[](rules.length);
        uint64 epoch = currentEpoch();
        for (uint256 i; i < rules.length; ++i) {
            Rule storage r = rules[i];
            Budget storage b = budgets[uint8(i)];
            out[i] = Dial({
                name: r.name,
                saferUp: r.saferUp,
                value: target.riskParam(uint8(i)),
                tightest: r.tightest,
                loosest: r.loosest,
                maxStep: r.maxStep,
                usedThisEpoch: b.epoch == epoch ? b.used : 0
            });
        }
    }

    function queueLength() external view returns (uint256) {
        return queue_.length;
    }

    function pendingAt(uint256 id) external view returns (Pending memory p, Status status) {
        p = _pendingRef(id);
        status = _status(p);
    }

    function historyLength() external view returns (uint256) {
        return history.length;
    }

    /// @notice History lines [start, start + count), clipped to the end and to
    /// MAX_PAGE lines per call (page through longer histories).
    function historyRange(uint256 start, uint256 count) external view returns (Entry[] memory out) {
        if (count > MAX_PAGE) count = MAX_PAGE;
        if (start >= history.length) return new Entry[](0);
        uint256 end = start + count;
        if (end > history.length) end = history.length;
        if (start >= end) return new Entry[](0);
        out = new Entry[](end - start);
        for (uint256 i = start; i < end; ++i) out[i - start] = history[i];
    }

    // -------------------------------------------------------------- internals

    function _tighten(uint8 param, uint256 value) internal {
        Rule storage r = _rule(param);
        uint256 cur = target.riskParam(param);
        if (!_tighter(r, cur, value)) revert NotTighter(param, cur, value);
        if (r.saferUp ? value > r.tightest : value < r.tightest) revert OutOfBounds(param, value);
        target.setRiskParam(param, value);
        history.push(Entry(Kind.Tighten, Op.Loosen, param, uint64(block.number), msg.sender, cur, value, 0));
        emit Tightened(param, cur, value, msg.sender);
    }

    /// @dev Checks a loosening against the live dial and returns its size.
    function _checkLoosen(uint8 param, uint256 from, uint256 to) internal view returns (uint256 step) {
        Rule storage r = _rule(param);
        uint256 cur = target.riskParam(param);
        if (cur != from) revert StaleApproval(param, cur, from);
        if (r.saferUp ? to >= cur : to <= cur) revert NotLooser(param, cur, to);
        step = r.saferUp ? cur - to : to - cur;
        // The cap is checked first: a request too big for one epoch is refused
        // as such even when it would also cross the hard bound.
        if (step > r.maxStep) revert StepOverCap(param, step, r.maxStep);
        if (r.saferUp ? to < r.loosest : to > r.loosest) revert OutOfBounds(param, to);
    }

    /// @dev The guardian's registered ML-DSA-87 key must verify the signature
    /// over the exact approval bytes. Low-level calls so a precompile that
    /// reverts on malformed input reads as a bad signature, not a mystery.
    function _verify(Approval calldata a, bytes calldata pqSignature) internal view {
        (bool ok, bytes memory ret) =
            address(PQC_KEY_STATUS).staticcall(abi.encodeCall(IQorePQC.pqcKeyStatus, (guardian)));
        if (!ok || ret.length < 96) revert GuardianKeyUnavailable(guardian);
        (bool registered, uint8 algorithmId, bytes memory pubkey) = abi.decode(ret, (bool, uint8, bytes));
        if (!registered || algorithmId != ML_DSA_87 || pubkey.length == 0) revert GuardianKeyUnavailable(guardian);

        (ok, ret) = address(PQC_VERIFY).staticcall(
            abi.encodeCall(IQorePQC.pqcVerify, (pubkey, pqSignature, signedBytes(a)))
        );
        if (!ok || ret.length < 32 || abi.decode(ret, (uint256)) != 1) revert BadSignature();
    }

    function _tighter(Rule storage r, uint256 cur, uint256 value) internal view returns (bool) {
        return r.saferUp ? value > cur : value < cur;
    }

    function _rule(uint8 param) internal view returns (Rule storage) {
        if (param >= rules.length) revert UnknownParam(param);
        return rules[param];
    }

    function _pendingRef(uint256 id) internal view returns (Pending storage) {
        if (id >= queue_.length) revert NotQueued(id);
        return queue_[id];
    }

    function _status(Pending memory p) internal view returns (Status) {
        if (p.state == State.Executed) return Status.Executed;
        if (p.state == State.Vetoed) return Status.Vetoed;
        if (p.generation != generation) return Status.Superseded;
        if (block.number > p.eta + graceBlocks) return Status.Lapsed;
        if (p.approval.op == Op.Loosen && target.riskParam(p.approval.param) != p.approval.from) return Status.Stale;
        return block.number < p.eta ? Status.Waiting : Status.Ready;
    }

    function _log(Kind kind, Approval memory a, uint256 id) internal {
        Entry memory e = Entry(kind, a.op, a.param, uint64(block.number), msg.sender, a.from, a.to, id);
        if (a.op != Op.Loosen) e.to = uint160(a.account);
        history.push(e);
    }

    function _dec(uint256 v) internal pure returns (bytes memory out) {
        if (v == 0) return "0";
        uint256 len;
        for (uint256 t = v; t != 0; t /= 10) ++len;
        out = new bytes(len);
        while (v != 0) {
            --len;
            out[len] = bytes1(uint8(48 + (v % 10)));
            v /= 10;
        }
    }

    function _hex(address account) internal pure returns (bytes memory out) {
        bytes16 digits = "0123456789abcdef";
        out = new bytes(42);
        out[0] = "0";
        out[1] = "x";
        uint160 x = uint160(account);
        for (uint256 i = 41; i > 1; --i) {
            out[i] = digits[x & 0xf];
            x >>= 4;
        }
    }
}
