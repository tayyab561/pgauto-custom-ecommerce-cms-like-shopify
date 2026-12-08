'use client';

import { useCan, useCreate } from '@refinedev/core';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useState, type FormEvent } from 'react';
import { Plus, Trash2 } from 'lucide-react';
import { NotAllowed, PageHeader } from '../../../../components/admin-shell';
import { Field, fieldProps } from '../../../../components/field';
import { ProductFormLayout } from '../../../../components/product-fields-form';
import { VariantFieldsForm } from '../../../../components/variant-fields';
import { Alert } from '../../../../components/ui/alert';
import { Button } from '../../../../components/ui/button';
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from '../../../../components/ui/card';
import { Input, Select } from '../../../../components/ui/input';
import { ApiError, type FieldErrors } from '../../../../lib/api';
import {
  emptyProductFields,
  emptyVariantFields,
  optionCombinations,
  splitOptionValues,
  toCreatePayload,
  type OptionTypeFields,
  type VariantFields,
} from '../../../../lib/product-form';

function NewProductForm() {
  const router = useRouter();
  const { mutateAsync, mutation } = useCreate<{ id: string }>();
  const isPending = mutation.isPending;
  const [fields, setFields] = useState(emptyProductFields);
  const [optionTypes, setOptionTypes] = useState<OptionTypeFields[]>([]);
  const [variants, setVariants] = useState<VariantFields[]>([emptyVariantFields()]);
  const [errors, setErrors] = useState<FieldErrors>({});
  const [formError, setFormError] = useState<string | null>(null);

  const declared = optionTypes.map((t) => ({
    name: t.name.trim(),
    values: splitOptionValues(t.values),
  }));

  function setOptionType(index: number, next: OptionTypeFields) {
    setOptionTypes(optionTypes.map((t, i) => (i === index ? next : t)));
  }

  function addOptionType() {
    setOptionTypes([...optionTypes, { name: '', values: '' }]);
    setVariants(variants.map((v) => ({ ...v, optionValues: [...v.optionValues, ''] })));
  }

  function removeOptionType(index: number) {
    setOptionTypes(optionTypes.filter((_, i) => i !== index));
    setVariants(
      variants.map((v) => ({ ...v, optionValues: v.optionValues.filter((_, i) => i !== index) })),
    );
  }

  /** Replaces the variants with one per combination, keeping rows already filled in. */
  function generateVariants() {
    const existing = new Map(variants.map((v) => [v.optionValues.join('\u0000'), v]));
    setVariants(
      optionCombinations(optionTypes).map(
        (combo) =>
          existing.get(combo.join('\u0000')) ?? {
            ...emptyVariantFields(combo.length),
            optionValues: combo,
          },
      ),
    );
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
    setFormError(null);
    const parsed = toCreatePayload(fields, optionTypes, variants);
    if (!parsed.ok) {
      setErrors(parsed.errors);
      setFormError('Fix the highlighted fields.');
      return;
    }
    setErrors({});
    try {
      const { data } = await mutateAsync({
        resource: 'products',
        values: parsed.value,
        successNotification: false,
        errorNotification: false,
      });
      router.push(`/products/${data.id}`);
    } catch (error) {
      const failure = error instanceof ApiError ? error : null;
      setErrors(failure?.errors ?? {});
      setFormError(failure?.message ?? 'Could not create the product.');
    }
  }

  return (
    <form onSubmit={submit} noValidate className="flex max-w-7xl flex-col gap-4">
      <PageHeader
        title="New product"
        actions={
          <>
            <Button variant="outline" asChild>
              <Link href="/products">Cancel</Link>
            </Button>
            <Button type="submit" disabled={isPending}>
              {isPending ? 'Creating…' : 'Create product'}
            </Button>
          </>
        }
      />
      {formError ? <Alert variant="destructive">{formError}</Alert> : null}
      <ProductFormLayout
        value={fields}
        onChange={setFields}
        errors={errors}
        disabled={isPending}
        main={
          <>
            <Card>
              <CardHeader>
                <CardTitle>Options</CardTitle>
                <CardDescription>
                  Up to 3 (for example Size and Finish). Leave empty for a single-variant product.
                </CardDescription>
              </CardHeader>
              <CardContent className="flex flex-col gap-3">
                {optionTypes.map((type, i) => (
                  <div key={i} className="grid items-end gap-3 sm:grid-cols-[1fr_2fr_auto]">
                    <Field
                      id={`option-${i}-name`}
                      label="Option name"
                      error={errors[`optionTypes.${i}.name`]}
                    >
                      <Input
                        {...fieldProps(`option-${i}-name`, errors[`optionTypes.${i}.name`])}
                        value={type.name}
                        onChange={(e) => setOptionType(i, { ...type, name: e.target.value })}
                      />
                    </Field>
                    <Field
                      id={`option-${i}-values`}
                      label="Values, comma-separated"
                      error={errors[`optionTypes.${i}.values`]}
                    >
                      <Input
                        {...fieldProps(`option-${i}-values`, errors[`optionTypes.${i}.values`])}
                        placeholder='18", 19", 20"'
                        value={type.values}
                        onChange={(e) => setOptionType(i, { ...type, values: e.target.value })}
                      />
                    </Field>
                    <Button
                      variant="ghost"
                      size="icon"
                      aria-label={`Remove option ${i + 1}`}
                      onClick={() => removeOptionType(i)}
                    >
                      <Trash2 className="h-4 w-4" aria-hidden />
                    </Button>
                  </div>
                ))}
                <div className="flex gap-2">
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={optionTypes.length >= 3}
                    onClick={addOptionType}
                  >
                    <Plus className="h-3.5 w-3.5" aria-hidden />
                    Add option
                  </Button>
                  {optionTypes.length > 0 ? (
                    <Button variant="outline" size="sm" onClick={generateVariants}>
                      Create a variant for every combination
                    </Button>
                  ) : null}
                </div>
              </CardContent>
            </Card>

            <Card>
              <CardHeader>
                <CardTitle>Variants</CardTitle>
                <CardDescription>
                  {errors.variants ?? 'Each variant has its own SKU and price.'}
                </CardDescription>
              </CardHeader>
              <CardContent className="flex flex-col gap-4">
                {variants.map((variant, i) => (
                  <div key={i} className="rounded-md border border-border p-3">
                    <div className="mb-3 flex flex-wrap items-end gap-3">
                      <span className="text-sm font-medium">Variant {i + 1}</span>
                      {declared.map((type, t) => (
                        <Select
                          key={t}
                          aria-label={`${type.name || `Option ${t + 1}`} for variant ${i + 1}`}
                          className="w-40"
                          value={variant.optionValues[t] ?? ''}
                          onChange={(e) =>
                            setVariants(
                              variants.map((v, vi) =>
                                vi === i
                                  ? {
                                      ...v,
                                      optionValues: v.optionValues.map((ov, oi) =>
                                        oi === t ? e.target.value : ov,
                                      ),
                                    }
                                  : v,
                              ),
                            )
                          }
                        >
                          <option value="">{type.name || `Option ${t + 1}`}…</option>
                          {type.values.map((value) => (
                            <option key={value} value={value}>
                              {value}
                            </option>
                          ))}
                        </Select>
                      ))}
                      {variants.length > 1 ? (
                        <Button
                          variant="ghost"
                          size="sm"
                          className="ml-auto"
                          onClick={() => setVariants(variants.filter((_, vi) => vi !== i))}
                        >
                          Remove
                        </Button>
                      ) : null}
                    </div>
                    <VariantFieldsForm
                      idPrefix={`variant-${i}`}
                      errorPrefix={`variants.${i}.`}
                      value={variant}
                      onChange={(next) =>
                        setVariants(variants.map((v, vi) => (vi === i ? next : v)))
                      }
                      errors={errors}
                    />
                  </div>
                ))}
                <div>
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={variants.length >= 250}
                    onClick={() =>
                      setVariants([...variants, emptyVariantFields(optionTypes.length)])
                    }
                  >
                    <Plus className="h-3.5 w-3.5" aria-hidden />
                    Add variant
                  </Button>
                </div>
              </CardContent>
            </Card>
          </>
        }
      />
      <p className="text-sm text-muted-foreground">Add images after creating the product.</p>
    </form>
  );
}

export default function NewProductPage() {
  const { data: access } = useCan({ resource: 'products', action: 'create' });
  if (access && !access.can) return <NotAllowed />;
  return <NewProductForm />;
}
