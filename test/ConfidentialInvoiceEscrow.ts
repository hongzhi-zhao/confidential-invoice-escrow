import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { network } from 'hardhat';

void describe('ConfidentialInvoiceEscrow', async function () {
  const connection = await network.create();
  const { fhevm, viem } = connection;
  const [merchant, buyer, supplier, logistics, platform] = await viem.getWalletClients();
  const testClient = await viem.getTestClient();

  const WINDOW = 3600; // 1h release window

  async function deploy() {
    return viem.deployContract('ConfidentialInvoiceEscrow');
  }

  async function enc64(contractAddress: `0x${string}`, userAddress: `0x${string}`, value: number) {
    return fhevm.helpers.encryptUint64({ value, contractAddress, userAddress });
  }

  async function validity() {
    // Anchor the decrypt permit to chain time: the mock KMS rejects permits
    // whose start timestamp is ahead of the chain clock.
    const block = await (await viem.getPublicClient()).getBlock();
    return { startTimestamp: Number(block.timestamp) - 60, durationDays: 1 };
  }

  async function dec64(contractAddress: `0x${string}`, userAddress: `0x${string}`, handle: `0x${string}`) {
    return fhevm.helpers.decryptUint64({
      euint64: handle,
      contractAddress,
      userAddress,
      options: { validity: await validity() },
    });
  }

  async function decBool(contractAddress: `0x${string}`, userAddress: `0x${string}`, handle: `0x${string}`) {
    return fhevm.helpers.decryptBool({
      ebool: handle,
      contractAddress,
      userAddress,
      options: { validity: await validity() },
    });
  }

  async function balance(escrow: Awaited<ReturnType<typeof deploy>>, account: `0x${string}`) {
    const handle = await escrow.read.balanceOf([account]);
    if (handle === '0x0000000000000000000000000000000000000000000000000000000000000000') return 0n;
    return dec64(escrow.address, account, handle);
  }

  async function fundedInvoice(escrow: Awaited<ReturnType<typeof deploy>>, windowSeconds: number = WINDOW) {
    // Buyer starts with 1000 demo units.
    const mint = await enc64(escrow.address, buyer.account.address, 1000);
    await escrow.write.demoMint([buyer.account.address, mint.externalEuint64, mint.inputProof], { account: buyer.account });

    const now = Number((await (await viem.getPublicClient()).getBlock()).timestamp);
    const amount = await enc64(escrow.address, merchant.account.address, 100);
    await escrow.write.createInvoice(
      [
        buyer.account.address,
        amount.externalEuint64,
        amount.inputProof,
        BigInt(now + windowSeconds),
        [supplier.account.address, logistics.account.address, platform.account.address],
        [7000, 2000, 1000],
      ],
      { account: merchant.account },
    );
    return 0n; // first invoice id
  }

  void it('computes encrypted shares that sum exactly to the invoice total', async function () {
    const escrow = await deploy();
    const id = await fundedInvoice(escrow);

    const shares = [
      await dec64(escrow.address, supplier.account.address, await escrow.read.getShare([id, 0n])),
      await dec64(escrow.address, logistics.account.address, await escrow.read.getShare([id, 1n])),
      await dec64(escrow.address, platform.account.address, await escrow.read.getShare([id, 2n])),
    ];
    assert.deepEqual(shares, [70n, 20n, 10n]);
    assert.equal(
      await dec64(escrow.address, merchant.account.address, await escrow.read.getEncryptedAmount([id])),
      100n,
    );
  });

  void it('moves zero funds when the payment amount does not match the invoice', async function () {
    const escrow = await deploy();
    const id = await fundedInvoice(escrow);

    const wrong = await enc64(escrow.address, buyer.account.address, 99);
    await escrow.write.pay([id, wrong.externalEuint64, wrong.inputProof], { account: buyer.account });

    assert.equal(await balance(escrow, buyer.account.address), 1000n);
    const paid = await decBool(escrow.address, merchant.account.address, await escrow.read.isPaid([id]));
    assert.equal(paid, false);

    // A second payment attempt is rejected (one attempt per invoice).
    const retry = await enc64(escrow.address, buyer.account.address, 100);
    await assert.rejects(
      escrow.write.pay([id, retry.externalEuint64, retry.inputProof], { account: buyer.account }),
    );
  });

  void it('moves zero funds when the buyer balance cannot cover the invoice', async function () {
    const escrow = await deploy();
    // Invoice of 100 but buyer only minted 50.
    const mint = await enc64(escrow.address, buyer.account.address, 50);
    await escrow.write.demoMint([buyer.account.address, mint.externalEuint64, mint.inputProof], { account: buyer.account });
    const now = Number((await (await viem.getPublicClient()).getBlock()).timestamp);
    const amount = await enc64(escrow.address, merchant.account.address, 100);
    await escrow.write.createInvoice(
      [buyer.account.address, amount.externalEuint64, amount.inputProof, BigInt(now + WINDOW), [supplier.account.address], [10000]],
      { account: merchant.account },
    );

    const payment = await enc64(escrow.address, buyer.account.address, 100);
    await escrow.write.pay([0n, payment.externalEuint64, payment.inputProof], { account: buyer.account });

    assert.equal(await balance(escrow, buyer.account.address), 50n);
    const paid = await decBool(escrow.address, merchant.account.address, await escrow.read.isPaid([0n]));
    assert.equal(paid, false);
  });

  void it('rejects invalid split rules and non-party callers', async function () {
    const escrow = await deploy();
    const now = Number((await (await viem.getPublicClient()).getBlock()).timestamp);
    const amount = await enc64(escrow.address, merchant.account.address, 100);

    await assert.rejects(
      escrow.write.createInvoice(
        [buyer.account.address, amount.externalEuint64, amount.inputProof, BigInt(now + WINDOW), [supplier.account.address], [9000]],
        { account: merchant.account },
      ),
    );

    const id = await fundedInvoice(escrow);
    const payment = await enc64(escrow.address, supplier.account.address, 100);
    await assert.rejects(
      escrow.write.pay([id, payment.externalEuint64, payment.inputProof], { account: supplier.account }),
    );
    await assert.rejects(escrow.write.refundShare([id, 0n], { account: merchant.account }));
  });
  void it('pays the exact amount, refunds in-window, then claims after the window', async function () {
    const escrow = await deploy();
    const id = await fundedInvoice(escrow, 6);

    const payment = await enc64(escrow.address, buyer.account.address, 100);
    await escrow.write.pay([id, payment.externalEuint64, payment.inputProof], { account: buyer.account });

    assert.equal(await balance(escrow, buyer.account.address), 900n);
    const paid = await decBool(escrow.address, merchant.account.address, await escrow.read.isPaid([id]));
    assert.equal(paid, true);

    // In-window: buyer refunds the supplier share (70).
    await escrow.write.refundShare([id, 0n], { account: buyer.account });
    assert.equal(await balance(escrow, buyer.account.address), 970n);

    // Claim before the window closes must revert.
    await assert.rejects(escrow.write.claimShare([id, 1n], { account: logistics.account }));

    // Wait out the 6s release window in real time (avoids mock-KMS clock skew).
    await new Promise((r) => setTimeout(r, 7000));
    await testClient.mine({ blocks: 1 });

    // Refund after the window must revert.
    await assert.rejects(escrow.write.refundShare([id, 1n], { account: buyer.account }));

    await escrow.write.claimShare([id, 1n], { account: logistics.account });
    await escrow.write.claimShare([id, 2n], { account: platform.account });
    assert.equal(await balance(escrow, logistics.account.address), 20n);
    assert.equal(await balance(escrow, platform.account.address), 10n);
    assert.equal(await balance(escrow, supplier.account.address), 0n); // refunded share pays nothing

    // Double-claim must revert.
    await assert.rejects(escrow.write.claimShare([id, 1n], { account: logistics.account }));
  });

});
