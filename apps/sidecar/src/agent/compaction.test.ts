import { describe, expect, test } from "bun:test";
import {
  compactClaudeMessages,
  compactDirectMessages,
  compactDirectMessagesSync,
} from "./compaction";

describe("context compaction", () => {
  test("does not compact when transcript is well below the context window", async () => {
    const messages = [
      { role: "user" as const, content: "Inspect the repo" },
      { role: "assistant" as const, content: [{ type: "text", text: "Done." }] },
    ];
    const result = await compactClaudeMessages(
      { model: "claude-sonnet-4-6", contextWindow: 100_000 },
      { systemPrompt: "You are helpful." },
      messages,
    );
    expect(result.compacted).toBe(false);
    expect(result.droppedCount).toBe(0);
    expect(result.messages).toEqual(messages);
  });

  test("compacts long Claude tool transcripts while preserving user/assistant alternation and tool pairs", async () => {
    const big = "x".repeat(4_000);
    const messages: Array<{ role: "user" | "assistant"; content: unknown }> = [
      { role: "user", content: "Original goal: fix authentication bug" },
    ];
    for (let i = 0; i < 8; i++) {
      messages.push({
        role: "assistant",
        content: [
          { type: "tool_use", id: `call_${i}`, name: "Read", input: { file_path: `src/f${i}.ts` } },
        ],
      });
      messages.push({
        role: "user",
        content: [{ type: "tool_result", tool_use_id: `call_${i}`, content: `file_${i}:${big}` }],
      });
    }

    const result = await compactClaudeMessages(
      { model: "claude-sonnet-4-6", contextWindow: 12_000 },
      { systemPrompt: "System" },
      messages,
      { keepRecent: 4 },
    );

    expect(result.compacted).toBe(true);
    expect(result.afterTokens).toBeLessThan(result.beforeTokens);
    expect(result.droppedCount).toBeGreaterThan(0);
    // Opening message keeps original goal + compacted context summary
    expect(result.messages[0].role).toBe("user");
    expect(String(result.messages[0].content)).toContain("Original goal: fix authentication bug");
    expect(String(result.messages[0].content)).toContain("<compacted_context");
    // Strict alternation preserved: index 1 must be assistant (never orphaned tool_result)
    expect(result.messages[1].role).toBe("assistant");
    for (let i = 1; i < result.messages.length; i++) {
      expect(result.messages[i].role).not.toBe(result.messages[i - 1].role);
    }
  });

  test("compacts long Direct transcripts and keeps trailing assistant/toolResult pairs intact", async () => {
    const big = "y".repeat(4_000);
    const messages: Array<{
      role: string;
      content: unknown;
      toolName?: string;
      timestamp: number;
    }> = [{ role: "user", content: "Original request: summarize logs", timestamp: 1 }];
    for (let i = 0; i < 6; i++) {
      messages.push({
        role: "assistant",
        content: [
          { type: "toolCall", id: `tc_${i}`, name: "bash", arguments: { command: `cat log${i}` } },
        ],
        timestamp: i * 2 + 2,
      });
      messages.push({
        role: "toolResult",
        toolName: "bash",
        content: [{ type: "text", text: `output_${i}:${big}` }],
        timestamp: i * 2 + 3,
      });
    }

    const result = await compactDirectMessages(
      { model: "gpt-4o", contextWindow: 10_000 },
      { systemPrompt: "System" },
      messages,
      { keepRecent: 3 },
    );

    expect(result.compacted).toBe(true);
    expect(result.afterTokens).toBeLessThan(result.beforeTokens);
    expect(result.messages[0].content).toBe("Original request: summarize logs");
    expect(String(result.messages[1].content)).toContain("<compacted_context");
    // The first kept message after summary must not be an orphaned toolResult
    expect(result.messages[2].role).toBe("assistant");
  });

  test("falls back cleanly to deterministic summary if custom summarizer throws", async () => {
    const big = "z".repeat(20_000);
    const messages: Array<{ role: "user" | "assistant"; content: unknown }> = [
      { role: "user", content: "Goal" },
      {
        role: "assistant",
        content: [{ type: "tool_use", id: "1", name: "Bash", input: { command: "ls" } }],
      },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "1", content: big }] },
      {
        role: "assistant",
        content: [{ type: "tool_use", id: "2", name: "Bash", input: { command: "pwd" } }],
      },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "2", content: big }] },
      {
        role: "assistant",
        content: [{ type: "tool_use", id: "3", name: "Read", input: { file_path: "a.ts" } }],
      },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "3", content: "ok" }] },
    ];

    const result = await compactClaudeMessages(
      { model: "claude-sonnet-4-6", contextWindow: 12_000 },
      {},
      messages,
      {
        keepRecent: 2,
        summarize: async () => {
          throw new Error("network down");
        },
      },
    );

    expect(result.compacted).toBe(true);
    expect(String(result.messages[0].content)).toContain("<compacted_context");
  });

  test("trims oversized parallel direct toolResult payloads when no earlier turns exist to fold", () => {
    const huge = "x".repeat(14_000);
    const messages = [
      { role: "user", content: "Read three large files", timestamp: 1 },
      {
        role: "assistant",
        content: [
          { type: "toolCall", id: "t1", name: "read_file", arguments: { path: "a.txt" } },
          { type: "toolCall", id: "t2", name: "read_file", arguments: { path: "b.txt" } },
          { type: "toolCall", id: "t3", name: "read_file", arguments: { path: "c.txt" } },
        ],
        timestamp: 2,
      },
      {
        role: "toolResult",
        toolName: "read_file",
        content: [{ type: "text", text: huge }],
        timestamp: 3,
      },
      {
        role: "toolResult",
        toolName: "read_file",
        content: [{ type: "text", text: huge }],
        timestamp: 4,
      },
      {
        role: "toolResult",
        toolName: "read_file",
        content: [{ type: "text", text: huge }],
        timestamp: 5,
      },
    ];

    const result = compactDirectMessagesSync(
      { model: "gpt-5.4-nano", contextWindow: 10_000 },
      {},
      messages,
    );

    expect(result.compacted).toBe(true);
    expect(result.afterTokens).toBeLessThan(result.beforeTokens);
    expect(result.messages).toHaveLength(5);
    expect(JSON.stringify(result.messages[2].content)).toContain("truncated");
  });
});
