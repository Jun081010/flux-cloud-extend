import * as z from "zod/mini";
import type { PikPakPageRequest } from "../protocol";
import { MAX_TREE_ENTRIES } from "./model.ts";

const id = z.string().check(z.minLength(1), z.maxLength(256), z.regex(/^[^\s/\\]+$/));
const folder = z.union([id, z.literal("")]);
const text = z.string().check(z.maxLength(8192));
const target = z.strictObject({
  id, name: text, size: z.int().check(z.nonnegative()), isDir: z.boolean(),
  parentId: z.optional(folder), path: z.optional(text),
  thumbnailKey: z.optional(text), hash: z.optional(text),
});
const hints = z.strictObject({
  fileId: z.optional(id), parentId: z.optional(folder), routeId: z.optional(id),
  nameHint: z.nullable(text), thumbnailKey: z.optional(text),
});
const consent = z.optional(z.enum(["allow", "deny"]));
const recursive = z.optional(z.boolean());
const envelope = { action: z.optional(z.literal("pikpakPage")) };
const ids = z.array(id).check(z.minLength(1), z.maxLength(MAX_TREE_ENTRIES));
const schema = z.discriminatedUnion("op", [
  z.strictObject({ ...envelope, op: z.literal("consent-reset") }),
  z.strictObject({ ...envelope, op: z.literal("status"), folderId: z.optional(folder) }),
  z.strictObject({ ...envelope, op: z.literal("list"), folderId: z.optional(folder) }),
  z.strictObject({ ...envelope, op: z.literal("snapshot"), ids: z.optional(z.tuple([id])) }),
  z.strictObject({ ...envelope, op: z.literal("auto"), recursive, consent }),
  z.strictObject({
    ...envelope, op: z.literal("download"), folderId: z.optional(folder), drop: z.optional(hints),
    ids: z.optional(ids), expected: z.optional(z.array(target).check(z.maxLength(MAX_TREE_ENTRIES))),
    recursive, consent,
  }),
]);

// 不允许拼错字段的“单选”被当成整目录下载。页面数据只在此处解码。
export function parseRequest(input: unknown): PikPakPageRequest | undefined {
  const result = schema.safeParse(input);
  if (!result.success) return;
  const req = result.data;
  if (req.op === "auto" && req.recursive === false) return;
  if (req.op === "download") {
    if (req.drop && (req.ids || req.expected || req.folderId !== undefined)) return;
    if (req.expected && (!req.ids || req.ids.length !== req.expected.length)) return;
    if (req.ids) {
      const remaining = new Set(req.ids);
      if (remaining.size !== req.ids.length) return;
      if (req.expected?.some(file => !remaining.delete(file.id))) return;
    }
  }
  return req;
}
