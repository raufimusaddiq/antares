// Shared inert reading of authored labels, choices and table columns for the chat, shared page and exports.
// Only written words are read here: never handlers, private defaults or hidden action payloads.

import { formatNumber } from "../format";

export type Props = Record<string, unknown>;

// The text of one evaluated prop, as the chat shows it: a written string as it stands, a finite number grouped like
// the rest of the app, a boolean as true or false — including 0 and false. Anything else (an object, an array, a
// missing value, an evaluator marker) is nothing at all: a reply's props are never turned into "[object Object]".
// Every component in the readable projection reads its props through this one function.
export function propText(value: unknown, header = "", trim = true): string {
  let text: string;
  if (typeof value === "string") text = value;
  else if (typeof value === "number") text = Number.isFinite(value) ? formatNumber(value, header) : "";
  else if (typeof value === "boolean") text = String(value);
  else return "";
  return trim ? text.trim() : text;
}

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

/** Text of an authored label; the same function as the projection's. */
export const text = propText;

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

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** An EditableTable date cell shows the day the way its date picker draws it ("Jan 1, 2026"), not the stored ISO string. */
function dateDisplay(raw: unknown): unknown {
  if (typeof raw !== "string" && typeof raw !== "number" && !(raw instanceof Date)) return raw;
  const date = raw instanceof Date ? raw : new Date(raw);
  if (Number.isNaN(date.getTime())) return raw;
  return `${MONTHS[date.getMonth()]} ${date.getDate()}, ${date.getFullYear()}`;
}

/** An EditableTable cell shows what the chat shows: dates as their day and select cells as the authored option label. */
export function editableDisplay(column: unknown, raw: unknown): unknown {
  const p = propsOf(column);
  if (p.type === "date-single") return dateDisplay(raw);
  if (p.type === "select" && typeof raw === "string") {
    const option = list(p.options).map(propsOf).find((o) => text(o.value) === raw || text(o.label) === raw);
    if (option) return text(option.label) || raw;
  }
  return raw;
}
