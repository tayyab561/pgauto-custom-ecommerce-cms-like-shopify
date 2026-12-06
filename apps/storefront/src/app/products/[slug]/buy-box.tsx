'use client';

import Link from 'next/link';
import { useMemo, useState } from 'react';
import { quantityChoices, type StorefrontVariant } from '@pgautohub/shared/browser';
import { callApi } from '../../../lib/client-api';
import { formatMoney, formatSetPrice, quantityRuleLabel } from '../../../lib/format';
import { chooseOption, initialVariant, isCombinationAvailable } from '../../../lib/variant-select';

/**
 * Variant picker, price, availability and add-to-cart. Everything shown
 * comes from the server-rendered payload (the availability snapshot); the
 * quantity picker offers only quantities the rule allows, and the cart
 * re-checks all of it on the server.
 */
export function BuyBox({
  variants,
  options,
  minQuantity,
  quantityStep,
  initialVariantId,
}: {
  variants: StorefrontVariant[];
  options: Array<{ name: string; values: string[] }>;
  minQuantity: number;
  quantityStep: number;
  initialVariantId?: string;
}) {
  const [variant, setVariant] = useState(() => initialVariant(variants, initialVariantId));
  const choices = useMemo(
    () => quantityChoices({ minQuantity, quantityStep }),
    [minQuantity, quantityStep],
  );
  const [quantity, setQuantity] = useState(choices[0] ?? 1);
  const [state, setState] = useState<{
    kind: 'idle' | 'busy' | 'added' | 'error';
    message?: string;
  }>({
    kind: 'idle',
  });
  const rule = quantityRuleLabel(minQuantity, quantityStep);

  if (!variant) return <p className="badge badge-muted">Currently unavailable</p>;

  const select = (name: string, value: string) => {
    const nextVariant = chooseOption(variants, variant.options, name, value);
    if (!nextVariant) return;
    setVariant(nextVariant);
    setState({ kind: 'idle' });
    // Keep the URL shareable without a navigation (the canonical ignores it).
    const url = new URL(window.location.href);
    url.searchParams.set('variant', nextVariant.id);
    window.history.replaceState(null, '', url);
  };

  const add = async () => {
    setState({ kind: 'busy' });
    const result = await callApi('/carts/current/lines', {
      method: 'POST',
      body: { variantId: variant.id, quantity },
    });
    setState(result.ok ? { kind: 'added' } : { kind: 'error', message: result.message });
  };

  const buyable = variant.status === 'IN_STOCK' && variant.priceMinor !== null;

  return (
    <div className="buy-box">
      {variant.priceMinor !== null ? (
        <p className="price">
          {formatMoney(variant.priceMinor, variant.currency)}
          {variant.compareAtMinor !== null && (
            <s className="compare-at">{formatMoney(variant.compareAtMinor, variant.currency)}</s>
          )}
          {rule && <span className="rule"> each · {rule}</span>}
        </p>
      ) : null}
      {buyable && rule && variant.priceMinor !== null && (
        <p className="set-price">
          Set of {minQuantity}: {formatSetPrice(variant.priceMinor, minQuantity, variant.currency)}
        </p>
      )}

      {options.map((option) => (
        <fieldset key={option.name} className="option">
          <legend>{option.name}</legend>
          {option.values.map((value) => {
            const selected = variant.options[option.name] === value;
            const available = isCombinationAvailable(variants, variant.options, option.name, value);
            return (
              <button
                key={value}
                type="button"
                aria-pressed={selected}
                className={
                  selected ? 'chip chip-selected' : available ? 'chip' : 'chip chip-unavailable'
                }
                onClick={() => select(option.name, value)}
              >
                {value}
              </button>
            );
          })}
        </fieldset>
      ))}

      <p className={variant.status === 'IN_STOCK' ? 'stock in' : 'stock out'}>
        {variant.status === 'IN_STOCK'
          ? 'In stock'
          : variant.status === 'OUT_OF_STOCK'
            ? 'Out of stock'
            : 'Currently unavailable'}
      </p>
      <p className="sku">SKU {variant.sku}</p>

      {buyable && (
        <div className="add">
          <label>
            Quantity
            <select value={quantity} onChange={(e) => setQuantity(Number(e.target.value))}>
              {choices.map((q) => (
                <option key={q} value={q}>
                  {q}
                </option>
              ))}
            </select>
          </label>
          <button type="button" onClick={add} disabled={state.kind === 'busy'}>
            {state.kind === 'busy' ? 'Adding…' : 'Add to cart'}
          </button>
        </div>
      )}
      <div aria-live="polite">
        {state.kind === 'added' && (
          <p className="notice">
            Added to your cart. <Link href="/cart">View cart</Link>
          </p>
        )}
        {state.kind === 'error' && <p className="error">{state.message}</p>}
      </div>
    </div>
  );
}
