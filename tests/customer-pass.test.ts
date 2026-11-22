import { describe, expect, it } from 'vitest';
import { customerVerificationSummary } from '../src/modules/sales/verification-routes.js';

describe('customer pass verification', () => {
  it('uses the official customer reference and the linked company', () => {
    const result = customerVerificationSummary(
      {
        reference: 'CUS-00000123',
        project: { name: 'Garden Homes', code: 'GARDEN', company: { name: 'Acme Estates' } },
        owners: [{}],
      },
      '2026-11-21T00:00:00.000Z',
    );
    expect(result).toMatchObject({
      customerCode: 'CUS-00000123',
      companyName: 'Acme Estates',
      projectName: 'Garden Homes',
      status: 'CURRENT_OWNER',
    });
  });

  it('labels customers without a confirmed ownership record as registered', () => {
    const result = customerVerificationSummary(
      {
        reference: 'CUS-00000124',
        project: { name: 'Legacy Project', code: 'LEGACY', company: null },
        owners: [],
      },
      '2026-11-21T00:00:00.000Z',
    );
    expect(result).toMatchObject({
      companyName: 'Legacy Project',
      status: 'REGISTERED_CUSTOMER',
    });
  });
});
