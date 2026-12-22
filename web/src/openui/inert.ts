// Shared inert reading of authored labels, choices and table columns for the chat, shared page and exports.
// Only written words are read here: never handlers, private defaults or hidden action payloads.

export type Props = Record<string, unknown>;

export interface InertChoice {
  label: string;
  description: string;
}

export interface ColumnInput {
  label: string;
  data: unknown;
}

export interface TableColumn {
  label: string;
  values: unknown[];
  array: boolean;
}

export type TableShape =
  | { kind: "rows"; columns: TableColumn[] }
  | { kind: "columns"; columns: TableColumn[] };

export function propsOf(value: unknown): Props {
  if (!value || typeof value !== "object") return {};
  const record = value as Props;
  return record.props && typeof record.props === "object" ? (record.props as Props) : record;
}

export function list(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

export function text(value: unknown): string {
  if (typeof value === "string") return value.trim();
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return "";
}

/** Authored option labels and descriptions from any choice component's items. */
export function choices(items: unknown): InertChoice[] {
  return list(items)
    .map((item) => {
      const p = propsOf(item);
      return { label: text(p.label) || text(p.title), description: text(p.description) || text(p.subtitle) };
    })
    .filter((choice) => choice.label !== "" || choice.description !== "");
}

/** One table column: a scalar is a single value; an array keeps its own length. */
function columnOf(input: ColumnInput): TableColumn {
  const raw = input.data;
  const array = Array.isArray(raw);
  return {
    label: input.label,
    array,
    values: array ? raw : raw === undefined || raw === null ? [] : [raw],
  };
}

/** Only equal-length array columns align into rows; everything else stays separately labelled. */
export function tableShape(columns: ColumnInput[]): TableShape {
  const shaped = columns.map(columnOf);
  const arraysOnly = shaped.length > 0 && shaped.every((column) => column.array);
  const sameLength = new Set(shaped.map((column) => column.values.length)).size <= 1;
  return arraysOnly && sameLength ? { kind: "rows", columns: shaped } : { kind: "columns", columns: shaped };
}

/** An EditableTable select cell shows the authored option label, not the stored value. */
export function editableDisplay(column: unknown, raw: unknown): unknown {
  const p = propsOf(column);
  if (p.type === "select" && typeof raw === "string") {
    const option = list(p.options).map(propsOf).find((o) => text(o.value) === raw || text(o.label) === raw);
    if (option) return text(option.label) || raw;
  }
  return raw;
}
