type JsonObject = Record<string, unknown>;

export type ListOperationMetadata = {
  path: string;
  queryParams: Record<string, Record<string, unknown>>;
  sortKeys: readonly unknown[];
  responseFields: string[];
};

function asObject(value: unknown): JsonObject | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as JsonObject)
    : undefined;
}

function resolveRef(spec: JsonObject, ref: string): unknown {
  if (!ref.startsWith("#/")) return undefined;
  return ref
    .slice(2)
    .split("/")
    .reduce<unknown>((current, key) => {
      const object = asObject(current);
      return object?.[key.replaceAll("~1", "/").replaceAll("~0", "~")];
    }, spec);
}

function resolveSchema(
  spec: JsonObject,
  schema: unknown,
  depth = 0,
): JsonObject {
  const object = asObject(schema);
  if (!object || depth > 12) return {};
  if (typeof object.$ref === "string") {
    return resolveSchema(spec, resolveRef(spec, object.$ref), depth + 1);
  }

  const resolved: JsonObject = { ...object };
  for (const key of ["oneOf", "anyOf", "allOf"] as const) {
    const variants = object[key];
    if (Array.isArray(variants)) {
      resolved[key] = variants.map((part) =>
        resolveSchema(spec, part, depth + 1),
      );
    }
  }
  if (object.items)
    resolved.items = resolveSchema(spec, object.items, depth + 1);
  return resolved;
}

function findListItemSchema(
  spec: JsonObject,
  schema: unknown,
  depth = 0,
): JsonObject | undefined {
  if (depth > 12) return undefined;
  const resolved = resolveSchema(spec, schema);
  if (resolved.type === "array") {
    return resolveSchema(spec, resolved.items);
  }

  const properties = asObject(resolved.properties);
  const items = asObject(properties?.items);
  if (items?.type === "array") {
    return resolveSchema(spec, items.items);
  }

  for (const key of ["oneOf", "anyOf", "allOf"] as const) {
    const variants = resolved[key];
    if (!Array.isArray(variants)) continue;
    for (const variant of variants) {
      const item = findListItemSchema(spec, variant, depth + 1);
      if (item) return item;
    }
  }
  return undefined;
}

function dereferenceParameter(spec: JsonObject, parameter: unknown) {
  const object = asObject(parameter);
  if (typeof object?.$ref !== "string") return object;
  return asObject(resolveRef(spec, object.$ref));
}

function parameterMetadata(spec: JsonObject, parameter: JsonObject) {
  const schema = resolveSchema(spec, parameter.schema);
  const variants = (schema.oneOf ?? schema.anyOf) as JsonObject[] | undefined;
  const primitive = variants?.length === 1 ? variants[0]! : schema;
  const item = asObject(primitive.items);
  return {
    type: primitive.type ?? (variants?.length ? "union" : "unknown"),
    ...(primitive.format !== undefined && { format: primitive.format }),
    ...(primitive.enum !== undefined && { enum: primitive.enum }),
    ...(item?.type !== undefined && { itemType: item.type }),
    ...(item?.enum !== undefined && { itemEnum: item.enum }),
  };
}

function sortKeys(spec: JsonObject, parameter: JsonObject | undefined) {
  if (!parameter) return [];
  const schema = resolveSchema(spec, parameter.schema);
  const variants = (schema.oneOf ?? schema.anyOf) as JsonObject[] | undefined;
  const sortVariant =
    variants?.find((part) => part.enum !== undefined) ?? schema;
  return Array.isArray(sortVariant.enum) ? sortVariant.enum : [];
}

/** Extract stable metadata for GET operations returning collection responses. */
export function getListOperationMetadata(
  specValue: unknown,
): Record<string, ListOperationMetadata> {
  const spec = asObject(specValue);
  const paths = asObject(spec?.paths);
  if (!spec || !paths) return {};

  const operations: Record<string, ListOperationMetadata> = {};
  for (const [path, pathItemValue] of Object.entries(paths)) {
    const pathItem = asObject(pathItemValue);
    const get = asObject(pathItem?.get);
    if (typeof get?.operationId !== "string") continue;

    const responses = asObject(get.responses);
    const response = asObject(responses?.["200"] ?? responses?.["201"]);
    const content = asObject(response?.content);
    const json = asObject(content?.["application/json"]);
    const itemSchema = findListItemSchema(spec, json?.schema);
    if (!itemSchema) continue;

    const parameters = new Map<string, JsonObject>();
    for (const raw of [
      ...(Array.isArray(pathItem?.parameters) ? pathItem.parameters : []),
      ...(Array.isArray(get.parameters) ? get.parameters : []),
    ]) {
      const parameter = dereferenceParameter(spec, raw);
      if (parameter?.in === "query" && typeof parameter.name === "string") {
        parameters.set(parameter.name, parameter);
      }
    }

    const queryParams = Object.fromEntries(
      [...parameters.entries()].map(([name, parameter]) => [
        name,
        parameterMetadata(spec, parameter),
      ]),
    );
    const sortParameter = parameters.get("sort");
    const responseProperties = asObject(itemSchema.properties);

    operations[get.operationId] = {
      path,
      queryParams,
      sortKeys: sortKeys(spec, sortParameter),
      responseFields: Object.keys(responseProperties ?? {}),
    };
  }
  return Object.fromEntries(
    Object.entries(operations).sort(([left], [right]) =>
      left.localeCompare(right),
    ),
  );
}
