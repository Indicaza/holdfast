// Paging and output shaping shared by the read services.

import crypto from "node:crypto";

import { decodeCursor, encodeCursor, invalidInput, pageLimit } from "./context.js";

const MAX_OFFSET = 100_000;

// A cursor belongs to one query: its scope is a short hash of the service
// name and the inputs that shape the result, so a cursor replayed against
// other inputs (or edited) is invalid input rather than a wrong page.
export function cursorScope(name, input) {
  return crypto.createHash("sha256").update(JSON.stringify([name, input ?? null])).digest("base64url").slice(0, 12);
}

export function offsetFromCursor(cursor, scope) {
  const value = decodeCursor(cursor);
  if (value === null) return 0;
  if (!Number.isSafeInteger(value.o) || value.o < 0 || value.o > MAX_OFFSET || value.k !== scope) throw invalidInput("cursor is not valid");
  return value.o;
}

export function nextCursor(offset, count, total, scope) {
  return offset + count < total ? encodeCursor({ o: offset + count, k: scope }) : null;
}

// One page of an in-memory list.
export function pageOfList(list, { cursor, limit, scope }) {
  const size = pageLimit(limit);
  const offset = offsetFromCursor(cursor, scope);
  const items = list.slice(offset, offset + size);
  return { items, total: list.length, nextCursor: nextCursor(offset, items.length, list.length, scope) };
}

// Keeps only the requested fields of each item (plus the ones that identify
// it). No `fields`: everything.
export function selectFields(items, fields, keep = []) {
  if (!Array.isArray(fields) || !fields.length) return items;
  const wanted = new Set([...keep, ...fields]);
  return items.map((item) => Object.fromEntries(Object.entries(item).filter(([key]) => wanted.has(key))));
}

export const finiteOrNull = (value) => (typeof value === "number" && Number.isFinite(value) ? value : null);
export const integerOrNull = (value) => (Number.isSafeInteger(Number(value)) && value !== null && value !== "" ? Number(value) : null);
export const textOrNull = (value, max = 200) => {
  const text = typeof value === "string" ? value.trim().slice(0, max) : "";
  return text || null;
};
export const isoFromSeconds = (seconds) => (Number.isFinite(seconds) && seconds > 0 ? new Date(seconds * 1000).toISOString() : null);
