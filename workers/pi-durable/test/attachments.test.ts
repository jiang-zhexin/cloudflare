import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";

import { createModels } from "@earendil-works/pi-ai/models";
import { fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { createNodePiImages } from "@earendil-works/pi-durable/images/pi-images/node";
import { test, expect, assert, vi, onTestFinished } from "vitest";

import { expandAttachments, fileReference } from "@/server/media/attachments.ts";
import { importMediaSecretKey } from "@/server/media/core.ts";
import { uploadAttachment } from "@/server/media/upload.ts";
import { parseClientCommand } from "@/shared/protocol.ts";

vi.mock("cloudflare:workers", () => ({ env: {} }));
async function setup() {
  const home = await mkdtemp(join(tmpdir(), "pi-upload-"));
  onTestFinished(() => rm(home, { recursive: true, force: true }));
  const env = new NodeExecutionEnv({ cwd: home });
  const target = { env, remoteInfo: { home, os: process.platform, separator: sep } };
  const key = await importMediaSecretKey("test");
  const processor = await createNodePiImages({ worker: false });
  const upload = async (data: Blob, filename = "same.txt") => {
    const result = await uploadAttachment(
      async () => target,
      key,
      { filename, projectId: "project", envGrantId: "source" },
      data.stream(),
    );
    assert(result.ok);
    return result.attachment;
  };
  return { key, processor, env, upload };
}

test("binary transport preserves originals and the wire carries only scoped references", async () => {
  const { key, processor, env, upload } = await setup();
  const png = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
    "base64",
  );
  const image = await upload(new Blob([png]));
  const file = await upload(new Blob(["hello"]));
  expect(file.path).not.toBe(image.path);
  expect(file.path).toContain(join(".pi", "uploads", "project"));
  expect(await readFile(image.path)).toEqual(png);
  const command = {
    type: "prompt.submit",
    requestId: crypto.randomUUID(),
    attachments: [image, file],
  };
  expect(parseClientCommand(JSON.stringify(command))).toMatchObject(command);
  const models = createModels();
  models.setProvider(
    fauxProvider({ models: [{ id: "vision", input: ["text", "image"] }] }).provider,
  );
  const vision = models.getModel("faux", "vision");
  assert(vision);
  const resolve = vi.fn(async () => env);
  const expanded = await expandAttachments([image, file], key, vision, processor, resolve);
  expect(resolve).toHaveBeenCalledTimes(1);
  expect(expanded.context).toContain("hello");
  expect(expanded.images).toHaveLength(1);
  expect(
    (await expandAttachments([image], key, undefined, processor, resolve)).images,
  ).toHaveLength(0);
});

test("workspace references read the selected machine at send time, never a same-name file on another machine", async () => {
  const { key, processor, env } = await setup();
  const dest = await setup();
  const path = join(env.cwd, "index.ts");
  await writeFile(path, "original");
  const ref = await fileReference(key, "source", path, "index.ts");
  await writeFile(path, "current");
  await writeFile(join(dest.env.cwd, "index.ts"), "unrelated");
  const resolve = vi.fn(async (grant: string) => (grant === "source" ? env : dest.env));
  const result = await expandAttachments([ref], key, undefined, processor, resolve);
  expect(resolve.mock.calls.map(([grant]) => grant)).toEqual(["source"]);
  expect(result.context).toContain("current");
  expect(result.context).not.toContain("unrelated");
});

test("altered references, unavailable grants and modified content fail closed", async () => {
  const { key, processor, env, upload } = await setup();
  const ref = await upload(new Blob(["hello"]));
  const resolve = vi.fn(async () => env);
  for (const change of [
    { grantId: "elsewhere" },
    { path: "other.txt" },
    { size: 0 },
    { filename: "other" },
  ]) {
    await expect(
      expandAttachments([{ ...ref, ...change }], key, undefined, processor, resolve),
    ).rejects.toThrow("引用无效");
  }
  expect(resolve).not.toHaveBeenCalled();
  await expect(
    expandAttachments([ref], key, undefined, processor, async () => {
      throw new Error("revoked");
    }),
  ).rejects.toThrow("revoked");
  await writeFile(ref.path, "other");
  await expect(expandAttachments([ref], key, undefined, processor, resolve)).rejects.toThrow(
    "已变更",
  );
});
