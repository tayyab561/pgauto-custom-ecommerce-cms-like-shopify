import Link from 'next/link';
import type { StorefrontProductCard } from '@pgautohub/shared/browser';
import { formatMoney, quantityRuleLabel } from '../lib/format';
import { Picture } from './picture';

export function ProductCard({
  product,
  priority = false,
}: {
  product: StorefrontProductCard;
  priority?: boolean;
}) {
  const rule = quantityRuleLabel(product.minQuantity, product.quantityStep);
  return (
    <li className="card">
      <Link href={`/products/${product.slug}`} className="card-link">
        <div className="card-image">
          {product.image ? (
            <Picture
              image={product.image}
              alt={product.title}
              sizes="(max-width: 640px) 50vw, 25vw"
              priority={priority}
            />
          ) : (
            <div className="card-placeholder" aria-hidden="true" />
          )}
        </div>
        {product.brand && <p className="card-brand">{product.brand.name}</p>}
        <h3 className="card-title">{product.title}</h3>
        <p className="card-price">
          {product.priceFromMinor !== product.priceToMinor ? 'From ' : ''}
          {formatMoney(product.priceFromMinor, product.currency)}
          {product.compareAtMinor !== null && (
            <s className="compare-at">{formatMoney(product.compareAtMinor, product.currency)}</s>
          )}
          {rule && <span className="rule"> · each, {rule.toLowerCase()}</span>}
        </p>
        {product.status === 'OUT_OF_STOCK' && <p className="badge badge-muted">Out of stock</p>}
      </Link>
    </li>
  );
}

export function ProductGrid({ products }: { products: StorefrontProductCard[] }) {
  if (products.length === 0) return <p className="empty">No products found.</p>;
  return (
    <ul className="grid">
      {products.map((product, index) => (
        <ProductCard key={product.id} product={product} priority={index < 4} />
      ))}
    </ul>
  );
}
