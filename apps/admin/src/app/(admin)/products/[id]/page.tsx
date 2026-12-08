'use client';

import { CanAccess, useCan, useDelete, useOne, useUpdate } from '@refinedev/core';
import { ExternalLink } from 'lucide-react';
import Link from 'next/link';
import { useParams, useRouter } from 'next/navigation';
import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { useStorefrontUrl } from '../../../../components/admin-providers';
import { NotAllowed, PageHeader } from '../../../../components/admin-shell';
import { ProductFormLayout } from '../../../../components/product-fields-form';
import { ProductMedia } from '../../../../components/product-media';
import { ProductVariants } from '../../../../components/product-variants';
import { Alert } from '../../../../components/ui/alert';
import { Badge } from '../../../../components/ui/badge';
import { Button } from '../../../../components/ui/button';
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from '../../../../components/ui/card';
import { ApiError, type FieldErrors } from '../../../../lib/api';
import { statusVariant } from '../../../../lib/format';
import {
  productToFields,
  toUpdatePayload,
  type ProductFields,
  type ProductRecord,
} from '../../../../lib/product-form';

function failureOf(error: unknown, fallback: string) {
  const failure = error instanceof ApiError ? error : null;
  return { errors: failure?.errors ?? {}, message: failure?.message ?? fallback };
}

function EditProduct({ id }: { id: string }) {
  const router = useRouter();
  const { result: product, query } = useOne<ProductRecord>({ resource: 'products', id });
  const { data: write } = useCan({ resource: 'products', action: 'edit' });
  const canWrite = write?.can === true;
  const { mutateAsync: update, mutation: updating } = useUpdate();
  const saving = updating.isPending;
  const { mutateAsync: remove, mutation: removal } = useDelete();
  const [fields, setFields] = useState<ProductFields | null>(null);
  const [saved, setSaved] = useState<string>('');
  const storefrontUrl = useStorefrontUrl();
  const refetch = useCallback(() => void query.refetch(), [query]);
  const [errors, setErrors] = useState<FieldErrors>({});
  const [message, setMessage] = useState<{ kind: 'success' | 'destructive'; text: string } | null>(
    null,
  );

  // Reload the form only when the product's own fields change on the server
  // (not on a media or variant refresh), so typing isn't thrown away.
  useEffect(() => {
    if (!product) return;
    const next = productToFields(product);
    const key = JSON.stringify(next);
    if (key !== saved) {
      setFields(next);
      setSaved(key);
    }
  }, [product, saved]);
  const dirty = fields !== null && JSON.stringify(fields) !== saved;

  if (query.isError) {
    return (
      <Alert variant="destructive">{query.error?.message ?? 'Could not load the product.'}</Alert>
    );
  }
  if (!product || !fields) return <p className="text-sm text-muted-foreground">Loading…</p>;

  async function save(event?: FormEvent) {
    event?.preventDefault();
    if (!fields) return;
    setMessage(null);
    const parsed = toUpdatePayload(fields);
    if (!parsed.ok) {
      setErrors(parsed.errors);
      setMessage({ kind: 'destructive', text: 'Fix the highlighted fields.' });
      return;
    }
    setErrors({});
    try {
      await update({
        resource: 'products',
        id,
        values: parsed.value,
        successNotification: false,
        errorNotification: false,
      });
      setMessage({ kind: 'success', text: 'Product saved.' });
    } catch (error) {
      const failure = failureOf(error, 'Could not save the product.');
      setErrors(failure.errors);
      setMessage({ kind: 'destructive', text: failure.message });
    }
  }

  async function destroy() {
    if (!product) return;
    if (!window.confirm(`Delete "${product.title}" and all its variants? This cannot be undone.`))
      return;
    try {
      await remove({
        resource: 'products',
        id,
        successNotification: false,
        errorNotification: false,
      });
      router.push('/products');
    } catch (error) {
      setMessage({
        kind: 'destructive',
        text: failureOf(error, 'Could not delete the product.').message,
      });
    }
  }

  return (
    <div className="flex max-w-7xl flex-col gap-4">
      <form onSubmit={save} noValidate>
        <PageHeader
          title={product.title}
          description={`/products/${product.slug}`}
          actions={
            <>
              <Badge variant={statusVariant(product.status)} className="self-center">
                {product.status}
              </Badge>
              {storefrontUrl && product.status === 'ACTIVE' ? (
                <Button variant="outline" asChild>
                  <a
                    href={`${storefrontUrl}/products/${product.slug}`}
                    target="_blank"
                    rel="noopener noreferrer"
                  >
                    <ExternalLink className="h-4 w-4" aria-hidden />
                    View
                  </a>
                </Button>
              ) : null}
              <Button variant="outline" asChild>
                <Link href="/products">Back</Link>
              </Button>
              {canWrite ? (
                <Button type="submit" disabled={saving || !dirty}>
                  {saving ? 'Saving…' : dirty ? 'Save' : 'Saved'}
                </Button>
              ) : null}
            </>
          }
        />
      </form>
      {message ? <Alert variant={message.kind}>{message.text}</Alert> : null}
      <ProductFormLayout
        value={fields}
        onChange={setFields}
        errors={errors}
        disabled={!canWrite || saving}
        main={
          <>
            <ProductMedia
              productId={product.id}
              images={product.images}
              canWrite={canWrite}
              onChanged={refetch}
            />
            <ProductVariants product={product} canWrite={canWrite} onChanged={refetch} />
          </>
        }
      />
      {canWrite && dirty ? (
        <div className="sticky bottom-0 z-10 -mx-1 flex items-center justify-end gap-2 rounded-md border border-border bg-background p-3 shadow-md">
          <span className="mr-auto text-sm text-muted-foreground">Unsaved product changes</span>
          <Button
            variant="ghost"
            disabled={saving}
            onClick={() => setFields(JSON.parse(saved) as ProductFields)}
          >
            Discard
          </Button>
          <Button disabled={saving} onClick={() => save()}>
            {saving ? 'Saving…' : 'Save'}
          </Button>
        </div>
      ) : null}

      <CanAccess resource="products" action="delete">
        <Card className="border-red-200">
          <CardHeader>
            <CardTitle>Delete product</CardTitle>
            <CardDescription>
              Removes the product and its variants. To hide it from the store but keep its history,
              set it to Archived.
            </CardDescription>
          </CardHeader>
          <CardContent>
            <Button variant="destructive" disabled={removal.isPending} onClick={destroy}>
              Delete product
            </Button>
          </CardContent>
        </Card>
      </CanAccess>
    </div>
  );
}

export default function EditProductPage() {
  const { id } = useParams<{ id: string }>();
  const { data: access } = useCan({ resource: 'products', action: 'show' });
  if (access && !access.can) return <NotAllowed />;
  return <EditProduct id={id} />;
}
