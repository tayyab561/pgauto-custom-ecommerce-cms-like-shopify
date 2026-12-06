import { serializeJsonLd } from '@pgautohub/shared/browser';

/** A JSON-LD block. `serializeJsonLd` escapes `<`, so content can't break out of the tag. */
export function JsonLd({ data }: { data: Record<string, unknown> }) {
  return (
    <script
      type="application/ld+json"
      dangerouslySetInnerHTML={{ __html: serializeJsonLd(data) }}
    />
  );
}
