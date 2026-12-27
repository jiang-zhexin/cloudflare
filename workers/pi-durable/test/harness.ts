import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { createRegistry, Harness, MemoryStorage } from "@earendil-works/pi-durable";
import { onTestFinished } from "vitest";

export async function openHarness(
  models = createModels(),
  registry = createRegistry(),
): Promise<Harness> {
  const harness = await Harness.open(new MemoryStorage(), { models, registry }, ctx);
  onTestFinished(() => harness.close(ctx));
  return harness;
}
