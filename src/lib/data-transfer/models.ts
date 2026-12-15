import { Prisma } from "@prisma/client";

/**
 * What an export file holds, read from the Prisma schema itself: a model added to the schema is exported and
 * imported without touching this module. A model that this code cannot carry (a new scalar type, a composite
 * key or foreign key) makes the module throw on load, which the test suite catches.
 */

export const FORMAT = "echorank-export";
export const FORMAT_VERSION = 1;

/** Short-lived rows that mean nothing on another server: the login rate limiter and the device job queue. */
const EXCLUDED = new Set(["LoginThrottle", "AgentJob"]);

/** The model every site-owned row hangs from. Models with no path to it are server-wide ("global"). */
export const SITE_MODEL = "Site";

const SCALARS = ["String", "Int", "Float", "Boolean", "DateTime", "Json"] as const;
type ScalarType = (typeof SCALARS)[number];

export type FieldSpec = { name: string; type: ScalarType; required: boolean; hasDefault: boolean };
export type ForeignKey = { field: string; target: string; required: boolean };
export type ModelSpec = {
  name: string;
  /** Property of the Prisma client: `prisma[delegate]`. */
  delegate: string;
  idField: string;
  fields: FieldSpec[];
  /** Unique keys other than the id; a row that matches one is the same record under another id. */
  uniques: string[][];
  foreignKeys: ForeignKey[];
  /** Foreign key that names the owning site directly. */
  siteField: string | null;
  /** Without `siteField`: the parent through which the owning site is found. */
  ownerVia: ForeignKey | null;
  /** True for a model with no path to a site (settings, API tokens, devices). */
  global: boolean;
  /** Another exported model points at this one, so its ids are tracked while importing. */
  referenced: boolean;
};

function build(): ModelSpec[] {
  const all = Prisma.dmmf.datamodel.models.filter((model) => !EXCLUDED.has(model.name));
  const names = new Set(all.map((model) => model.name));

  const specs = all.map((model): ModelSpec => {
    const ids = model.fields.filter((field) => field.isId);
    if (ids.length !== 1 || ids[0].type !== "String") throw new Error(`data-transfer: ${model.name} needs a single String id`);

    const fields = model.fields.filter((field) => field.kind !== "object").map((field): FieldSpec => {
      if (field.isList || !SCALARS.includes(field.type as ScalarType)) throw new Error(`data-transfer: ${model.name}.${field.name} has unsupported type ${field.type}`);
      return { name: field.name, type: field.type as ScalarType, required: field.isRequired, hasDefault: field.hasDefaultValue || !!field.isUpdatedAt };
    });

    const foreignKeys = model.fields.filter((field) => field.kind === "object" && field.relationFromFields?.length).map((field): ForeignKey => {
      if (field.relationFromFields!.length !== 1) throw new Error(`data-transfer: ${model.name}.${field.name} is a composite foreign key`);
      if (field.type === model.name) throw new Error(`data-transfer: ${model.name}.${field.name} points at its own model`);
      if (!names.has(field.type)) throw new Error(`data-transfer: ${model.name}.${field.name} points at ${field.type}, which is not exported`);
      return { field: field.relationFromFields![0], target: field.type, required: field.isRequired };
    });

    const uniques = [...model.fields.filter((field) => field.isUnique).map((field) => [field.name]), ...model.uniqueFields.map((key) => [...key])];
    return {
      name: model.name,
      delegate: model.name[0].toLowerCase() + model.name.slice(1),
      idField: ids[0].name,
      fields,
      uniques,
      foreignKeys,
      siteField: foreignKeys.find((fk) => fk.target === SITE_MODEL && fk.required)?.field ?? null,
      ownerVia: null,
      global: false,
      referenced: false,
    };
  });

  // Parents first, so a row's parents are always read before the row. Ties keep the schema's order.
  const sorted: ModelSpec[] = [];
  const left = [...specs];
  while (left.length) {
    const next = left.findIndex((spec) => spec.foreignKeys.every((fk) => sorted.some((done) => done.name === fk.target)));
    if (next === -1) throw new Error("data-transfer: the schema has a foreign-key cycle");
    sorted.push(...left.splice(next, 1));
  }

  for (const spec of sorted) {
    if (spec.name === SITE_MODEL) continue;
    if (!spec.siteField) {
      // Parents come earlier in `sorted`, so their own path to a site is already known.
      spec.ownerVia = spec.foreignKeys.find((fk) => fk.required && !sorted.find((other) => other.name === fk.target)!.global) ?? null;
      spec.global = !spec.ownerVia;
    }
    spec.referenced = sorted.some((other) => other.foreignKeys.some((fk) => fk.target === spec.name));
  }
  const site = sorted.find((spec) => spec.name === SITE_MODEL);
  if (!site) throw new Error("data-transfer: the schema has no Site model");
  site.referenced = true;
  return sorted;
}

/** Exported models, parents before children. */
export const MODELS: ModelSpec[] = build();
export const MODEL_BY_NAME = new Map(MODELS.map((spec) => [spec.name, spec]));

/** Thrown for a row the schema does not accept; the message names the field, never its value. */
export class RowError extends Error {}

/**
 * A row from a file as data for Prisma: only the fields this server knows, each checked against its type.
 * Fields the file does not have are left to their defaults, so a file from an older version still loads.
 */
export function reviveRow(spec: ModelSpec, raw: unknown): Record<string, unknown> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new RowError("row is not an object");
  const source = raw as Record<string, unknown>;
  const data: Record<string, unknown> = {};
  for (const field of spec.fields) {
    const value = source[field.name];
    if (value === undefined) {
      if (field.required && !field.hasDefault) throw new RowError(`${field.name} is missing`);
      continue;
    }
    if (value === null) {
      // A Json column tells "no value" (DbNull) from a stored JSON null; an export cannot, so no value it is.
      if (field.type === "Json") data[field.name] = field.required ? Prisma.JsonNull : Prisma.DbNull;
      else if (field.required) throw new RowError(`${field.name} is null`);
      else data[field.name] = null;
      continue;
    }
    data[field.name] = reviveValue(field, value);
  }
  if (typeof data[spec.idField] !== "string" || !data[spec.idField]) throw new RowError(`${spec.idField} is missing`);
  return data;
}

function reviveValue(field: FieldSpec, value: unknown): unknown {
  switch (field.type) {
    case "String":
      if (typeof value === "string") return value;
      break;
    case "Int":
      if (typeof value === "number" && Number.isSafeInteger(value)) return value;
      break;
    case "Float":
      if (typeof value === "number" && Number.isFinite(value)) return value;
      break;
    case "Boolean":
      if (typeof value === "boolean") return value;
      break;
    case "DateTime": {
      const date = typeof value === "string" ? new Date(value) : null;
      if (date && !Number.isNaN(date.getTime())) return date;
      break;
    }
    case "Json":
      return value;
  }
  throw new RowError(`${field.name} is not a ${field.type}`);
}
