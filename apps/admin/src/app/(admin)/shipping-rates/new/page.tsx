'use client';

import { useCan, useCreate } from '@refinedev/core';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useState, type FormEvent } from 'react';
import { NotAllowed, PageHeader } from '../../../../components/admin-shell';
import { ShippingRateForm } from '../../../../components/shipping-rate-form';
import { Alert } from '../../../../components/ui/alert';
import { Button } from '../../../../components/ui/button';
import { Card, CardContent } from '../../../../components/ui/card';
import { ApiError, type FieldErrors } from '../../../../lib/api';
import { emptyShippingRateFields, toShippingRatePayload } from '../../../../lib/shipping-rate-form';

function NewRate() {
  const router = useRouter();
  const { mutateAsync, mutation } = useCreate();
  const isPending = mutation.isPending;
  const [fields, setFields] = useState(emptyShippingRateFields);
  const [errors, setErrors] = useState<FieldErrors>({});
  const [formError, setFormError] = useState<string | null>(null);

  async function submit(event: FormEvent) {
    event.preventDefault();
    setFormError(null);
    const parsed = toShippingRatePayload(fields);
    if (!parsed.ok) {
      setErrors(parsed.errors);
      setFormError('Fix the highlighted fields.');
      return;
    }
    setErrors({});
    try {
      await mutateAsync({
        resource: 'shipping-rates',
        values: parsed.value,
        successNotification: false,
        errorNotification: false,
      });
      router.push('/shipping-rates');
    } catch (error) {
      const failure = error instanceof ApiError ? error : null;
      setErrors(failure?.errors ?? {});
      setFormError(failure?.message ?? 'Could not create the rate.');
    }
  }

  return (
    <form onSubmit={submit} noValidate className="flex max-w-3xl flex-col gap-4">
      <PageHeader
        title="New shipping rate"
        actions={
          <>
            <Button variant="outline" asChild>
              <Link href="/shipping-rates">Cancel</Link>
            </Button>
            <Button type="submit" disabled={isPending}>
              {isPending ? 'Creating…' : 'Create rate'}
            </Button>
          </>
        }
      />
      {formError ? <Alert variant="destructive">{formError}</Alert> : null}
      <Card>
        <CardContent>
          <ShippingRateForm
            value={fields}
            onChange={setFields}
            errors={errors}
            disabled={isPending}
          />
        </CardContent>
      </Card>
    </form>
  );
}

export default function NewShippingRatePage() {
  const { data: access } = useCan({ resource: 'shipping-rates', action: 'create' });
  if (access && !access.can) return <NotAllowed />;
  return <NewRate />;
}
