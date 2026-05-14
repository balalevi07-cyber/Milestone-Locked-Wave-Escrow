// scripts/deploy.js
const { ethers } = require("hardhat");
const fs = require("fs");
const path = require("path");
require("dotenv").config();

async function main() {
  // ── Compute sourceHash from the JS oracle file ──────────────────────────
  const source = fs.readFileSync(
    path.join(__dirname, "../functions/githubMilestone.js"),
    "utf8"
  );
  const sourceHash = ethers.keccak256(ethers.toUtf8Bytes(source));

  // ── Read env ─────────────────────────────────────────────────────────────
  const {
    CL_ROUTER,
    CL_DON_ID,
    CL_SUBSCRIPTION_ID,
    DRIPS_HUB,
    DEPOSITOR,
    CONTRIBUTOR,
  } = process.env;

  // accountId / senderId are Drips uint256 account identifiers derived from addresses
  const accountId = BigInt(CONTRIBUTOR);   // simplest mapping; adjust as needed
  const senderId  = BigInt(DEPOSITOR);
  const erc20     = ethers.ZeroAddress;    // replace with actual token if not native

  const donIdBytes32 = ethers.zeroPadBytes(ethers.toUtf8Bytes(CL_DON_ID), 32);

  const Factory = await ethers.getContractFactory("MilestoneEscrow");
  const escrow = await Factory.deploy(
    CL_ROUTER,
    donIdBytes32,
    Number(CL_SUBSCRIPTION_ID),
    DRIPS_HUB,
    accountId,
    erc20,
    senderId,
    DEPOSITOR,
    CONTRIBUTOR,
    sourceHash
  );

  await escrow.waitForDeployment();
  const addr = await escrow.getAddress();

  console.log(`MilestoneEscrow deployed: ${addr}`);
  console.log(`sourceHash:               ${sourceHash}`);
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
