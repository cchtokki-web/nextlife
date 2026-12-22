import { expect, test } from 'vitest';
import { validateStressTaxTreatment, requireStressTaxProjectionSupport } from '@/core/usecases/dashboard/stressTaxTreatment';

const provenance = { source: 'document reference', asOf: '2026-01-01', assessedBy: 'reviewer' };
const classification = {
  version: 1, assetId: 'asset-1',
  income: { category: 'distribution', provenance },
  disposal: { category: 'sale', provenance },
  wrapper: { category: 'ordinary-account', provenance },
};

test('accepts an explicitly supplied versioned classification without assigning a tax rate', () => {
  const before = structuredClone(classification);
  expect(validateStressTaxTreatment(classification, 'asset-1')).toEqual(classification);
  expect(classification).toEqual(before);
});

test.each([undefined, null, {}, { ...classification, version: 2 },
  { ...classification, assetId: 'other' }, { ...classification, income: { category: 'unknown', provenance } },
  { ...classification, disposal: { category: 'unknown', provenance } },
  { ...classification, wrapper: { category: 'unknown', provenance } },
  { ...classification, disposal: { category: 'sale' } },
  { ...classification, income: { category: 'distribution', provenance: { ...provenance, source: ' ' } } },
  { ...classification, wrapper: { category: 'ordinary-account', provenance: { ...provenance, asOf: 'invalid' } } },
  { ...classification, currency: 'KRW' },
])('rejects missing, unknown, unproven, mismatched or future classifications %#', (value) => {
  expect(() => validateStressTaxTreatment(value, 'asset-1')).toThrow('Unsupported stress tax classification');
});

test('even a classified ordinary ETF cannot produce a tax-sensitive projection', () => {
  expect(() => requireStressTaxProjectionSupport(classification, 'asset-1')).toThrow('Tax-sensitive stress projection is unsupported');
});
