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

test("same-name uploads preserve both originals and only vision models receive the image", async () => {
  const { key, processor, env, upload } = await setup();
  const png = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
    "base64",
  );
  const image = await upload(new Blob([png]));
  const file = await upload(new Blob(["hello"]));
  expect(await readFile(image.path)).toEqual(png);
  expect(await readFile(file.path, "utf8")).toBe("hello");
  const models = createModels();
  models.setProvider(
    fauxProvider({
      models: [
        { id: "vision", input: ["text", "image"] },
        { id: "text", input: ["text"] },
      ],
    }).provider,
  );
  const vision = models.getModel("faux", "vision");
  const text = models.getModel("faux", "text");
  assert(vision && text);
  const resolve = async () => env;
  const expanded = await expandAttachments([file, image], key, vision, processor, resolve);
  expect(expanded.imageAttachmentIndices).toEqual([1]);
  expect(expanded.context).toContain("hello");
  expect(expanded.images).toHaveLength(1);
  const fallback = await expandAttachments([image], key, text, processor, resolve);
  expect(fallback.images).toHaveLength(0);
  expect(fallback.context).toContain(JSON.stringify(image.path));
});

test("the same absolute path resolves on its original machine at send time", async () => {
  const { key, processor, env } = await setup();
  const path = "/index.ts";
  const other = new NodeExecutionEnv({ cwd: await mkdtemp(join(env.cwd, "other-")) });
  // Each machine sees its own root at the same absolute path.
  for (const machine of [env, other]) {
    const open = machine.openBinaryReader.bind(machine);
    vi.spyOn(machine, "openBinaryReader").mockImplementation((name, options, ctx) =>
      open(join(machine.cwd, name), options, ctx),
    );
  }
  await writeFile(join(env.cwd, path), "old source data");
  const ref = await fileReference(key, "source", path, "index.ts");
  await writeFile(join(env.cwd, path), "updated source data");
  await writeFile(join(other.cwd, path), "other machine data");
  const resolve = async (grant: string) => (grant === "source" ? env : other);
  const otherRef = await fileReference(key, "other", path, "index.ts");
  const source = await expandAttachments([ref], key, undefined, processor, resolve);
  const destination = await expandAttachments([otherRef], key, undefined, processor, resolve);
  expect(source.context).toContain("updated source data");
  expect(source.context).not.toContain("other machine data");
  expect(destination.context).toContain("other machine data");
  expect(destination.context).not.toContain("updated source data");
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
