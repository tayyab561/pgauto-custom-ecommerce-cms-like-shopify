import type { HTMLAttributes } from 'react';
import { cn } from '../../lib/utils';

export function Alert({
  className,
  variant = 'default',
  ...props
}: HTMLAttributes<HTMLDivElement> & { variant?: 'default' | 'destructive' | 'success' }) {
  return (
    <div
      role={variant === 'destructive' ? 'alert' : 'status'}
      className={cn(
        'rounded-md border px-3 py-2 text-sm',
        variant === 'destructive' && 'border-red-200 bg-red-50 text-destructive',
        variant === 'success' && 'border-green-200 bg-green-50 text-success',
        variant === 'default' && 'border-border bg-background',
        className,
      )}
      {...props}
    />
  );
}
