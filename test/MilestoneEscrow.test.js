// test/MilestoneEscrow.test.js
const { ethers } = require("hardhat");
const { expect } = require("chai");
const fs = require("fs");
const path = require("path");

// ── Minimal mock contracts ────────────────────────────────────────────────────

// Deployed inline via bytecode so we don't need extra .sol files.
const MOCK_ROUTER_ABI = [
  "function sendRequest(uint64,bytes,uint16,uint32,bytes32) external returns (bytes32)",
];

const MOCK_DRIPS_ABI = [
  "function squeezeStreams(uint256,address,uint256,bytes32,bytes) external",
  "function squeezeCalled() external view returns (bool)",
];

// ── Helpers ───────────────────────────────────────────────────────────────────

async function deployMocks(deployer) {
  // MockRouter — returns a deterministic requestId
  const MockRouter = await ethers.getContractFactory("MockRouter");
  const router = await MockRouter.deploy();

  // MockDripsHub — records whether squeezeStreams was called
  const MockDripsHub = await ethers.getContractFactory("MockDripsHub");
  const dripsHub = await MockDripsHub.deploy();

  return { router, dripsHub };
}

async function deployEscrow(router, dripsHub, depositor, contributor, sourceHash) {
  const donId = ethers.zeroPadBytes(ethers.toUtf8Bytes("fun-ethereum-sepolia-1"), 32);
  const Factory = await ethers.getContractFactory("MilestoneEscrow");
  return Factory.deploy(
    await router.getAddress(),
    donId,
    1,                          // subscriptionId
    await dripsHub.getAddress(),
    BigInt(contributor.address),
    ethers.ZeroAddress,
    BigInt(depositor.address),
    depositor.address,
    contributor.address,
    sourceHash
  );
}

// ── Tests ─────────────────────────────────────────────────────────────────────

describe("MilestoneEscrow", function () {
  let escrow, router, dripsHub;
  let depositor, contributor, stranger;
  let source, sourceHash;

  before(async function () {
    [depositor, contributor, stranger] = await ethers.getSigners();

    source = fs.readFileSync(
      path.join(__dirname, "../functions/githubMilestone.js"),
      "utf8"
    );
    sourceHash = ethers.keccak256(ethers.toUtf8Bytes(source));
  });

  beforeEach(async function () {
    ({ router, dripsHub } = await deployMocks(depositor));
    escrow = await deployEscrow(router, dripsHub, depositor, contributor, sourceHash);
  });

  // ── Initial state ──────────────────────────────────────────────────────────

  it("starts in Locked state", async function () {
    expect(await escrow.state()).to.equal(0); // State.Locked
  });

  // ── requestMilestoneCheck ──────────────────────────────────────────────────

  it("reverts if non-depositor calls requestMilestoneCheck", async function () {
    await expect(
      escrow.connect(stranger).requestMilestoneCheck(source, ["o", "r", "1"])
    ).to.be.revertedWithCustomError(escrow, "NotDepositor");
  });

  it("reverts on source hash mismatch", async function () {
    await expect(
      escrow.connect(depositor).requestMilestoneCheck("bad source", ["o", "r", "1"])
    ).to.be.revertedWith("source mismatch");
  });

  it("emits OracleRequested and sets pendingRequestId", async function () {
    const tx = await escrow
      .connect(depositor)
      .requestMilestoneCheck(source, ["octocat", "Hello-World", "1"]);
    const receipt = await tx.wait();
    const event = receipt.logs.find(
      (l) => l.fragment && l.fragment.name === "OracleRequested"
    );
    expect(event).to.not.be.undefined;
    expect(await escrow.pendingRequestId()).to.not.equal(ethers.ZeroHash);
  });

  // ── fulfillRequest (via router simulation) ─────────────────────────────────

  it("releases when oracle returns '1'", async function () {
    await escrow
      .connect(depositor)
      .requestMilestoneCheck(source, ["octocat", "Hello-World", "1"]);

    const reqId = await escrow.pendingRequestId();

    // Router calls fulfillRequest on the escrow directly (simulated)
    await router.fulfill(await escrow.getAddress(), reqId, "0x31", "0x"); // "1"

    expect(await escrow.state()).to.equal(1); // State.Released
  });

  it("stays Locked when oracle returns '0'", async function () {
    await escrow
      .connect(depositor)
      .requestMilestoneCheck(source, ["octocat", "Hello-World", "1"]);

    const reqId = await escrow.pendingRequestId();
    await router.fulfill(await escrow.getAddress(), reqId, "0x30", "0x"); // "0"

    expect(await escrow.state()).to.equal(0); // State.Locked
  });

  it("reverts on unknown requestId in fulfillment", async function () {
    await expect(
      router.fulfill(await escrow.getAddress(), ethers.ZeroHash, "0x31", "0x")
    ).to.be.revertedWithCustomError(escrow, "UnknownRequest");
  });

  // ── squeeze ────────────────────────────────────────────────────────────────

  it("reverts squeeze when still Locked", async function () {
    await expect(
      escrow.connect(contributor).squeeze(ethers.ZeroHash, "0x")
    ).to.be.revertedWithCustomError(escrow, "StillLocked");
  });

  it("calls dripsHub.squeezeStreams after release", async function () {
    // Release via oracle
    await escrow
      .connect(depositor)
      .requestMilestoneCheck(source, ["octocat", "Hello-World", "1"]);
    const reqId = await escrow.pendingRequestId();
    await router.fulfill(await escrow.getAddress(), reqId, "0x31", "0x");

    await escrow.connect(contributor).squeeze(ethers.ZeroHash, "0x");
    expect(await dripsHub.squeezeCalled()).to.be.true;
  });

  it("reverts requestMilestoneCheck after release", async function () {
    await escrow
      .connect(depositor)
      .requestMilestoneCheck(source, ["octocat", "Hello-World", "1"]);
    const reqId = await escrow.pendingRequestId();
    await router.fulfill(await escrow.getAddress(), reqId, "0x31", "0x");

    await expect(
      escrow.connect(depositor).requestMilestoneCheck(source, ["o", "r", "1"])
    ).to.be.revertedWithCustomError(escrow, "AlreadyReleased");
  });
});
