"use client";

import { Fragment, type ReactNode } from "react";
import type { ExtractionSchema } from "@/lib/api-client";
import { truncateId } from "@/lib/utils";
import { Badge } from "@/components/ui/badge";

export interface ExtractionFieldsProps {
  data: Record<string, unknown>;
  /** Resolved schema, used only to order top-level fields by its
   *  `json_schema.properties` keys. Null/absent → insertion order. */
  schema?: ExtractionSchema | null;
  variant?: "full" | "compact";
  /** "small" renders full-variant rows at text-xs, stacked single-column
   *  (label above value at all widths — dense embedding contexts such as
   *  the enrichment detail panel in narrow message bubbles). Only affects
   *  the full variant. */
  density?: "default" | "small";
}

/** Depth at which nested objects/arrays fall back to compact JSON. */
const MAX_DEPTH = 3;
/** Primitive-array items rendered before a muted "+N more" indicator. */
const MAX_PRIMITIVE_ARRAY = 20;
/** Object-array items rendered before a muted "+N more" indicator. */
const MAX_OBJECT_ARRAY = 10;
/** Scalar length past which display is capped with a truncated suffix. */
const MAX_SCALAR_LENGTH = 2000;
/** Field rows rendered per object before a muted "+N more fields" row. */
const MAX_FIELDS = 30;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isPrimitive(value: unknown): boolean {
  return (
    value === null ||
    value === undefined ||
    typeof value === "string" ||
    typeof value === "number" ||
    typeof value === "boolean"
  );
}

/** The one scalar-truncation path: first `MAX_SCALAR_LENGTH` chars, flagged
 *  so callers can append the muted suffix (scalar React render) or inline
 *  it into the display string (`displayPrimitive`). */
function truncateScalar(value: string): { text: string; truncated: boolean } {
  return value.length > MAX_SCALAR_LENGTH
    ? { text: value.slice(0, MAX_SCALAR_LENGTH), truncated: true }
    : { text: value, truncated: false };
}

/**
 * Single display formatter for primitive values — used by scalar rendering,
 * primitive-array Badges, and the compact summary alike.
 * Returns null for empty values (null/undefined/empty or whitespace-only
 * strings), which render as a muted em-dash. Booleans read Yes/No, and
 * over-long strings are capped with a "… (truncated)" suffix.
 */
function displayPrimitive(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value === "string") {
    if (value.trim() === "") return null;
    const { text, truncated } = truncateScalar(value);
    return truncated ? `${text}… (truncated)` : text;
  }
  if (typeof value === "number") return String(value);
  if (typeof value === "boolean") return value ? "Yes" : "No";
  return null;
}

/**
 * Humanize a data key: `customer_name` → "Customer Name",
 * `customerName` → "Customer Name", `user_ID` → "User ID" (acronym kept),
 * `e-mail` → "E-mail" (hyphenation kept). Snake_case behavior is unchanged:
 * segments split on underscores, only each word's first letter is uppercased
 * and the rest of each part is preserved.
 */
export function humanizeKey(key: string): string {
  const label = key
    .split(/_+/)
    .filter(Boolean)
    .flatMap((segment) =>
      segment
        .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
        .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
        .split(" "),
    )
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(" ");
  return label || key;
}

/** Schema `properties` keys first (in schema order), then remaining data
 *  keys in insertion order. `Object.hasOwn` (not `in`) so inherited names
 *  like `toString`/`constructor` in a schema never match absent data. */
function orderedEntries(
  data: Record<string, unknown>,
  schema?: ExtractionSchema | null,
): [string, unknown][] {
  const properties = schema?.json_schema?.properties;
  const keys: string[] = [];
  if (isPlainObject(properties)) {
    for (const key of Object.keys(properties)) {
      if (Object.hasOwn(data, key) && !keys.includes(key)) keys.push(key);
    }
  }
  for (const key of Object.keys(data)) {
    if (!keys.includes(key)) keys.push(key);
  }
  return keys.map((key) => [key, data[key]]);
}

function EmptyValue(): ReactNode {
  return <span className="text-surface-500">—</span>;
}

function JsonFallback({ value }: { value: unknown }): ReactNode {
  return (
    <pre className="text-xs font-mono text-surface-300 whitespace-pre-wrap bg-surface-950 p-2 rounded border border-surface-800 overflow-auto max-h-48">
      {JSON.stringify(value)}
    </pre>
  );
}

/**
 * Schema name label shared by every extraction surface: brand Badge when
 * the schema resolved, otherwise a short mono id (or "Unknown schema").
 */
export function SchemaLabel({
  schema,
  schemaId,
}: {
  schema?: ExtractionSchema | null;
  schemaId?: string | null;
}): ReactNode {
  if (schema) {
    return (
      <Badge variant="brand" size="sm">
        {schema.name}
      </Badge>
    );
  }
  return (
    <span className="font-mono text-xs text-surface-500">
      {schemaId ? truncateId(schemaId) : "Unknown schema"}
    </span>
  );
}

function ExtractionValue({
  value,
  depth,
}: {
  value: unknown;
  depth: number;
}): ReactNode {
  if (isPrimitive(value)) {
    const text = displayPrimitive(value);
    if (text === null) return <EmptyValue />;
    if (typeof value === "boolean") {
      return (
        <Badge variant={value ? "success" : "default"} size="sm">
          {text}
        </Badge>
      );
    }
    if (typeof value === "string") {
      const { text: cappedText, truncated } = truncateScalar(value);
      if (truncated) {
        return (
          <>
            {cappedText}
            <span className="text-surface-500">… (truncated)</span>
          </>
        );
      }
    }
    return <>{text}</>;
  }
  if (Array.isArray(value)) {
    if (value.length === 0) return <EmptyValue />;
    if (depth >= MAX_DEPTH) return <JsonFallback value={value} />;
    if (value.every(isPrimitive)) {
      return (
        <span className="flex flex-wrap gap-1.5">
          {value.slice(0, MAX_PRIMITIVE_ARRAY).map((item, i) => (
            <Badge key={i} variant="default" size="sm">
              {displayPrimitive(item) ?? "—"}
            </Badge>
          ))}
          {value.length > MAX_PRIMITIVE_ARRAY && (
            <span className="self-center text-xs text-surface-500">
              +{value.length - MAX_PRIMITIVE_ARRAY} more
            </span>
          )}
        </span>
      );
    }
    return (
      <div className="space-y-2">
        {value.slice(0, MAX_OBJECT_ARRAY).map((item, i) => (
          <div
            key={i}
            className="pl-3 border-l border-surface-800 space-y-2"
          >
            {isPlainObject(item) ? (
              <FieldsList data={item} depth={depth + 1} />
            ) : (
              <ExtractionValue value={item} depth={depth + 1} />
            )}
          </div>
        ))}
        {value.length > MAX_OBJECT_ARRAY && (
          <div className="text-xs text-surface-500">
            +{value.length - MAX_OBJECT_ARRAY} more
          </div>
        )}
      </div>
    );
  }
  if (isPlainObject(value)) {
    if (Object.keys(value).length === 0) return <EmptyValue />;
    if (depth >= MAX_DEPTH) return <JsonFallback value={value} />;
    return (
      <div className="pl-3 border-l border-surface-800 space-y-2">
        <FieldsList data={value} depth={depth + 1} />
      </div>
    );
  }
  return <>{String(value)}</>;
}

function FieldsList({
  data,
  schema,
  depth,
  density = "default",
}: {
  data: Record<string, unknown>;
  schema?: ExtractionSchema | null;
  depth: number;
  density?: "default" | "small";
}): ReactNode {
  const entries = orderedEntries(data, schema);
  const visibleEntries = entries.slice(0, MAX_FIELDS);
  const nested = depth > 0;
  const small = nested || density === "small";
  const labelClass = small ? "text-xs text-surface-400" : "text-sm text-surface-400";
  const valueClass = (
    small
      ? "text-xs text-surface-200 min-w-0 break-words whitespace-pre-wrap"
      : "text-sm text-surface-200 min-w-0 break-words whitespace-pre-wrap"
  );
  const moreLabelClass = small
    ? "text-xs text-surface-500"
    : "text-sm text-surface-500";
  const moreValueClass = (
    small
      ? "text-xs text-surface-500 min-w-0 break-words whitespace-pre-wrap"
      : "text-sm text-surface-500 min-w-0 break-words whitespace-pre-wrap"
  );
  // `small` (nested rows, or density="small") is stacked single-column:
  // label above value at all widths, so narrow containers never squeeze
  // the value next to a min-width label column. Default density keeps
  // the side-by-side grid at sm+ (single column below sm, as before).
  return (
    <dl
      className={
        small
          ? "space-y-1.5"
          : "grid sm:grid-cols-[minmax(96px,160px)_1fr] gap-x-4 gap-y-2"
      }
    >
      {visibleEntries.map(([key, value]) => {
        const row = (
          <>
            <dt className={labelClass}>{humanizeKey(key)}</dt>
            <dd className={valueClass}>
              <ExtractionValue value={value} depth={depth} />
            </dd>
          </>
        );
        // Stacked: a div group per row (the same div-in-dl grouping
        // classifications use) so label+value stay together. Default
        // top level: dt/dd are direct grid items of the dl.
        return small ? (
          <div key={key}>{row}</div>
        ) : (
          <Fragment key={key}>{row}</Fragment>
        );
      })}
      {entries.length > MAX_FIELDS &&
        (small ? (
          <div>
            <dt className={moreLabelClass}>…</dt>
            <dd className={moreValueClass}>
              +{entries.length - MAX_FIELDS} more fields
            </dd>
          </div>
        ) : (
          <Fragment>
            <dt className={moreLabelClass}>…</dt>
            <dd className={moreValueClass}>
              +{entries.length - MAX_FIELDS} more fields
            </dd>
          </Fragment>
        ))}
    </dl>
  );
}

function CompactSummary({
  data,
  schema,
}: {
  data: Record<string, unknown>;
  schema?: ExtractionSchema | null;
}): ReactNode {
  const entries = orderedEntries(data, schema);
  const parts: string[] = [];
  for (const [key, value] of entries) {
    if (parts.length >= 3) break;
    if (isPrimitive(value)) {
      const text = displayPrimitive(value);
      if (text !== null) parts.push(`${humanizeKey(key)}: ${text}`);
    }
  }
  let text: string;
  if (parts.length > 0) {
    text = parts.join(" • ");
  } else {
    const arrayEntry =
      entries.find(([, value]) => Array.isArray(value) && value.length > 0) ??
      entries.find(([, value]) => Array.isArray(value));
    if (arrayEntry) {
      const count = (arrayEntry[1] as unknown[]).length;
      text =
        count === 0
          ? `${humanizeKey(arrayEntry[0])}: —`
          : `${humanizeKey(arrayEntry[0])}: ${count} items`;
    } else {
      text = `${entries.length} fields`;
    }
  }
  return (
    <p className="text-xs text-surface-500 truncate" title={text}>
      {text}
    </p>
  );
}

/**
 * Typed, human-readable rendering of one structured extraction's `data`.
 *
 * Full variant: definition-list rows ordered by the schema's properties
 * (when given), with type-aware values — booleans and primitive arrays as
 * Badges, nested objects/arrays recursed (indented, breadth-capped),
 * over-long scalars truncated, and a compact-JSON fallback past
 * `MAX_DEPTH`. Compact variant: a single truncated line with the first
 * primitive fields.
 */
export function ExtractionFields({
  data,
  schema = null,
  variant = "full",
  density = "default",
}: ExtractionFieldsProps): ReactNode {
  if (variant === "compact") {
    return <CompactSummary data={data} schema={schema} />;
  }
  if (Object.keys(data).length === 0) {
    return (
      <p
        className={
          density === "small"
            ? "text-xs text-surface-500"
            : "text-sm text-surface-500"
        }
      >
        No fields extracted
      </p>
    );
  }
  return <FieldsList data={data} schema={schema} depth={0} density={density} />;
}
