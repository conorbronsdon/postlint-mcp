import { z } from "zod";

/**
 * An input schema that refuses unknown arguments and advertises
 * `additionalProperties: false`. Without it the SDK drops an argument it does
 * not know, so a model that misspells one gets an answer to a different
 * question and no sign of it. The message lists the valid names because the
 * default one gives only the wrong name. The list is read from the schema that
 * failed, so it includes anything added later with `.extend()`.
 */
export function strictInput<T extends z.ZodRawShape>(shape: T) {
  return z.strictObject(shape, {
    error: (issue) => {
      if (issue.code !== "unrecognized_keys") return undefined; // Keep zod's message.
      const valid = Object.keys((issue.inst as z.ZodObject).shape).join(", ");
      const keys = issue.keys as string[];
      const unknown = keys.map((k) => JSON.stringify(k)).join(", ");
      return `Unknown argument${keys.length === 1 ? "" : "s"}: ${unknown}. Valid arguments: ${valid}.`;
    },
  });
}
