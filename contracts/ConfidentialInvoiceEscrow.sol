// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {FHE, ebool, euint64, externalEuint64} from "@fhevm/solidity/lib/FHE.sol";
import {ZamaMultiChainConfig} from "@fhevm/solidity/config/ZamaConfig.sol";

/// @title ConfidentialInvoiceEscrow
/// @notice FHE port of OrbitPay's escrow-split invoice flow (originally built on
///         Stellar claimable balances with time predicates). A merchant issues an
///         invoice whose amount and per-recipient shares are encrypted end-to-end:
///         the chain only ever sees ciphertexts. The buyer pays the exact invoiced
///         amount into escrow; inside the release window the buyer can refund any
///         share, after the window each recipient can claim their share. Amounts
///         are never decrypted on-chain — parties decrypt only their own values
///         off-chain through the FHEVM ACL.
///
/// @dev Token model: a minimal confidential ledger (encrypted balances) lives in
///      this contract so the escrow logic is self-contained and testable. On a
///      production deployment the ledger would be replaced by an ERC-7984
///      confidential token (e.g. Zama's cUSDC on BSC testnet) and `pay` would
///      pull via `confidentialTransferFrom`. `demoMint` is a testnet-only faucet
///      for the demo ledger and must be removed for production.
///
///      Amount safety: shares are computed as amount * bps / 10000 with the
///      remainder assigned to the last recipient, so shares always sum exactly
///      to the invoice total. Keep invoice amounts below 2^50 minor units so
///      amount * 10000 cannot overflow euint64.
contract ConfidentialInvoiceEscrow is ZamaMultiChainConfig {
    struct Invoice {
        address merchant;
        address buyer;
        euint64 amount; // encrypted invoice total (minor units)
        uint64 releaseTime; // plaintext: refund before, claim at/after
        address[] recipients;
        uint16[] bps;
        euint64[] shares; // encrypted per-recipient shares
        ebool paid; // encrypted: payment of the exact amount succeeded
        bool paymentAttempted; // plaintext guard: exactly one payment attempt
        bool[] refunded;
        bool[] claimed;
        bool exists;
    }

    mapping(address => euint64) private _balances;
    mapping(uint256 => Invoice) private _invoices;
    uint256 public nextInvoiceId;

    event InvoiceCreated(uint256 indexed invoiceId, address indexed merchant, address indexed buyer, uint64 releaseTime);
    event PaymentAttempted(uint256 indexed invoiceId);
    event ShareRefunded(uint256 indexed invoiceId, uint256 shareIndex);
    event ShareClaimed(uint256 indexed invoiceId, uint256 shareIndex);
    event DemoMinted(address indexed to);

    error InvoiceNotFound();
    error NotBuyer();
    error NotRecipient();
    error BadSplits();
    error BadReleaseTime();
    error PaymentAlreadyAttempted();
    error PaymentNotAttempted();
    error WindowClosed();
    error WindowStillOpen();
    error ShareAlreadySettled();

    // ------------------------------------------------------------------
    // Demo confidential ledger
    // ------------------------------------------------------------------

    /// @notice Testnet demo faucet: credits `to` with an encrypted amount.
    /// @dev Demo only. A production build must replace this with deposits of a
    ///      real confidential token.
    function demoMint(address to, externalEuint64 encAmount, bytes calldata inputProof) external {
        euint64 amount = FHE.fromExternal(encAmount, inputProof);
        _balances[to] = FHE.add(_balances[to], amount);
        _allowBalance(to);
        emit DemoMinted(to);
    }

    function balanceOf(address account) external view returns (euint64) {
        return _balances[account];
    }

    // ------------------------------------------------------------------
    // Invoice lifecycle
    // ------------------------------------------------------------------

    /// @notice Create an invoice with an encrypted amount and plaintext split
    ///         rules (basis points). Shares are derived homomorphically.
    function createInvoice(
        address buyer,
        externalEuint64 encAmount,
        bytes calldata inputProof,
        uint64 releaseTime,
        address[] calldata recipients,
        uint16[] calldata bps
    ) external returns (uint256 invoiceId) {
        if (releaseTime <= block.timestamp) revert BadReleaseTime();
        if (recipients.length == 0 || recipients.length != bps.length) revert BadSplits();
        uint256 totalBps = 0;
        for (uint256 i = 0; i < bps.length; i++) {
            if (bps[i] == 0 || recipients[i] == address(0)) revert BadSplits();
            totalBps += bps[i];
        }
        if (totalBps != 10_000) revert BadSplits();

        euint64 amount = FHE.fromExternal(encAmount, inputProof);

        invoiceId = nextInvoiceId++;
        Invoice storage inv = _invoices[invoiceId];
        inv.merchant = msg.sender;
        inv.buyer = buyer;
        inv.amount = amount;
        inv.releaseTime = releaseTime;
        inv.exists = true;

        euint64 allocated = FHE.asEuint64(0);
        for (uint256 i = 0; i < recipients.length; i++) {
            inv.recipients.push(recipients[i]);
            inv.bps.push(bps[i]);
            inv.refunded.push(false);
            inv.claimed.push(false);

            euint64 share;
            (share, allocated) = _shareAt(amount, allocated, bps[i], i + 1 == recipients.length);
            inv.shares.push(share);
            _allowShare(share, recipients[i], buyer);
        }

        inv.paid = FHE.asEbool(false);
        FHE.allowThis(amount);
        FHE.allow(amount, msg.sender);
        FHE.allow(amount, buyer);
        FHE.allowThis(inv.paid);
        FHE.allow(inv.paid, msg.sender);
        FHE.allow(inv.paid, buyer);

        emit InvoiceCreated(invoiceId, msg.sender, buyer, releaseTime);
    }

    /// @notice Buyer pays the invoice. The transfer only moves funds when the
    ///         encrypted payment equals the encrypted invoice amount AND the
    ///         buyer's encrypted balance covers it; otherwise zero moves and
    ///         the invoice stays unpaid (the chain learns nothing either way).
    ///         Exactly one payment attempt is allowed per invoice.
    function pay(uint256 invoiceId, externalEuint64 encPayment, bytes calldata inputProof) external {
        Invoice storage inv = _invoice(invoiceId);
        if (msg.sender != inv.buyer) revert NotBuyer();
        if (inv.paymentAttempted) revert PaymentAlreadyAttempted();
        inv.paymentAttempted = true;

        euint64 payment = FHE.fromExternal(encPayment, inputProof);
        ebool exact = FHE.eq(payment, inv.amount);
        ebool covered = FHE.ge(_balances[msg.sender], inv.amount);
        euint64 effective = FHE.select(FHE.and(exact, covered), inv.amount, FHE.asEuint64(0));

        _balances[msg.sender] = FHE.sub(_balances[msg.sender], effective);
        inv.paid = FHE.eq(effective, inv.amount);

        _allowBalance(msg.sender);
        FHE.allowThis(inv.paid);
        FHE.allow(inv.paid, inv.merchant);
        FHE.allow(inv.paid, inv.buyer);

        emit PaymentAttempted(invoiceId);
    }

    /// @notice Buyer refunds one share while the release window is open.
    ///         Moves the share back only if the invoice was actually paid.
    function refundShare(uint256 invoiceId, uint256 shareIndex) external {
        Invoice storage inv = _invoice(invoiceId);
        if (msg.sender != inv.buyer) revert NotBuyer();
        if (!inv.paymentAttempted) revert PaymentNotAttempted();
        if (block.timestamp >= inv.releaseTime) revert WindowClosed();
        if (inv.refunded[shareIndex] || inv.claimed[shareIndex]) revert ShareAlreadySettled();
        inv.refunded[shareIndex] = true;

        euint64 moved = FHE.select(inv.paid, inv.shares[shareIndex], FHE.asEuint64(0));
        inv.shares[shareIndex] = FHE.asEuint64(0);
        _balances[msg.sender] = FHE.add(_balances[msg.sender], moved);

        FHE.allowThis(inv.shares[shareIndex]);
        _allowBalance(msg.sender);
        emit ShareRefunded(invoiceId, shareIndex);
    }

    /// @notice Recipient claims their share once the release window has passed.
    function claimShare(uint256 invoiceId, uint256 shareIndex) external {
        Invoice storage inv = _invoice(invoiceId);
        if (msg.sender != inv.recipients[shareIndex]) revert NotRecipient();
        if (!inv.paymentAttempted) revert PaymentNotAttempted();
        if (block.timestamp < inv.releaseTime) revert WindowStillOpen();
        if (inv.refunded[shareIndex] || inv.claimed[shareIndex]) revert ShareAlreadySettled();
        inv.claimed[shareIndex] = true;

        euint64 moved = FHE.select(inv.paid, inv.shares[shareIndex], FHE.asEuint64(0));
        inv.shares[shareIndex] = FHE.asEuint64(0);
        _balances[msg.sender] = FHE.add(_balances[msg.sender], moved);

        FHE.allowThis(inv.shares[shareIndex]);
        _allowBalance(msg.sender);
        emit ShareClaimed(invoiceId, shareIndex);
    }

    // ------------------------------------------------------------------
    // Views (ciphertexts + plaintext metadata only)
    // ------------------------------------------------------------------

    function getInvoiceMeta(
        uint256 invoiceId
    )
        external
        view
        returns (
            address merchant,
            address buyer,
            uint64 releaseTime,
            address[] memory recipients,
            uint16[] memory bps,
            bool paymentAttempted,
            bool[] memory refunded,
            bool[] memory claimed
        )
    {
        Invoice storage inv = _invoice(invoiceId);
        return (inv.merchant, inv.buyer, inv.releaseTime, inv.recipients, inv.bps, inv.paymentAttempted, inv.refunded, inv.claimed);
    }

    function getEncryptedAmount(uint256 invoiceId) external view returns (euint64) {
        return _invoice(invoiceId).amount;
    }

    function getShare(uint256 invoiceId, uint256 shareIndex) external view returns (euint64) {
        return _invoice(invoiceId).shares[shareIndex];
    }

    function isPaid(uint256 invoiceId) external view returns (ebool) {
        return _invoice(invoiceId).paid;
    }

    // ------------------------------------------------------------------

    function _invoice(uint256 invoiceId) internal view returns (Invoice storage) {
        Invoice storage inv = _invoices[invoiceId];
        if (!inv.exists) revert InvoiceNotFound();
        return inv;
    }

    function _allowBalance(address account) internal {
        FHE.allowThis(_balances[account]);
        FHE.allow(_balances[account], account);
    }

    /// @dev Share for one recipient. Non-last shares are amount*bps/10000;
    ///      the last share takes the remainder so shares sum exactly.
    function _shareAt(
        euint64 amount,
        euint64 allocated,
        uint16 bps,
        bool isLast
    ) internal returns (euint64 share, euint64 newAllocated) {
        if (isLast) {
            return (FHE.sub(amount, allocated), amount);
        }
        share = FHE.div(FHE.mul(amount, uint64(bps)), uint64(10_000));
        return (share, FHE.add(allocated, share));
    }

    function _allowShare(euint64 share, address recipient, address buyer) internal {
        FHE.allowThis(share);
        FHE.allow(share, recipient);
        FHE.allow(share, msg.sender);
        FHE.allow(share, buyer);
    }
}
