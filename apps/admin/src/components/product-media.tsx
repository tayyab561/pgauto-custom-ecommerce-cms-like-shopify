'use client';

import { ArrowLeft, ArrowRight, ImagePlus, Trash2 } from 'lucide-react';
import { useEffect, useRef, useState, type DragEvent } from 'react';
import { ApiError, apiFetch } from '../lib/api';
import type { ProductImageRecord } from '../lib/product-form';
import { cn } from '../lib/utils';
import { Alert } from './ui/alert';
import { Button } from './ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from './ui/card';
import { Input } from './ui/input';

const ACCEPT = 'image/jpeg,image/png,image/webp,image/avif,image/gif';
const MAX_BYTES = 25 * 1024 * 1024; // the API's MAX_UPLOAD_BYTES

function messageOf(error: unknown, fallback: string): string {
  return error instanceof ApiError ? error.message : fallback;
}

/**
 * The product's images: upload (button or drop), order, alt text, remove.
 * An upload is stored first (POST /media), then attached to the product;
 * the worker makes the resized copies, so a new image shows "Processing"
 * until they exist. Removing detaches the image; the library keeps the file
 * until the orphan cleanup job deletes it.
 */
export function ProductMedia({
  productId,
  images,
  canWrite,
  onChanged,
}: {
  productId: string;
  images: ProductImageRecord[];
  canWrite: boolean;
  onChanged: () => void;
}) {
  const input = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [dragging, setDragging] = useState(false);
  const [editingAlt, setEditingAlt] = useState<string | null>(null);
  const [alt, setAlt] = useState('');
  const sorted = [...images].sort((a, b) => a.position - b.position);

  // Resized copies are made by the worker: check back until every image has one.
  const processing = sorted.some((image) => image.status === 'PENDING');
  useEffect(() => {
    if (!processing) return;
    const timer = window.setTimeout(onChanged, 3000);
    return () => window.clearTimeout(timer);
  }, [processing, onChanged, images]);

  async function upload(files: FileList | File[]) {
    const list = Array.from(files);
    if (list.length === 0) return;
    setError(null);
    try {
      for (const [i, file] of list.entries()) {
        if (!ACCEPT.split(',').includes(file.type))
          throw new Error(`${file.name} is not a JPEG, PNG, WebP, AVIF or GIF image.`);
        if (file.size > MAX_BYTES) throw new Error(`${file.name} is larger than 25 MB.`);
        setBusy(`Uploading ${i + 1} of ${list.length}…`);
        const form = new FormData();
        form.append('file', file);
        const asset = await apiFetch<{ id: string }>('/media', { method: 'POST', form });
        await apiFetch(`/products/${encodeURIComponent(productId)}/images`, {
          method: 'POST',
          body: { mediaAssetId: asset.id },
        });
      }
    } catch (e) {
      setError(
        e instanceof ApiError ? e.message : e instanceof Error ? e.message : 'Upload failed.',
      );
    } finally {
      setBusy(null);
      if (input.current) input.current.value = '';
      onChanged();
    }
  }

  async function act(label: string, work: () => Promise<unknown>) {
    setError(null);
    setBusy(label);
    try {
      await work();
    } catch (e) {
      setError(messageOf(e, 'That did not work. Try again.'));
    } finally {
      setBusy(null);
      onChanged();
    }
  }

  function move(index: number, by: -1 | 1) {
    const order = sorted.map((image) => image.mediaAssetId);
    const [moved] = order.splice(index, 1);
    order.splice(index + by, 0, moved!);
    void act('Saving order…', () =>
      apiFetch(`/products/${encodeURIComponent(productId)}/images/order`, {
        method: 'PATCH',
        body: { mediaAssetIds: order },
      }),
    );
  }

  function remove(image: ProductImageRecord) {
    if (!window.confirm(`Remove ${image.filename} from this product?`)) return;
    void act('Removing…', () =>
      apiFetch(
        `/products/${encodeURIComponent(productId)}/images/${encodeURIComponent(image.mediaAssetId)}`,
        {
          method: 'DELETE',
        },
      ),
    );
  }

  function saveAlt(image: ProductImageRecord) {
    setEditingAlt(null);
    void act('Saving alt text…', () =>
      apiFetch(`/media/${encodeURIComponent(image.mediaAssetId)}`, {
        method: 'PATCH',
        body: { alt: alt.trim() || null },
      }),
    );
  }

  function onDrop(event: DragEvent) {
    event.preventDefault();
    setDragging(false);
    if (canWrite && !busy) void upload(event.dataTransfer.files);
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle>Media</CardTitle>
        <CardDescription>
          The first image is the main one on the store and in Google Shopping.
        </CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-3">
        {error ? <Alert variant="destructive">{error}</Alert> : null}
        {busy ? (
          <p className="text-sm text-muted-foreground" role="status">
            {busy}
          </p>
        ) : null}
        {sorted.length ? (
          <ul className="grid grid-cols-2 gap-3 sm:grid-cols-3 xl:grid-cols-4">
            {sorted.map((image, i) => (
              <li
                key={image.id}
                className={cn(
                  'flex flex-col gap-1.5 rounded-md border border-border p-2',
                  i === 0 && 'border-foreground/40',
                )}
              >
                <div className="flex aspect-square items-center justify-center overflow-hidden rounded bg-muted">
                  {image.thumbnailUrl ? (
                    <img
                      src={image.thumbnailUrl}
                      alt={image.alt ?? ''}
                      className="h-full w-full object-contain"
                    />
                  ) : (
                    <span className="p-2 text-center text-xs text-muted-foreground">
                      {image.status === 'FAILED' ? 'Could not process this image' : 'Processing…'}
                    </span>
                  )}
                </div>
                <p className="truncate text-xs" title={image.filename}>
                  {i === 0 ? <strong>Main · </strong> : null}
                  {image.filename}
                </p>
                {editingAlt === image.id ? (
                  <form
                    className="flex flex-col gap-1"
                    onSubmit={(e) => {
                      e.preventDefault();
                      saveAlt(image);
                    }}
                  >
                    <Input
                      aria-label={`Alt text for ${image.filename}`}
                      value={alt}
                      maxLength={500}
                      autoFocus
                      onChange={(e) => setAlt(e.target.value)}
                    />
                    <div className="flex gap-1">
                      <Button type="submit" size="sm">
                        Save
                      </Button>
                      <Button size="sm" variant="ghost" onClick={() => setEditingAlt(null)}>
                        Cancel
                      </Button>
                    </div>
                  </form>
                ) : (
                  <button
                    type="button"
                    disabled={!canWrite || Boolean(busy)}
                    className="truncate text-left text-xs text-muted-foreground hover:text-foreground disabled:hover:text-muted-foreground"
                    onClick={() => {
                      setAlt(image.alt ?? '');
                      setEditingAlt(image.id);
                    }}
                  >
                    {image.alt ? `Alt: ${image.alt}` : canWrite ? 'Add alt text' : 'No alt text'}
                  </button>
                )}
                {canWrite ? (
                  <div className="flex gap-1">
                    <Button
                      size="icon"
                      variant="ghost"
                      className="h-7 w-7"
                      aria-label={`Move ${image.filename} earlier`}
                      disabled={i === 0 || Boolean(busy)}
                      onClick={() => move(i, -1)}
                    >
                      <ArrowLeft className="h-3.5 w-3.5" />
                    </Button>
                    <Button
                      size="icon"
                      variant="ghost"
                      className="h-7 w-7"
                      aria-label={`Move ${image.filename} later`}
                      disabled={i === sorted.length - 1 || Boolean(busy)}
                      onClick={() => move(i, 1)}
                    >
                      <ArrowRight className="h-3.5 w-3.5" />
                    </Button>
                    <Button
                      size="icon"
                      variant="ghost"
                      className="ml-auto h-7 w-7"
                      aria-label={`Remove ${image.filename}`}
                      disabled={Boolean(busy)}
                      onClick={() => remove(image)}
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </Button>
                  </div>
                ) : null}
              </li>
            ))}
          </ul>
        ) : null}
        {canWrite ? (
          <div
            onDragOver={(e) => {
              e.preventDefault();
              setDragging(true);
            }}
            onDragLeave={() => setDragging(false)}
            onDrop={onDrop}
            className={cn(
              'flex flex-col items-center gap-2 rounded-md border border-dashed border-input p-6 text-center',
              dragging && 'border-foreground bg-muted',
            )}
          >
            <Button
              variant="outline"
              size="sm"
              disabled={Boolean(busy)}
              onClick={() => input.current?.click()}
            >
              <ImagePlus className="h-4 w-4" aria-hidden />
              Add images
            </Button>
            <p className="text-xs text-muted-foreground">
              or drop them here · JPEG, PNG, WebP, AVIF or GIF, up to 25 MB
            </p>
            <input
              ref={input}
              type="file"
              accept={ACCEPT}
              multiple
              className="sr-only"
              aria-label="Choose images to upload"
              onChange={(e) => e.target.files && void upload(e.target.files)}
            />
          </div>
        ) : sorted.length === 0 ? (
          <p className="text-sm text-muted-foreground">No images.</p>
        ) : null}
      </CardContent>
    </Card>
  );
}
