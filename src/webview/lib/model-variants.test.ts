import { describe, expect, it } from 'vitest';
import { getDefaultVariantForModel, getVariantsForModel } from './model-variants';
import type { Provider } from '../types';

function providerWithVariants(
  variants: NonNullable<Provider['models'][string]['variants']>,
  modelID = 'model'
): Provider {
  return {
    id: 'provider',
    name: 'Provider',
    source: 'config',
    models: {
      [modelID]: {
        id: modelID,
        name: 'Model',
        capabilities: { toolcall: true, reasoning: true },
        cost: { input: 0, output: 0 },
        variants,
      },
    },
  };
}

describe('getVariantsForModel', () => {
  it('preserves every Sol reasoning option in provider order', () => {
    const providers = [
      providerWithVariants({ none: {}, low: {}, medium: {}, high: {}, xhigh: {}, max: {} }, 'sol'),
    ];

    expect(getVariantsForModel('provider', 'sol', providers)).toEqual([
      'none',
      'low',
      'medium',
      'high',
      'xhigh',
      'max',
    ]);
  });
});

describe('getDefaultVariantForModel', () => {
  const withDefault = (defaultVariant: string | undefined, modelID = 'model') => {
    const provider = providerWithVariants({ low: {}, medium: {}, high: {} }, modelID);
    provider.models[modelID]!.experimental = { defaultVariant };
    return [provider];
  };

  it('returns the provider default when the model offers it', () => {
    expect(getDefaultVariantForModel('provider', 'model', withDefault('medium'))).toBe('medium');
  });

  it.each([undefined, 'xhigh', 'default'])(
    'ignores a missing or unselectable default %s',
    (value) => {
      expect(getDefaultVariantForModel('provider', 'model', withDefault(value))).toBeNull();
    }
  );

  it('ignores an unknown model', () => {
    expect(getDefaultVariantForModel('provider', 'other', withDefault('medium'))).toBeNull();
  });
});
