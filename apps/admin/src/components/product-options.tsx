'use client';

import { Pencil, Plus, Trash2 } from 'lucide-react';
import { useState, type FormEvent } from 'react';
import { ApiError, apiFetch } from '../lib/api';
import type { ProductRecord } from '../lib/product-form';
import { Alert } from './ui/alert';
import { Button } from './ui/button';
import { Input } from './ui/input';

type Editing =
  | { kind: 'type'; id: string; text: string }
  | { kind: 'value'; id: string; text: string }
  | { kind: 'new'; name: string; defaultValue: string }
  | null;

/**
 * Option types (Size, Finish, Dye Color) and their values on an existing
 * product: add (every variant gets the default value), rename, remove (only
 * when the variants stay distinct without it). New values appear when a
 * variant is added with them.
 */
export function ProductOptions({
  product,
  canWrite,
  onChanged,
}: {
  product: ProductRecord;
  canWrite: boolean;
  onChanged: () => void;
}) {
  const [editing, setEditing] = useState<Editing>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const base = `/products/${encodeURIComponent(product.id)}`;

  async function act(work: () => Promise<unknown>) {
    setBusy(true);
    setError(null);
    try {
      await work();
      setEditing(null);
      onChanged();
    } catch (e) {
      setError(e instanceof ApiError ? e.message : 'That did not work. Try again.');
    } finally {
      setBusy(false);
    }
  }

  function submit(event: FormEvent) {
    event.preventDefault();
    if (!editing) return;
    if (editing.kind === 'type') {
      void act(() =>
        apiFetch(`${base}/option-types/${encodeURIComponent(editing.id)}`, {
          method: 'PATCH',
          body: { name: editing.text },
        }),
      );
    } else if (editing.kind === 'value') {
      void act(() =>
        apiFetch(`${base}/option-values/${encodeURIComponent(editing.id)}`, {
          method: 'PATCH',
          body: { value: editing.text },
        }),
      );
    } else {
      void act(() =>
        apiFetch(`${base}/option-types`, {
          method: 'POST',
          body: { name: editing.name, defaultValue: editing.defaultValue },
        }),
      );
    }
  }

  function removeType(type: { id: string; name: string }) {
    if (!window.confirm(`Remove the option "${type.name}"? Variants keep their other options.`))
      return;
    void act(() =>
      apiFetch(`${base}/option-types/${encodeURIComponent(type.id)}`, { method: 'DELETE' }),
    );
  }

  const saveButtons = (
    <>
      <Button type="submit" size="sm" disabled={busy}>
        Save
      </Button>
      <Button size="sm" variant="ghost" onClick={() => setEditing(null)}>
        Cancel
      </Button>
    </>
  );

  return (
    <div className="flex flex-col gap-3">
      {error ? <Alert variant="destructive">{error}</Alert> : null}
      {product.optionTypes.length === 0 ? (
        <p className="text-sm text-muted-foreground">
          No options: this product has one variant. Add an option (like Size or Color) to sell more
          than one.
        </p>
      ) : null}
      {product.optionTypes.map((type) => (
        <div key={type.id} className="flex flex-col gap-2 rounded-md border border-border p-3">
          {editing?.kind === 'type' && editing.id === type.id ? (
            <form onSubmit={submit} className="flex flex-wrap items-center gap-2">
              <Input
                aria-label={`New name for ${type.name}`}
                className="w-56"
                autoFocus
                value={editing.text}
                onChange={(e) => setEditing({ ...editing, text: e.target.value })}
              />
              {saveButtons}
            </form>
          ) : (
            <div className="flex items-center gap-2">
              <span className="text-sm font-medium">{type.name}</span>
              {canWrite ? (
                <>
                  <Button
                    size="icon"
                    variant="ghost"
                    className="h-7 w-7"
                    aria-label={`Rename ${type.name}`}
                    onClick={() => setEditing({ kind: 'type', id: type.id, text: type.name })}
                  >
                    <Pencil className="h-3.5 w-3.5" />
                  </Button>
                  <Button
                    size="icon"
                    variant="ghost"
                    className="ml-auto h-7 w-7"
                    aria-label={`Remove option ${type.name}`}
                    disabled={busy}
                    onClick={() => removeType(type)}
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                  </Button>
                </>
              ) : null}
            </div>
          )}
          <ul className="flex flex-wrap gap-1.5" aria-label={`${type.name} values`}>
            {type.values.map((value) =>
              editing?.kind === 'value' && editing.id === value.id ? (
                <li key={value.id} className="w-full">
                  <form onSubmit={submit} className="flex flex-wrap items-center gap-2">
                    <Input
                      aria-label={`New name for ${value.value}`}
                      className="w-56"
                      autoFocus
                      value={editing.text}
                      onChange={(e) => setEditing({ ...editing, text: e.target.value })}
                    />
                    {saveButtons}
                  </form>
                </li>
              ) : (
                <li key={value.id}>
                  <button
                    type="button"
                    disabled={!canWrite}
                    title={canWrite ? 'Rename this value' : undefined}
                    className="rounded-md bg-muted px-2 py-0.5 text-xs hover:bg-border disabled:hover:bg-muted"
                    onClick={() => setEditing({ kind: 'value', id: value.id, text: value.value })}
                  >
                    {value.value}
                  </button>
                </li>
              ),
            )}
          </ul>
        </div>
      ))}
      {canWrite && editing?.kind === 'new' ? (
        <form
          onSubmit={submit}
          className="flex flex-wrap items-end gap-2 rounded-md border border-border p-3"
        >
          <label className="flex flex-col gap-1 text-sm">
            Option name
            <Input
              className="w-48"
              autoFocus
              placeholder="Finish"
              value={editing.name}
              onChange={(e) => setEditing({ ...editing, name: e.target.value })}
            />
          </label>
          <label className="flex flex-col gap-1 text-sm">
            Value for the existing variants
            <Input
              className="w-56"
              placeholder="Gloss Black"
              value={editing.defaultValue}
              onChange={(e) => setEditing({ ...editing, defaultValue: e.target.value })}
            />
          </label>
          {saveButtons}
        </form>
      ) : canWrite && product.optionTypes.length < 3 ? (
        <div>
          <Button
            variant="outline"
            size="sm"
            onClick={() => setEditing({ kind: 'new', name: '', defaultValue: '' })}
          >
            <Plus className="h-3.5 w-3.5" aria-hidden />
            Add option
          </Button>
        </div>
      ) : null}
    </div>
  );
}
