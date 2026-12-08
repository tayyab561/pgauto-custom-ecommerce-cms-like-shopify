'use client';

import { useCan, useDelete, useOne, useUpdate } from '@refinedev/core';
import Link from 'next/link';
import { useParams, useRouter } from 'next/navigation';
import { useEffect, useState, type FormEvent } from 'react';
import { NotAllowed, PageHeader } from '../../../../components/admin-shell';
import { ShippingRateForm } from '../../../../components/shipping-rate-form';
import { Alert } from '../../../../components/ui/alert';
import { Button } from '../../../../components/ui/button';
import { Card, CardContent } from '../../../../components/ui/card';
import { ApiError, type FieldErrors } from '../../../../lib/api';
import {
  rateToFields,
  toShippingRatePayload,
  type ShippingRateFields,
  type ShippingRateRecord,
} from '../../../../lib/shipping-rate-form';

function EditRate({ id }: { id: string }) {
  const router = useRouter();
  const { result: rate, query } = useOne<ShippingRateRecord>({ resource: 'shipping-rates', id });
  const { data: write } = useCan({ resource: 'shipping-rates', action: 'edit' });
  const canWrite = write?.can === true;
  const { mutateAsync: update, mutation: updating } = useUpdate();
  const isPending = updating.isPending;
  const { mutateAsync: remove, mutation: removal } = useDelete();
  const [fields, setFields] = useState<ShippingRateFields | null>(null);
  const [errors, setErrors] = useState<FieldErrors>({});
  const [message, setMessage] = useState<{ kind: 'success' | 'destructive'; text: string } | null>(
    null,
  );

  useEffect(() => {
    if (rate) setFields(rateToFields(rate));
  }, [rate]);

  if (query.isError)
    return (
      <Alert variant="destructive">{query.error?.message ?? 'Could not load the rate.'}</Alert>
    );
  if (!rate || !fields) return <p className="text-sm text-muted-foreground">Loading…</p>;

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!fields) return;
    setMessage(null);
    const parsed = toShippingRatePayload(fields);
    if (!parsed.ok) {
      setErrors(parsed.errors);
      setMessage({ kind: 'destructive', text: 'Fix the highlighted fields.' });
      return;
    }
    setErrors({});
    try {
      await update({
        resource: 'shipping-rates',
        id,
        values: parsed.value,
        successNotification: false,
        errorNotification: false,
      });
      setMessage({ kind: 'success', text: 'Rate saved.' });
    } catch (error) {
      const failure = error instanceof ApiError ? error : null;
      setErrors(failure?.errors ?? {});
      setMessage({ kind: 'destructive', text: failure?.message ?? 'Could not save the rate.' });
    }
  }

  async function destroy() {
    if (!rate) return;
    if (
      !window.confirm(
        `Delete the rate "${rate.name}"? To stop offering it but keep it, untick "Offered at checkout" instead.`,
      )
    )
      return;
    try {
      await remove({
        resource: 'shipping-rates',
        id,
        successNotification: false,
        errorNotification: false,
      });
      router.push('/shipping-rates');
    } catch (error) {
      setMessage({
        kind: 'destructive',
        text: error instanceof ApiError ? error.message : 'Could not delete the rate.',
      });
    }
  }

  return (
    <form onSubmit={submit} noValidate className="flex max-w-3xl flex-col gap-4">
      <PageHeader
        title={rate.name}
        actions={
          <>
            <Button variant="outline" asChild>
              <Link href="/shipping-rates">Back</Link>
            </Button>
            {canWrite ? (
              <>
                <Button variant="destructive" disabled={removal.isPending} onClick={destroy}>
                  Delete
                </Button>
                <Button type="submit" disabled={isPending}>
                  {isPending ? 'Saving…' : 'Save'}
                </Button>
              </>
            ) : null}
          </>
        }
      />
      {message ? <Alert variant={message.kind}>{message.text}</Alert> : null}
      <Card>
        <CardContent>
          <ShippingRateForm
            value={fields}
            onChange={setFields}
            errors={errors}
            disabled={!canWrite || isPending}
          />
        </CardContent>
      </Card>
    </form>
  );
}

export default function EditShippingRatePage() {
  const { id } = useParams<{ id: string }>();
  const { data: access } = useCan({ resource: 'shipping-rates', action: 'show' });
  if (access && !access.can) return <NotAllowed />;
  return <EditRate id={id} />;
}
