# Confidential Invoice Escrow — FHE escrow-split payments on BNB Chain

**BNB Chain Privacy Hackathon (HackQuest), Zama track submission.**

A merchant issues an invoice; the buyer pays it into escrow; the escrow splits the
payment across supplier / logistics / platform. Inside the release window the buyer
can refund any share; after the window each recipient claims theirs. That flow is
OrbitPay (built for Stellar Hacks). This project is its **FHE port**: the invoice
amount, every share, every balance and the paid/unpaid flag are Zama FHEVM
ciphertexts (`euint64` / `ebool`) from end to end. The chain, other users and even
the contract itself never see a plaintext amount — each party decrypts only its own
values off-chain through the FHEVM ACL.

## How the privacy works (Zama FHEVM)

- **Encrypted invoice**: `createInvoice` takes the amount as an encrypted input
  (`externalEuint64` + ZK input proof). Shares are derived homomorphically:
  `share = amount * bps / 10000`, remainder to the last recipient, so encrypted
  shares always sum exactly to the encrypted total.
- **Confidential payment check**: `pay` moves funds only when
  `FHE.eq(payment, amount) AND FHE.ge(buyerBalance, amount)` — evaluated on
  ciphertexts with `FHE.select`. A wrong amount or insufficient balance moves
  zero, and the transaction looks identical either way: the chain cannot tell a
  failed payment from a successful one.
- **Time-window escrow**: release time is public metadata (like OrbitPay's Stellar
  time predicates). Before it, only the buyer can refund a share; at/after it,
  only the recipient can claim. Refund/claim amounts are `FHE.select(paid, share, 0)`,
  so an unpaid invoice can never release funds.
- **ACL-scoped decryption**: the merchant and buyer can decrypt the amount and the
  paid flag; each recipient can decrypt only their own share; balances are
  decryptable only by their owner. Split percentages and timestamps are public
  business rules (they carry no amount information).
- **One payment attempt per invoice** (plaintext guard): prevents refund-then-repay
  griefing against zeroed shares. A failed attempt means the merchant issues a
  fresh invoice.

## Architecture

```
contracts/ConfidentialInvoiceEscrow.sol   escrow + confidential ledger (euint64 balances)
test/ConfidentialInvoiceEscrow.ts         5 end-to-end tests on the local FHEVM mock
scripts/demo.ts                           scripted walkthrough (mint → invoice → pay → refund → claim)
ignition/modules/                         deployment module (localhost / BSC testnet)
docs/test-output.txt                      real local test run
docs/demo-output.txt                      real local demo run
docs/demo-outline.md                      3-minute video pitch outline + screenshot list
```

Token model: balances live in a minimal confidential ledger inside the contract so
the escrow logic is self-contained and testable today. `demoMint` is a testnet
faucet for that ledger. The production step is to swap the ledger for an ERC-7984
confidential token (Zama's cUSDC on BSC testnet) and pull payments with
`confidentialTransferFrom` — the escrow state machine does not change.

## Run it

Requires Node.js ≥ 22.23.4.

```bash
npm install
npm test                 # 5 tests on the local FHEVM mock coprocessor
npm run demo             # end-to-end walkthrough, prints owner-decrypted balances
npm run compile
```

Deploy to BSC testnet (chain 97 — Zama's coprocessor is live there; see
`@fhevm/solidity` `ZamaConfig`):

```bash
npx hardhat keystore set BSC_TESTNET_PRIVATE_KEY   # funded testnet account
npm run deploy:bscTestnet
```

Testnet tBNB comes from the BNB Chain testnet faucet
(https://www.bnbchain.org/en/testnet-faucet); the demo ledger needs no token
faucet because `demoMint` credits encrypted demo units directly.

## Relation to OrbitPay (Stellar)

| OrbitPay (Stellar) | This project (BNB Chain + Zama FHE) |
|---|---|
| Invoice + split rule (bps) | Same: invoice + plaintext bps split rules |
| Claimable balances, recipient = NOT(before T), buyer = before T | Same window semantics: refund before T, claim at/after T |
| Path payment converts any asset to exact invoice amount | Confidential exact-amount check via `FHE.eq` + `FHE.select` (conversion is a token-layer concern) |
| Amounts public on-chain (testnet txs) | Amounts are FHE ciphertexts; only owners decrypt |
| Refund after window rejected by ledger (`op_cannot_claim`) | Refund after window reverts (`WindowClosed`); unpaid shares move 0 via `select` |

## Honest scope

**Verified locally (this repo, real outputs in `docs/`)**
- Contract compiles (solc 0.8.27, viaIR) and all 5 tests pass on the local FHEVM
  mock: exact encrypted split math, pay → in-window refund → post-window claims,
  zero-move on amount mismatch, zero-move on insufficient balance, invalid-split
  and non-party reverts.
- Demo script runs the full flow and prints owner-decrypted balances
  (1000 → 900 → 970 refund → 20/10 claims).

**Live on BSC testnet (chain 97, deployed 2026-12-18)**
- Contract: `0x3d23f77c3a86745be062bd4b711af8d92509e599`
  ([BscScan](https://testnet.bscscan.com/address/0x3d23f77c3a86745be062bd4b711af8d92509e599))
- Deploy tx: `0x36e51b81b6ce5dd3142d91e39f11261dff92b21fc02e420bd657d3733043a51c`
  (block 149189472, gas used 1,920,443; deployer
  `0xceA73e58669bf23C09711Df95760b2d213e5D712`, funded with 0.1 tBNB from the
  BNB Chain Telegram support faucet)
- Deployed with `scripts/deploy-bsc-testnet.mjs` (viem `deployContract`);
  the Ignition route hung in this environment before sending any transaction.

**Not yet done**
- ERC-7984 token integration (cUSDC) and a web UI are scoped but not built; the
  demo ledger + `demoMint` stand in for them.
- Amounts must stay below 2^50 minor units (euint64 headroom for `amount * 10000`).
