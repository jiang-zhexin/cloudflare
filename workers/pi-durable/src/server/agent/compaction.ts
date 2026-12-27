import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { LiveDoc, type Conversation, type Harness } from "@earendil-works/pi-durable";

/** Only admission is serialized. Waiting for the model must not block later socket commands. */
export async function startCompaction(harness: Harness, conversation: Conversation) {
  const live = await harness.snapshot(LiveDoc, conversation.id, ctx);
  if (live?.compactions?.length) throw new Error("正在压缩上下文，请稍候。");

  const task = await conversation.compact(undefined, ctx);
  const completion = harness.waitForTask(task, ctx).then(({ state: { outcome } }) => {
    if (outcome.status === "aborted") throw new Error("上下文压缩已取消。");
    if (outcome.status !== "completed") {
      const detail = outcome.error?.detail;
      if (
        detail &&
        typeof detail === "object" &&
        "reason" in detail &&
        detail.reason === "no_model"
      )
        throw new Error("当前对话尚未配置可用模型，无法压缩上下文。");
      throw new Error("上下文压缩失败，请稍后重试。");
    }
    // A summary can be written directly or admitted as a write queued behind an active run.
    const { entryId, submissionId } = outcome.result;
    if (entryId === undefined && submissionId === undefined)
      throw new Error("当前上下文较短，暂无可压缩的历史消息。");
  });
  return { completion };
}
