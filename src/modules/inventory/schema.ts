import { landUnit, positiveArea } from '../../common/land-area.js';
import { z } from 'zod';
import { uuid } from '../../common/http.js';
import { money, positiveMoney } from '../../common/money.js';

export const unitFields = z
  .object({
    number: z.string().min(1).max(100),
    type: z.enum(['RESIDENTIAL_PLOT', 'COMMERCIAL_PLOT', 'APARTMENT', 'SHOP', 'OFFICE', 'OTHER']),
    typeDetails: z.string().trim().min(2).max(100).optional(),
    photoId: uuid.optional(),
    photoIds: z.array(uuid).max(20).optional(),
    featureImages: z
      .array(z.object({ feature: z.string().min(1).max(100), imageId: uuid }).strict())
      .max(30)
      .default([]),
    phase: z.string().max(100).optional(),
    block: z.string().max(100).optional(),
    tower: z.string().max(100).optional(),
    sector: z.string().max(100).optional(),
    floor: z.string().max(100).optional(),
    size: positiveArea.refine(
      (v) => Number(v.split('.')[0]) < 1e10,
      'Property area exceeds the supported size.',
    ),
    measurementUnit: landUnit,
    features: z.array(z.string().max(100)).max(30).default([]),
    price: positiveMoney,
    charges: money.default('0'),
  })
  .strict();

export const unitBody = unitFields.superRefine((value, ctx) => {
  if (value.type === 'OTHER' && !value.typeDetails)
    ctx.addIssue({
      code: 'custom',
      path: ['typeDetails'],
      message: 'Describe the property type.',
    });
});
