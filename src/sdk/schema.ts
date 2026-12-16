/**
 * Zero-dependency typed schema builder for Slingrun workflows.
 * Provides runtime validation + automatic JSON Schema export for Webhooks & MCP tools.
 */

export interface JsonSchema {
  type?: string;
  description?: string;
  properties?: Record<string, JsonSchema>;
  required?: string[];
  items?: JsonSchema;
  enum?: readonly (string | number | boolean)[];
  default?: unknown;
  format?: string;
}

export interface Schema<T> {
  readonly _type?: T;
  readonly _optional?: boolean;
  parse(value: unknown, path?: string): T;
  toJsonSchema(): JsonSchema;
  describe(description: string): Schema<T>;
  optional(): Schema<T | undefined>;
  default(defaultValue: T): Schema<T>;
}

export type Infer<S> = S extends Schema<infer T> ? T : never;

export class SchemaValidationError extends Error {
  readonly issues: string[];

  constructor(issues: string[]) {
    super(`Input validation failed:\n  - ${issues.join("\n  - ")}`);
    this.name = "SchemaValidationError";
    this.issues = issues;
  }
}

function makeSchema<T>(
  parseFn: (value: unknown, path: string) => T,
  jsonSchema: JsonSchema,
  isOptional = false,
): Schema<T> {
  const schema: Schema<T> = {
    _optional: isOptional,
    parse(value: unknown, path = "$"): T {
      return parseFn(value, path);
    },
    toJsonSchema(): JsonSchema {
      return { ...jsonSchema };
    },
    describe(description: string): Schema<T> {
      return makeSchema(parseFn, { ...jsonSchema, description }, isOptional);
    },
    optional(): Schema<T | undefined> {
      return makeSchema<T | undefined>(
        (value, path) => (value === undefined ? undefined : parseFn(value, path)),
        { ...jsonSchema },
        true,
      );
    },
    default(defaultValue: T): Schema<T> {
      return makeSchema<T>(
        (value, path) => (value === undefined ? defaultValue : parseFn(value, path)),
        { ...jsonSchema, default: defaultValue },
        true,
      );
    },
  };
  return schema;
}

export interface StringSchema extends Schema<string> {
  url(): StringSchema;
  min(n: number): StringSchema;
}

function buildString(
  checks: Array<(v: string, path: string) => void> = [],
  jsonSchema: JsonSchema = { type: "string" },
): StringSchema {
  const base = makeSchema<string>((value, path) => {
    if (typeof value !== "string") {
      throw new SchemaValidationError([`${path}: expected string, got ${typeof value}`]);
    }
    for (const check of checks) check(value, path);
    return value;
  }, jsonSchema);

  return {
    ...base,
    describe(description: string): StringSchema {
      return buildString(checks, { ...jsonSchema, description });
    },
    url(): StringSchema {
      return buildString(
        [
          ...checks,
          (v, path) => {
            try {
              const parsed = new URL(v);
              if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
                throw new Error("invalid protocol");
              }
            } catch {
              throw new SchemaValidationError([`${path}: expected a valid http(s) URL`]);
            }
          },
        ],
        { ...jsonSchema, format: "uri" },
      );
    },
    min(n: number): StringSchema {
      return buildString(
        [
          ...checks,
          (v, path) => {
            if (v.length < n) {
              throw new SchemaValidationError([`${path}: must be at least ${n} characters`]);
            }
          },
        ],
        jsonSchema,
      );
    },
  };
}

type Shape = Record<string, Schema<unknown>>;

type OptionalKeys<T extends Shape> = {
  [K in keyof T]: T[K]["_optional"] extends true ? K : never;
}[keyof T];

type RequiredKeys<T extends Shape> = Exclude<keyof T, OptionalKeys<T>>;

type InferShape<T extends Shape> = {
  [K in RequiredKeys<T>]: Infer<T[K]>;
} & {
  [K in OptionalKeys<T>]?: Infer<T[K]>;
};

export const s = {
  string(): StringSchema {
    return buildString();
  },

  number(): Schema<number> {
    return makeSchema<number>((value, path) => {
      if (typeof value !== "number" || Number.isNaN(value)) {
        throw new SchemaValidationError([`${path}: expected number, got ${typeof value}`]);
      }
      return value;
    }, { type: "number" });
  },

  boolean(): Schema<boolean> {
    return makeSchema<boolean>((value, path) => {
      if (typeof value !== "boolean") {
        throw new SchemaValidationError([`${path}: expected boolean, got ${typeof value}`]);
      }
      return value;
    }, { type: "boolean" });
  },

  enum<const T extends readonly [string, ...string[]]>(values: T): Schema<T[number]> {
    return makeSchema<T[number]>((value, path) => {
      if (typeof value !== "string" || !values.includes(value)) {
        throw new SchemaValidationError([
          `${path}: expected one of [${values.join(", ")}], got ${JSON.stringify(value)}`,
        ]);
      }
      return value as T[number];
    }, { type: "string", enum: values });
  },

  array<T>(itemSchema: Schema<T>): Schema<T[]> {
    return makeSchema<T[]>(
      (value, path) => {
        if (!Array.isArray(value)) {
          throw new SchemaValidationError([`${path}: expected array, got ${typeof value}`]);
        }
        const issues: string[] = [];
        const out: T[] = [];
        for (let i = 0; i < value.length; i++) {
          try {
            out.push(itemSchema.parse(value[i], `${path}[${i}]`));
          } catch (err) {
            if (err instanceof SchemaValidationError) issues.push(...err.issues);
            else issues.push(`${path}[${i}]: ${String(err)}`);
          }
        }
        if (issues.length > 0) throw new SchemaValidationError(issues);
        return out;
      },
      { type: "array", items: itemSchema.toJsonSchema() },
    );
  },

  object<T extends Shape>(shape: T): Schema<InferShape<T>> {
    const properties: Record<string, JsonSchema> = {};
    const required: string[] = [];
    for (const [key, field] of Object.entries(shape)) {
      properties[key] = field.toJsonSchema();
      if (!field._optional) required.push(key);
    }

    const jsonSchema: JsonSchema = {
      type: "object",
      properties,
      ...(required.length > 0 ? { required } : {}),
    };

    return makeSchema<InferShape<T>>((value, path) => {
      const obj = value === undefined ? {} : value;
      if (typeof obj !== "object" || obj === null || Array.isArray(obj)) {
        throw new SchemaValidationError([`${path}: expected object`]);
      }
      const record = obj as Record<string, unknown>;
      const issues: string[] = [];
      const result: Record<string, unknown> = {};

      for (const [key, field] of Object.entries(shape)) {
        try {
          const parsed = field.parse(record[key], `${path}.${key}`);
          if (parsed !== undefined) {
            result[key] = parsed;
          }
        } catch (err) {
          if (err instanceof SchemaValidationError) issues.push(...err.issues);
          else issues.push(`${path}.${key}: ${String(err)}`);
        }
      }

      if (issues.length > 0) throw new SchemaValidationError(issues);
      return result as InferShape<T>;
    }, jsonSchema);
  },
};
