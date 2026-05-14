# Milestone-Locked Wave Escrow

> **Funds are only "Squeezed" from the Drips Hub to the contributor once a GitHub Milestone is closed.**

A trustless escrow layer built on top of [Drips Protocol](https://www.drips.network/) that uses [Chainlink Functions](https://docs.chain.link/chainlink-functions) to verify real-world GitHub activity before releasing a stream of tokens to a contributor.

---

## Table of Contents

- [Overview](#overview)
- [How It Works](#how-it-works)
- [Architecture](#architecture)
- [Contract State Machine](#contract-state-machine)
- [Smart Contract](#smart-contract)
- [Chainlink Functions Oracle](#chainlink-functions-oracle)
- [Project Structure](#project-structure)
- [Setup & Installation](#setup--installation)
- [Environment Variables](#environment-variables)
- [Running Tests](#running-tests)
- [Deployment](#deployment)
- [Security Considerations](#security-considerations)

---

## Overview

Traditional grant or bounty systems rely on a trusted third party to verify that work has been completed before releasing funds. **Milestone-Locked Wave Escrow** removes that trust assumption by:

1. Streaming funds continuously via Drips Protocol (the stream is set up off-chain by the depositor).
2. Locking the **squeeze** action — the step that actually moves streamed funds to the contributor — behind an on-chain oracle check.
3. Using **Chainlink Functions** to fetch the GitHub Milestone status directly from the GitHub REST API, with the result written on-chain.

No multisig. No admin key. No manual approval. The milestone closing event on GitHub is the sole trigger.

---

## How It Works

```
Depositor                  MilestoneEscrow              Chainlink DON           GitHub API
    │                            │                            │                      │
    │  requestMilestoneCheck()   │                            │                      │
    │──────────────────────────▶│                            │                      │
    │                            │  sendRequest(JS source)   │                      │
    │                            │──────────────────────────▶│                      │
    │                            │                            │  GET /milestones/N   │
    │                            │                            │─────────────────────▶│
    │                            │                            │  { closed_at: "..." }│
    │                            │                            │◀─────────────────────│
    │                            │  fulfillRequest("1")       │                      │
    │                            │◀──────────────────────────│                      │
    │                            │                            │                      │
    │                            │  state = Released          │                      │
    │                            │                            │                      │
Contributor                      │                            │                      │
    │  squeeze(historyHash, ...)  │                            │                      │
    │──────────────────────────▶│                            │                      │
    │                            │  DripsHub.squeezeStreams() │                      │
    │                            │──────────────────────────▶│                      │
    │◀─────────────────── tokens transferred ────────────────│                      │
```

---

## Architecture

| Component | Location | Description |
|-----------|----------|-------------|
| `MilestoneEscrow.sol` | `contracts/` | Core escrow contract. Inherits `FunctionsClient`. Manages state and squeeze gating. |
| `githubMilestone.js` | `functions/` | Chainlink Functions JS source. Polls GitHub REST API for `closed_at`. |
| `Mocks.sol` | `contracts/test/` | `MockRouter` and `MockDripsHub` for local Hardhat testing. |
| `deploy.js` | `scripts/` | Hardhat deployment script. Computes `sourceHash` and deploys the contract. |
| `MilestoneEscrow.test.js` | `test/` | Full test suite covering all state transitions and access control. |

### Dependency Graph

```
MilestoneEscrow.sol
├── @chainlink/contracts — FunctionsClient, FunctionsRequest
└── IDripsHub (inline interface) — squeezeStreams()
```

---

## Contract State Machine

```
  ┌──────────┐    oracle returns "1"    ┌──────────────┐
  │  Locked  │ ──────────────────────▶ │   Released   │
  └──────────┘                         └──────────────┘
       │                                      │
  squeeze() reverts                    squeeze() executes
  with StillLocked                     DripsHub.squeezeStreams()
```

- The transition is **one-way and permanent** — once Released, the contract cannot be re-locked.
- `requestMilestoneCheck` reverts with `AlreadyReleased` if called after the state has flipped.
- The oracle response `"0"` (milestone still open) leaves the state unchanged; the depositor can re-trigger the check later.

---

## Smart Contract

```solidity
// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {FunctionsClient} from "@chainlink/contracts/src/v0.8/functions/v1_0_0/FunctionsClient.sol";
import {FunctionsRequest} from "@chainlink/contracts/src/v0.8/functions/v1_0_0/libraries/FunctionsRequest.sol";

interface IDripsHub {
    function squeezeStreams(
        uint256 accountId,
        address erc20,
        uint256 senderId,
        bytes32 historyHash,
        bytes memory streamsHistory
    ) external;
}

contract MilestoneEscrow is FunctionsClient {
    using FunctionsRequest for FunctionsRequest.Request;

    enum State { Locked, Released }
    State public state;

    address public immutable depositor;
    address public immutable contributor;
    IDripsHub public immutable dripsHub;

    // Drips squeeze params
    uint256 public immutable accountId;
    address public immutable erc20;
    uint256 public immutable senderId;

    // Chainlink Functions config
    bytes32 public immutable donId;
    uint64  public immutable subscriptionId;
    uint32  public constant  GAS_LIMIT = 300_000;

    // Hash of the JS oracle source — prevents source substitution
    bytes32 public sourceHash;

    bytes32 public pendingRequestId;

    // ── Events ──────────────────────────────────────────────────────────────
    event OracleRequested(bytes32 indexed requestId);
    event MilestoneReleased(bytes32 indexed requestId);
    event Squeezed(address indexed caller);

    // ── Errors ───────────────────────────────────────────────────────────────
    error NotDepositor();
    error StillLocked();
    error AlreadyReleased();
    error UnknownRequest(bytes32 requestId);
    error OracleFailed(bytes memory err);

    constructor(
        address _router,
        bytes32 _donId,
        uint64  _subscriptionId,
        address _dripsHub,
        uint256 _accountId,
        address _erc20,
        uint256 _senderId,
        address _depositor,
        address _contributor,
        bytes32 _sourceHash
    ) FunctionsClient(_router) {
        donId          = _donId;
        subscriptionId = _subscriptionId;
        dripsHub       = IDripsHub(_dripsHub);
        accountId      = _accountId;
        erc20          = _erc20;
        senderId       = _senderId;
        depositor      = _depositor;
        contributor    = _contributor;
        sourceHash     = _sourceHash;
        state          = State.Locked;
    }

    /// @notice Depositor triggers the oracle check.
    /// @param source  The JS oracle source (must match sourceHash).
    /// @param args    [repoOwner, repoName, milestoneNumber]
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

    /// @dev Chainlink Functions callback — called by the router.
    function fulfillRequest(
        bytes32 requestId,
        bytes memory response,
        bytes memory err
    ) internal override {
        if (requestId != pendingRequestId) revert UnknownRequest(requestId);
        delete pendingRequestId;

        if (err.length > 0) revert OracleFailed(err);

        // response[0] == 0x31 is ASCII "1"
        if (response.length > 0 && response[0] == 0x31) {
            state = State.Released;
            emit MilestoneReleased(requestId);
        }
    }

    /// @notice Squeeze streamed funds to the contributor.
    ///         Callable by anyone once the milestone is Released.
    function squeeze(
        bytes32 historyHash,
        bytes calldata streamsHistory
    ) external {
        if (state != State.Released) revert StillLocked();
        emit Squeezed(msg.sender);
        dripsHub.squeezeStreams(accountId, erc20, senderId, historyHash, streamsHistory);
    }
}
```

### Key Design Decisions

| Decision | Rationale |
|----------|-----------|
| `sourceHash` stored at deploy time | Prevents the depositor from swapping the JS source to a malicious script after deployment. |
| `pendingRequestId` cleared on fulfillment | Prevents replay of a fulfilled request. |
| `fulfillRequest` reverts on oracle error | Ensures a failed DON call does not silently leave the contract in an ambiguous state. |
| `squeeze` is permissionless once Released | Anyone can trigger the final transfer — the contributor doesn't need to be online at the exact moment. |

---

## Chainlink Functions Oracle

The JavaScript source (`functions/githubMilestone.js`) runs inside the Chainlink DON sandbox:

```javascript
// args[0] = repo owner  (e.g. "octocat")
// args[1] = repo name   (e.g. "Hello-World")
// args[2] = milestone number as string (e.g. "1")
// Returns bytes("1") if closed_at is non-null, bytes("0") otherwise.

const [owner, repo, number] = args;

const response = await Functions.makeHttpRequest({
  url: `https://api.github.com/repos/${owner}/${repo}/milestones/${number}`,
  headers: { "User-Agent": "chainlink-functions" },
});

if (response.error) throw new Error(`HTTP error: ${response.status}`);

const closed = response.data.closed_at !== null &&
               response.data.closed_at !== undefined &&
               response.data.closed_at !== "";

return Functions.encodeString(closed ? "1" : "0");
```

The DON fetches the milestone from the GitHub REST API. The `closed_at` field is `null` for open milestones and an ISO 8601 timestamp when closed. The script encodes the result as a single ASCII byte (`"1"` or `"0"`) to minimise on-chain decoding cost.

---

## Project Structure

```
Milestone-Locked Wave Escrow/
├── contracts/
│   ├── MilestoneEscrow.sol       # Core escrow contract
│   └── test/
│       └── Mocks.sol             # MockRouter + MockDripsHub
├── functions/
│   └── githubMilestone.js        # Chainlink Functions JS oracle source
├── scripts/
│   └── deploy.js                 # Hardhat deployment script
├── test/
│   └── MilestoneEscrow.test.js   # Mocha/Chai test suite
├── .env.example                  # Environment variable template
├── hardhat.config.js
├── package.json
└── README.md
```

---

## Setup & Installation

```bash
# 1. Clone the repo
git clone https://github.com/your-org/milestone-locked-wave-escrow.git
cd milestone-locked-wave-escrow

# 2. Install dependencies
npm install

# 3. Copy and fill in environment variables
cp .env.example .env
```

---

## Environment Variables

| Variable | Description |
|----------|-------------|
| `RPC_URL` | Sepolia RPC endpoint (e.g. Infura or Alchemy) |
| `PRIVATE_KEY` | Deployer wallet private key (with `0x` prefix) |
| `ETHERSCAN_API_KEY` | For contract verification (optional) |
| `CL_ROUTER` | Chainlink Functions Router address on Sepolia |
| `CL_DON_ID` | DON ID string (e.g. `fun-ethereum-sepolia-1`) |
| `CL_SUBSCRIPTION_ID` | Your Chainlink Functions subscription ID |
| `DRIPS_HUB` | DripsHub contract address on Sepolia |
| `DEPOSITOR` | Depositor wallet address |
| `CONTRIBUTOR` | Contributor wallet address |
| `GITHUB_REPO_OWNER` | GitHub repository owner (e.g. `octocat`) |
| `GITHUB_REPO_NAME` | GitHub repository name (e.g. `Hello-World`) |
| `GITHUB_MILESTONE_NUMBER` | The milestone number to track (e.g. `1`) |

> Get a Chainlink Functions subscription at [functions.chain.link](https://functions.chain.link). Fund it with LINK before deploying.

---

## Running Tests

Tests run entirely on a local Hardhat network using `MockRouter` and `MockDripsHub` — no live RPC or LINK required.

```bash
npm test
```

The test suite covers:

- Initial `Locked` state on deployment
- `NotDepositor` revert for unauthorised callers
- `source mismatch` revert when JS source hash doesn't match
- `OracleRequested` event emission and `pendingRequestId` assignment
- State flips to `Released` when oracle returns `"1"`
- State stays `Locked` when oracle returns `"0"`
- `UnknownRequest` revert for unexpected `requestId` in fulfillment
- `StillLocked` revert when `squeeze` is called before release
- Successful `DripsHub.squeezeStreams` call after release
- `AlreadyReleased` revert on duplicate `requestMilestoneCheck`

---

## Deployment

```bash
npm run deploy
```

The deploy script:
1. Reads `functions/githubMilestone.js` and computes its `keccak256` hash.
2. Deploys `MilestoneEscrow` with all constructor arguments from `.env`.
3. Prints the deployed contract address and `sourceHash`.

After deployment, add the contract address as a consumer to your Chainlink Functions subscription at [functions.chain.link](https://functions.chain.link).

---

## Security Considerations

- **Source hash binding** — The JS oracle source is hash-locked at deploy time. Any modification to `githubMilestone.js` after deployment will cause `requestMilestoneCheck` to revert.
- **Single pending request** — Only one oracle request can be in-flight at a time. A new request cannot be sent until the previous one is fulfilled.
- **No admin functions** — There is no `owner`, no `pause`, and no upgrade mechanism. The contract is immutable after deployment.
- **Oracle error handling** — If the Chainlink DON returns an error (e.g. GitHub API is down), `fulfillRequest` reverts and the state remains `Locked`. The depositor can re-trigger the check.
- **Permissionless squeeze** — Once Released, `squeeze` can be called by anyone. This is intentional: it ensures the contributor is never blocked by liveness requirements.
