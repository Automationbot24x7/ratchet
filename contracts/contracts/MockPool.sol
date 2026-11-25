// SPDX-License-Identifier: MIT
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
