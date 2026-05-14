// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

/// @dev Minimal interface matching what FunctionsClient expects from the router.
interface IFunctionsClientCallback {
    function handleOracleFulfillment(
        bytes32 requestId,
        bytes memory response,
        bytes memory err
    ) external;
}

/**
 * @title MockRouter
 * @notice Simulates the Chainlink Functions Router for local tests.
 *         sendRequest returns a deterministic requestId; fulfill lets the
 *         test drive the oracle callback.
 */
contract MockRouter {
    uint256 private _nonce;

    function sendRequest(
        uint64,       // subscriptionId
        bytes memory, // data
        uint16,       // dataVersion
        uint32,       // callbackGasLimit
        bytes32       // donId
    ) external returns (bytes32 requestId) {
        requestId = keccak256(abi.encodePacked(msg.sender, ++_nonce));
    }

    /// @notice Called by the test to simulate the DON callback.
    function fulfill(
        address client,
        bytes32 requestId,
        bytes memory response,
        bytes memory err
    ) external {
        IFunctionsClientCallback(client).handleOracleFulfillment(requestId, response, err);
    }
}

/**
 * @title MockDripsHub
 * @notice Records whether squeezeStreams was called.
 */
contract MockDripsHub {
    bool public squeezeCalled;

    function squeezeStreams(
        uint256,  // accountId
        address,  // erc20
        uint256,  // senderId
        bytes32,  // historyHash
        bytes memory // streamsHistory
    ) external {
        squeezeCalled = true;
    }
}
