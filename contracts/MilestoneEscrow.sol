// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {FunctionsClient} from "@chainlink/contracts/src/v0.8/functions/v1_0_0/FunctionsClient.sol";
import {FunctionsRequest} from "@chainlink/contracts/src/v0.8/functions/v1_0_0/libraries/FunctionsRequest.sol";

/// @dev Minimal DripsHub interface — only the squeeze call we need.
interface IDripsHub {
    function squeezeStreams(
        uint256 accountId,
        address erc20,
        uint256 senderId,
        bytes32 historyHash,
        bytes memory streamsHistory
    ) external;
}

/**
 * @title  MilestoneEscrow
 * @notice Locks a Drips stream behind a GitHub Milestone.
 *         State machine: Locked → Released (one-way).
 *         A Chainlink Functions request polls the GitHub API; when the
 *         milestone's `closed_at` field is non-empty the contract moves to
 *         Released and allows `squeeze` to be called.
 */
contract MilestoneEscrow is FunctionsClient {
    using FunctionsRequest for FunctionsRequest.Request;

    // ── State ────────────────────────────────────────────────────────────────

    enum State { Locked, Released }

    State public state;

    address public immutable depositor;
    address public immutable contributor;
    IDripsHub public immutable dripsHub;

    // Drips squeeze params supplied at construction
    uint256 public immutable accountId;
    address public immutable erc20;
    uint256 public immutable senderId;

    // Chainlink Functions config
    bytes32 public immutable donId;
    uint64  public immutable subscriptionId;
    uint32  public constant  GAS_LIMIT = 300_000;

    // JS source stored off-chain; hash checked on fulfillment
    bytes32 public sourceHash;

    // Pending oracle request
    bytes32 public pendingRequestId;

    // ── Events ───────────────────────────────────────────────────────────────

    event OracleRequested(bytes32 indexed requestId);
    event MilestoneReleased(bytes32 indexed requestId);
    event Squeezed(address indexed caller);

    // ── Errors ───────────────────────────────────────────────────────────────

    error NotDepositor();
    error StillLocked();
    error AlreadyReleased();
    error UnknownRequest(bytes32 requestId);
    error OracleFailed(bytes memory err);

    // ── Constructor ──────────────────────────────────────────────────────────

    constructor(
        address _router,          // Chainlink Functions Router
        bytes32 _donId,
        uint64  _subscriptionId,
        address _dripsHub,
        uint256 _accountId,
        address _erc20,
        uint256 _senderId,
        address _depositor,
        address _contributor,
        bytes32 _sourceHash       // keccak256 of the JS oracle source
    ) FunctionsClient(_router) {
        donId           = _donId;
        subscriptionId  = _subscriptionId;
        dripsHub        = IDripsHub(_dripsHub);
        accountId       = _accountId;
        erc20           = _erc20;
        senderId        = _senderId;
        depositor       = _depositor;
        contributor     = _contributor;
        sourceHash      = _sourceHash;
        state           = State.Locked;
    }

    // ── Oracle trigger ───────────────────────────────────────────────────────

    /**
     * @notice Depositor calls this to ask Chainlink Functions whether the
     *         GitHub milestone is closed.  Pass the JS source string; its
     *         hash is verified on-chain so the source cannot be swapped.
     * @param source  The JavaScript oracle source (see functions/githubMilestone.js).
     * @param args    [repoOwner, repoName, milestoneNumber] as strings.
     */
    function requestMilestoneCheck(
        string calldata source,
        string[] calldata args
    ) external {
        if (msg.sender != depositor) revert NotDepositor();
        if (state == State.Released) revert AlreadyReleased();
        require(keccak256(bytes(source)) == sourceHash, "source mismatch");

        FunctionsRequest.Request memory req;
        req.initializeRequestForInlineSource(source);
        req.setArgs(args);

        pendingRequestId = _sendRequest(req.encodeCBOR(), subscriptionId, GAS_LIMIT, donId);
        emit OracleRequested(pendingRequestId);
    }

    // ── Chainlink Functions callback ─────────────────────────────────────────

    function fulfillRequest(
        bytes32 requestId,
        bytes memory response,
        bytes memory err
    ) internal override {
        if (requestId != pendingRequestId) revert UnknownRequest(requestId);
        delete pendingRequestId;

        if (err.length > 0) revert OracleFailed(err);

        // Response is "1" when milestone is closed, "0" otherwise.
        if (response.length > 0 && response[0] == 0x31 /* "1" */) {
            state = State.Released;
            emit MilestoneReleased(requestId);
        }
    }

    // ── Squeeze ──────────────────────────────────────────────────────────────

    /**
     * @notice Squeeze streams from DripsHub to the contributor.
     *         Can only be called after the milestone is Released.
     * @param historyHash    Drips history hash for the sender.
     * @param streamsHistory Encoded streams history.
     */
    function squeeze(
        bytes32 historyHash,
        bytes calldata streamsHistory
    ) external {
        if (state != State.Released) revert StillLocked();
        emit Squeezed(msg.sender);
        dripsHub.squeezeStreams(accountId, erc20, senderId, historyHash, streamsHistory);
    }
}
