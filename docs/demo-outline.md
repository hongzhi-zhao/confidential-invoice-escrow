# Demo video outline (≤ 3 minutes, English)

Goal: show a full confidential invoice lifecycle where the chain never sees an
amount, and prove the escrow rules hold (refund window, exact-payment check).

## Script outline

1. **Hook (0:00–0:20)** — "Invoices on public chains leak every amount. This is
   OrbitPay's escrow-split flow rebuilt with Zama FHE: the amount, the shares and
   the balances are ciphertexts end to end."
   Visual: title card + one-line architecture diagram (merchant → encrypted invoice
   → escrow → supplier/logistics/platform).
2. **Create (0:20–0:50)** — Merchant creates an encrypted invoice of 100 units,
   split 70/20/10. Show the contract call with the encrypted input handle; point
   out the split rules are public, the amount is not. Decrypt the three shares as
   each recipient (70/20/10) to prove the homomorphic split sums exactly.
   Visual: terminal running `npm run demo` steps [1]–[2], share decryption.
3. **Pay (0:50–1:20)** — Buyer pays. Explain the confidential check:
   `FHE.eq(payment, amount)` and balance coverage evaluated on ciphertexts;
   a wrong amount moves zero and looks identical on-chain. Show buyer balance
   1000 → 900 decrypted by the buyer only.
   Visual: demo step [3]; optionally a second clip paying 99 → balance unchanged.
4. **Refund window (1:20–1:50)** — Inside the window the buyer refunds the
   supplier share (balance back to 970). Show a claim attempt inside the window
   reverting.
   Visual: demo step [4] + revert message.
5. **Release (1:50–2:30)** — Window passes; logistics claims 20, platform claims
   10; the refunded supplier share pays 0; a late refund reverts. Emphasize the
   ledger-enforced window, ported from OrbitPay's Stellar time predicates.
   Visual: demo step [5].
6. **Close (2:30–3:00)** — What the chain saw: only ciphertext handles and public
   metadata. Roadmap: ERC-7984 cUSDC integration, web UI, BSC testnet deployment
   (config ready; Zama coprocessor is live on chain 97).
   Visual: explorer-style view of a transaction's encrypted arguments + repo link.

## Screenshot / clip list to capture

1. Terminal: `npm test` — 5 passing.
2. Terminal: `npm run demo` full output (steps [1]–[5]).
3. Code close-ups: `FHE.eq`/`FHE.select` payment check; `_shareAt` remainder math;
   `refundShare`/`claimShare` window guards.
4. Decryption moments: recipient decrypting own share (70), buyer decrypting
   balance after refund (970) — show that other parties cannot decrypt them.
5. Revert clips: early claim (`WindowStillOpen`), late refund (`WindowClosed`),
   wrong-amount payment moving zero.
6. After testnet deployment: BscScan testnet contract page + one pay/refund/claim
   transaction each, with encrypted calldata highlighted.

## Submission checklist (HackQuest, Zama track)

- [ ] Code repository (this project) — push after owner approval
- [ ] App website / demo link (local demo instructions in README until UI ships)
- [ ] X introduction post
- [ ] Video pitch (this outline), ≤ 3 min
- [ ] BSC testnet deployment + contract address in README
