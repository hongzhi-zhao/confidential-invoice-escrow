import { buildModule } from '@nomicfoundation/hardhat-ignition/modules';

export default buildModule('ConfidentialInvoiceEscrowModule', (m) => {
  const escrow = m.contract('ConfidentialInvoiceEscrow');

  return { escrow };
});
