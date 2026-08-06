import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * Session 2's exit criteria require the ER diagram to match the migrations
 * exactly. Documentation drifts silently, so the match is asserted here: add a
 * model without documenting it and this fails.
 */

const schema = readFileSync(join(__dirname, '..', 'prisma', 'schema.prisma'), 'utf8');
const doc = readFileSync(
  join(__dirname, '..', '..', '..', 'docs', 'modules', 'data-model.md'),
  'utf8',
);

/** Table names from `model` blocks only — enum @@map entries are not tables. */
function modelTableNames(): string[] {
  const names: string[] = [];
  for (const block of schema.matchAll(/model\s+(\w+)\s*\{([\s\S]*?)\n\}/g)) {
    const body = block[2] ?? '';
    const mapped = /@@map\("([^"]+)"\)/.exec(body);
    names.push(mapped?.[1] ?? block[1]!);
  }
  return names.sort();
}

function erDiagram(): string {
  const match = /```mermaid\n([\s\S]*?)```/.exec(doc);
  if (!match) throw new Error('No mermaid diagram found in data-model.md');
  return match[1]!;
}

describe('data-model.md', () => {
  it('documents the datasource and provider', () => {
    expect(schema).toContain('provider = "postgresql"');
    expect(schema).toContain('env("DATABASE_URL")');
  });

  it('shows every table in the ER diagram', () => {
    const diagram = erDiagram();
    const undocumented = modelTableNames().filter((t) => !diagram.includes(t));
    expect(undocumented).toEqual([]);
  });

  it('states a table count that matches the schema', () => {
    const stated = /(\d+)\s+tables\./.exec(doc);
    expect(stated).not.toBeNull();
    expect(Number(stated![1])).toBe(modelTableNames().length);
  });
});
