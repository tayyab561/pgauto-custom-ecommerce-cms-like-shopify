'use client';

import {
  Bold,
  Code,
  Heading2,
  Heading3,
  Italic,
  Link2,
  List,
  ListOrdered,
  Pilcrow,
  Underline,
  Unlink,
} from 'lucide-react';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { cn } from '../lib/utils';
import { Textarea } from './ui/input';

/**
 * A small rich-text editor for product descriptions: a contentEditable box
 * and a toolbar of the formats the API keeps (paragraphs, h2/h3, bold,
 * italic, underline, lists, links). No dependency: the browser's editing
 * commands do the work.
 *
 * Safety: the HTML is sanitized by the API on every save (rich-text.ts, an
 * allowlist), and what is loaded back here is that sanitized copy. The
 * admin CSP has no 'unsafe-inline' for scripts, so even pasted markup with an
 * inline handler can't run while it sits in the editor.
 */

type Command = { label: string; icon: ReactNode; run: () => void; active?: () => boolean };

const SAFE_LINK = /^(https?:\/\/|mailto:)/i;

function exec(command: string, value?: string) {
  document.execCommand(command, false, value);
}

export function RichTextEditor({
  id,
  value,
  onChange,
  disabled,
  invalid,
  describedBy,
  placeholder,
}: {
  id: string;
  value: string;
  onChange: (html: string) => void;
  disabled?: boolean;
  invalid?: boolean;
  describedBy?: string;
  placeholder?: string;
}) {
  const box = useRef<HTMLDivElement>(null);
  // The HTML this editor last reported. A value that differs came from
  // outside (loading the product, the HTML view), so it is written into the box.
  const emitted = useRef<string | null>(null);
  const [showSource, setShowSource] = useState(false);
  const [, rerender] = useState(0);

  useEffect(() => {
    const el = box.current;
    if (!el || showSource) return;
    if (value !== emitted.current && el.innerHTML !== value) el.innerHTML = value;
  }, [value, showSource]);

  function emit() {
    const html = box.current?.innerHTML ?? '';
    emitted.current = html;
    onChange(html);
  }

  function run(command: () => void) {
    if (disabled) return;
    box.current?.focus();
    command();
    emit();
    rerender((n) => n + 1);
  }

  function addLink() {
    const url = window.prompt('Link to (https://… or mailto:…)');
    if (!url) return;
    if (!SAFE_LINK.test(url.trim())) {
      window.alert('Links must start with https://, http:// or mailto:');
      return;
    }
    exec('createLink', url.trim());
  }

  const commands: Command[] = [
    {
      label: 'Paragraph',
      icon: <Pilcrow className="h-4 w-4" />,
      run: () => exec('formatBlock', '<p>'),
    },
    {
      label: 'Heading',
      icon: <Heading2 className="h-4 w-4" />,
      run: () => exec('formatBlock', '<h2>'),
    },
    {
      label: 'Subheading',
      icon: <Heading3 className="h-4 w-4" />,
      run: () => exec('formatBlock', '<h3>'),
    },
    {
      label: 'Bold',
      icon: <Bold className="h-4 w-4" />,
      run: () => exec('bold'),
      active: () => document.queryCommandState('bold'),
    },
    {
      label: 'Italic',
      icon: <Italic className="h-4 w-4" />,
      run: () => exec('italic'),
      active: () => document.queryCommandState('italic'),
    },
    {
      label: 'Underline',
      icon: <Underline className="h-4 w-4" />,
      run: () => exec('underline'),
      active: () => document.queryCommandState('underline'),
    },
    {
      label: 'Bulleted list',
      icon: <List className="h-4 w-4" />,
      run: () => exec('insertUnorderedList'),
    },
    {
      label: 'Numbered list',
      icon: <ListOrdered className="h-4 w-4" />,
      run: () => exec('insertOrderedList'),
    },
    { label: 'Add link', icon: <Link2 className="h-4 w-4" />, run: addLink },
    { label: 'Remove link', icon: <Unlink className="h-4 w-4" />, run: () => exec('unlink') },
  ];

  return (
    <div
      className={cn(
        'rounded-md border border-input bg-background shadow-sm focus-within:ring-2 focus-within:ring-ring',
        invalid && 'border-destructive',
        disabled && 'opacity-50',
      )}
    >
      <div
        role="toolbar"
        aria-label="Formatting"
        className="flex flex-wrap items-center gap-0.5 border-b border-border p-1"
      >
        {commands.map((command) => {
          const pressed =
            !showSource && command.active && typeof document !== 'undefined'
              ? command.active()
              : undefined;
          return (
            <button
              key={command.label}
              type="button"
              title={command.label}
              aria-label={command.label}
              aria-pressed={pressed}
              disabled={disabled || showSource}
              // Keep the selection in the text box while clicking the toolbar.
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => run(command.run)}
              className="rounded p-1.5 text-muted-foreground hover:bg-muted hover:text-foreground disabled:opacity-40 aria-pressed:bg-muted aria-pressed:text-foreground"
            >
              {command.icon}
            </button>
          );
        })}
        <button
          type="button"
          title={showSource ? 'Back to the editor' : 'Edit the HTML'}
          aria-label="Show HTML"
          aria-pressed={showSource}
          disabled={disabled}
          onClick={() => setShowSource(!showSource)}
          className="ml-auto rounded p-1.5 text-muted-foreground hover:bg-muted hover:text-foreground aria-pressed:bg-muted aria-pressed:text-foreground"
        >
          <Code className="h-4 w-4" />
        </button>
      </div>
      {showSource ? (
        <Textarea
          id={id}
          aria-label="Description HTML"
          aria-describedby={describedBy}
          className="min-h-48 rounded-none border-0 font-mono text-xs shadow-none focus-visible:ring-0"
          value={value}
          disabled={disabled}
          onChange={(e) => onChange(e.target.value)}
        />
      ) : (
        <div
          id={id}
          ref={box}
          role="textbox"
          aria-multiline="true"
          aria-label="Description"
          aria-invalid={invalid || undefined}
          aria-describedby={describedBy}
          contentEditable={!disabled}
          suppressContentEditableWarning
          data-placeholder={placeholder}
          className="rich-text min-h-48 px-3 py-2 text-sm focus:outline-none"
          onFocus={() => exec('defaultParagraphSeparator', 'p')}
          onInput={emit}
          onKeyUp={() => rerender((n) => n + 1)}
          onMouseUp={() => rerender((n) => n + 1)}
        />
      )}
    </div>
  );
}
