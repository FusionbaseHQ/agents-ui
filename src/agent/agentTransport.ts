import { Channel, invoke } from "@tauri-apps/api/core";
import type { AgentRecord } from "./agentStreamParser";
import type { AgentLaunchSettings } from "./agentTypes";

type AgentEvent =
  | { kind: "output"; records: AgentRecord[] }
  | { kind: "stderr"; lines: string[] }
  | { kind: "error"; message: string }
  | { kind: "done"; exitCode: number | null };

// Bind the receiver before starting the process. Tauri orders messages on
// this channel even when a large record must be fetched asynchronously.
// Resolve only on Done, once both streams have delivered their final data.
export function runAgentPrompt(
  args: { runId: string; settings: AgentLaunchSettings; prompt: string; sessionId?: string | null },
  onOutput: (record: AgentRecord) => void,
  onStderr: (line: string) => void,
): Promise<number | null> {
  return new Promise((resolve, reject) => {
    let failure: Error | undefined;
    let finished = false;
    function consume<T>(batch: T[], handle: (record: T) => void) {
      // Throwing from a Channel callback would stall its sequence cursor
      // and prevent even the completion message from reaching the caller.
      for (const record of batch) {
        try { handle(record); }
        catch (error) { failure ??= error instanceof Error ? error : new Error(String(error)); }
      }
    }
    const channel = new Channel<AgentEvent>(event => {
      if (finished) return;
      switch (event.kind) {
        case "output": consume(event.records, onOutput); break;
        case "stderr": consume(event.lines, onStderr); break;
        case "error": failure ??= new Error(event.message); break;
        case "done":
          finished = true;
          if (failure) reject(failure);
          else resolve(event.exitCode);
          break;
      }
    });
    void invoke<string>("start_agent_prompt", { ...args, channel }).catch(error => {
      finished = true;
      reject(error);
    });
  });
}
