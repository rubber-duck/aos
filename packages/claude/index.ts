import { nativeAgent } from "@aos/agent-runtime";
import type { ObjectValue } from "@aos";
import { subscription } from "./authentication";
import { argumentsFor, verifySession, MODEL, PREFIX } from "./policy";

export default nativeAgent("claude", async (session) => {
  const { root, review, hooks } = session;
  if (review.config.model !== MODEL) throw Error("Unsupported Claude model");
  const names = new Set(review.menu.map((t) => PREFIX + t.name));
  const auth = await subscription(root, root.options.processService as string);
  Object.assign(review.config, {
    auth,
    permissionMode: "bypassPermissions",
    toolBoundaryVerified: false,
  });
  session.toolsReady = false;
  const channel = await session.connect(
    "claude-stream",
    argumentsFor(
      review.config.instructions as string,
      names,
      review.config.effort as string,
      session.resumeId,
    ),
  );
  let interrupt: string | undefined,
    serial = 0,
    rawSession = session.resumeId ?? "",
    running = false;
  const seen = new Set<string>();
  session.receive = async (frame) => {
    if (frame.type === "control_request")
      throw Error("Unexpected Claude control request");
    if (frame.type === "control_response") {
      const response = frame.response as ObjectValue;
      if (response.request_id === interrupt && response.subtype === "error")
        throw Error("Claude interrupt failed");
    } else if (frame.type === "system" && frame.subtype === "init") {
      verifySession(frame, names);
      if (rawSession && rawSession !== frame.session_id)
        throw Error("Claude session changed");
      rawSession = frame.session_id as string;
      const identified = session.identify(rawSession);
      session.toolsReady = true;
      await identified;
      const config = {
        effectiveTools: frame.tools,
        cliVersion: frame.claude_code_version,
        toolBoundaryVerified: true,
      };
      Object.assign(review.config, config);
      await hooks.evidence({ kind: "session", config });
    } else if (frame.type === "stream_event") {
      const evt = frame.event as ObjectValue,
        delta = evt.delta as ObjectValue;
      if (evt.type === "content_block_delta" && delta?.type === "text_delta")
        await hooks.chunk(delta.text as string);
    } else if (frame.type === "assistant") {
      const msg = frame.message as ObjectValue;
      if (msg.model && msg.model !== MODEL && msg.model !== "<synthetic>")
        throw Error("Unexpected Claude response model: " + msg.model);
      if (typeof msg.id === "string" && msg.usage && !seen.has(msg.id)) {
        seen.add(msg.id);
        const {
          input_tokens = 0,
          cache_read_input_tokens = 0,
          cache_creation_input_tokens = 0,
        } = msg.usage as ObjectValue;
        await hooks.evidence({
          kind: "model_usage",
          messageId: msg.id,
          model: msg.model,
          input: {
            input_tokens,
            cache_read_input_tokens,
            cache_creation_input_tokens,
          },
        });
      }
      for (const block of (msg.content ?? []) as ObjectValue[]) {
        if (
          block.type === "tool_use" &&
          !names.has(String(block.name)) &&
          block.name !== "EndConversation"
        )
          throw Error("Unexpected non-AOS tool: " + block.name);
        if (block.type === "text")
          await hooks.evidence({ kind: "assistant_message", text: block.text });
      }
    } else if (frame.type === "result") {
      if (!running || (!session.toolsReady && !frame.is_error && !interrupt))
        throw Error("Claude completed without a verified task");
      running = false;
      const raw = (frame.usage ?? {}) as Record<string, number>;
      const {
        input_tokens: fresh = 0,
        cache_read_input_tokens: cached = 0,
        cache_creation_input_tokens: created = 0,
        output_tokens: out = 0,
      } = raw;
      const usage = {
        raw,
        models: frame.modelUsage ?? {},
        total: {
          inputTokens: fresh + cached + created,
          cachedInputTokens: cached,
          cacheCreationInputTokens: created,
          uncachedInputTokens: fresh + created,
          outputTokens: out,
          totalTokens: fresh + cached + created + out,
        },
      };
      const cancelled = !!interrupt;
      interrupt = undefined;
      const error =
        (frame.is_error || frame.subtype !== "success") && !cancelled
          ? (frame.errors as string[])?.length
            ? frame.errors
            : frame.result || frame.subtype || "Claude turn failed"
          : null;
      await hooks.evidence({ kind: "usage", usage });
      session.finish(cancelled, {
        text: frame.result ?? "",
        usage,
        error,
        provider: {
          subtype: frame.subtype,
          durationMs: frame.duration_ms ?? null,
          apiMs: frame.duration_api_ms ?? null,
          turns: frame.num_turns ?? null,
          observedModelSteps: seen.size,
          estimatedCostUsd: frame.total_cost_usd ?? null,
        },
      });
    } else if (frame.type === "system" && frame.subtype === "compact_boundary")
      await hooks.evidence({
        kind: "compaction",
        metadata: frame.compact_metadata,
      });
    else if (frame.type === "tool_progress")
      await hooks.evidence({
        kind: "progress",
        tool: frame.tool_name,
        seconds: frame.elapsed_time_seconds,
      });
  };
  return {
    async start(input) {
      seen.clear();
      running = true;
      await channel.process.write({
        type: "user",
        session_id: rawSession,
        message: {
          role: "user",
          content:
            input.length === 1
              ? input[0].text
              : input.map((b) =>
                  b.image
                    ? {
                        type: "image",
                        source: {
                          type: "base64",
                          media_type: "image/png",
                          data: b.image.split(",")[1],
                        },
                      }
                    : b,
                ),
        },
        parent_tool_use_id: null,
      });
    },
    async interrupt() {
      if (!running || interrupt) return;
      interrupt = "aos-" + ++serial;
      await channel.process.write({
        type: "control_request",
        request_id: interrupt,
        request: { subtype: "interrupt" },
      });
    },
  };
});
