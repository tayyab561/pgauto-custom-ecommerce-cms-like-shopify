'use client';

import { X } from 'lucide-react';
import { useState } from 'react';
import { addTags } from '../lib/product-form';
import { Input } from './ui/input';

/** Tags as chips. Enter or a comma adds what was typed; Backspace on an empty box removes the last. */
export function TagsInput({
  id,
  value,
  onChange,
  disabled,
  error,
}: {
  id: string;
  value: string[];
  onChange: (tags: string[]) => void;
  disabled?: boolean;
  error?: string;
}) {
  const [draft, setDraft] = useState('');
  const [problem, setProblem] = useState<string | null>(null);
  const shown = problem ?? error;

  function commit() {
    if (!draft.trim()) return;
    const result = addTags(value, draft);
    setProblem(result.error);
    if (!result.error) {
      onChange(result.tags);
      setDraft('');
    }
  }

  return (
    <div className="flex flex-col gap-2">
      <Input
        id={id}
        name={id}
        value={draft}
        disabled={disabled}
        placeholder="Add a tag and press Enter"
        aria-invalid={shown ? true : undefined}
        aria-describedby={shown ? `${id}-error` : undefined}
        onChange={(e) => {
          setDraft(e.target.value);
          setProblem(null);
        }}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ',') {
            e.preventDefault();
            commit();
          } else if (e.key === 'Backspace' && !draft && value.length > 0) {
            onChange(value.slice(0, -1));
          }
        }}
        onBlur={commit}
      />
      {shown ? (
        <p id={`${id}-error`} className="text-xs text-destructive">
          {shown}
        </p>
      ) : null}
      {value.length ? (
        <ul className="flex flex-wrap gap-1.5" aria-label="Tags">
          {value.map((tag) => (
            <li
              key={tag}
              className="flex items-center gap-1 rounded-md bg-muted px-2 py-0.5 text-xs"
            >
              {tag}
              <button
                type="button"
                aria-label={`Remove tag ${tag}`}
                disabled={disabled}
                className="rounded text-muted-foreground hover:text-foreground"
                onClick={() => onChange(value.filter((t) => t !== tag))}
              >
                <X className="h-3 w-3" />
              </button>
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}
