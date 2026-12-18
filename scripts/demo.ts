import { network } from 'hardhat';

// End-to-end demo of the confidential invoice escrow on the local FHEVM mock.
// Every amount below is decrypted off-chain by its owner through the ACL —
// the chain itself only ever stores ciphertexts.
const connection = await network.create();
const { fhevm, viem } = connection;
const [merchant, buyer, supplier, logistics, platform] = await viem.getWalletClients();
const testClient = await viem.getTestClient();

const escrow = await viem.deployContract('ConfidentialInvoiceEscrow');
console.log(`ConfidentialInvoiceEscrow deployed at ${escrow.address}`);

async function validity() {
  const block = await (await viem.getPublicClient()).getBlock();
  return { startTimestamp: Number(block.timestamp) - 60, durationDays: 1 };
}
async function enc(user: `0x${string}`, value: number) {
  return fhevm.helpers.encryptUint64({ value, contractAddress: escrow.address, userAddress: user });
}
async function bal(account: `0x${string}`) {
  const handle = await escrow.read.balanceOf([account]);
  if (handle === '0x0000000000000000000000000000000000000000000000000000000000000000') return 0n;
  return fhevm.helpers.decryptUint64({
    euint64: handle,
    contractAddress: escrow.address,
    userAddress: account,
    options: { validity: await validity() },
  });
}

// 1. Buyer receives 1000 demo units (testnet faucet of the demo ledger).
const mint = await enc(buyer.account.address, 1000);
await escrow.write.demoMint([buyer.account.address, mint.externalEuint64, mint.inputProof], { account: buyer.account });
console.log(`[1] buyer demo balance: ${await bal(buyer.account.address)}`);

// 2. Merchant issues an encrypted invoice: 100 units, split 70/20/10, 6s window.
const now = Number((await (await viem.getPublicClient()).getBlock()).timestamp);
const amount = await enc(merchant.account.address, 100);
await escrow.write.createInvoice(
  [
    buyer.account.address,
    amount.externalEuint64,
    amount.inputProof,
    BigInt(now + 6),
    [supplier.account.address, logistics.account.address, platform.account.address],
    [7000, 2000, 1000],
  ],
  { account: merchant.account },
);
console.log('[2] invoice #0 created (amount encrypted; splits 70/20/10 are public rules)');

// 3. Buyer pays the exact encrypted amount.
const payment = await enc(buyer.account.address, 100);
await escrow.write.pay([0n, payment.externalEuint64, payment.inputProof], { account: buyer.account });
console.log(`[3] buyer paid; buyer balance: ${await bal(buyer.account.address)}`);

// 4. Inside the window the buyer refunds the supplier share.
await escrow.write.refundShare([0n, 0n], { account: buyer.account });
console.log(`[4] supplier share refunded in-window; buyer balance: ${await bal(buyer.account.address)}`);

// 5. After the window, recipients claim.
await new Promise((r) => setTimeout(r, 7000));
await testClient.mine({ blocks: 1 });
await escrow.write.claimShare([0n, 1n], { account: logistics.account });
await escrow.write.claimShare([0n, 2n], { account: platform.account });
console.log(`[5] logistics claimed: ${await bal(logistics.account.address)}`);
console.log(`[5] platform claimed:  ${await bal(platform.account.address)}`);
console.log(`[5] supplier balance:  ${await bal(supplier.account.address)} (share was refunded)`);
console.log('Demo complete. On-chain, every amount above exists only as FHE ciphertext.');
