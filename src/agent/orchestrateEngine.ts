import type { AgentMessage, Plan, PlanTask, AgentSettings, AgentLaunchSettings } from "./agentTypes";
import { invoke } from "@tauri-apps/api/core";
import { writeSessionInput } from "../utils/sessionInput";
import { CODEX_MODELS, codexModel } from "./codexModels";

// ── Plan generation prompt ──

export const PLAN_GENERATION_PROMPT = `You are a task planner. Given a user's goal, break it down into concrete tasks that coding agents can execute independently in terminal sessions.

Output ONLY valid JSON (no markdown fences, no explanation) in this format:
{
  "tasks": [
    {
      "id": "1",
      "title": "Short task title",
      "description": "Detailed instructions for the agent. Be specific about what files to create/modify and what the expected outcome is.",
      "dependencies": [],
      "assignee": "claude-code",
      "model": "sonnet"
    }
  ]
}

Rules:
- Each task should be independently executable by a coding agent in a terminal
- Use "dependencies" to specify task IDs that must complete first (e.g. ["1", "2"])
- "assignee" must be "claude-code", "codex", or "agy"
- "model" is optional. For claude-code: "fable", "opus", "sonnet", "haiku", "opusplan". For codex: ${CODEX_MODELS.map(({ value }) => JSON.stringify(value)).join(", ")}. For agy: omit for default or pass a valid agy model slug such as "gemini-4-neon", "gemini-4-carbon", "gemini-4-hydrogen", "gemini-pro-orchestrator-neon", "claude-opus-5-5", or "claude-sonnet-5-5".
- Keep tasks focused — each should take a single agent session
- Minimize dependencies to maximize parallelism
- 2-8 tasks is typical for most goals
`;

// ── Result file helpers ──

/** Build the result file path for a task within a plan's result directory. */
export function resultFilePath(resultDir: string, taskId: string): string {
  return `${resultDir}/task-${taskId}.result.json`;
}

/** Build the result directory for a plan inside a project. */
export function planResultDir(projectBasePath: string, planId: string): string {
  return `${projectBasePath}/.agents-ui/orchestrate/${planId}`;
}

// ── Parse plan from coordinator output ──

type RawTask = {
  id: string;
  title: string;
  description: string;
  dependencies?: string[];
  assignee?: string;
  model?: string;
};

/** Extract JSON from text that may contain markdown fences or surrounding prose. */
function extractJson(text: string): string | null {
  // Try 1: entire text is valid JSON
  try { JSON.parse(text); return text; } catch { /* continue */ }

  // Try 2: extract from ```json ... ``` fences
  const fenceMatch = text.match(/```(?:json)?\s*\n?([\s\S]*?)\n?\s*```/);
  if (fenceMatch) {
    try { JSON.parse(fenceMatch[1]); return fenceMatch[1]; } catch { /* continue */ }
  }

  // Try 3: find the first balanced { ... } block while respecting JSON strings/escapes
  let searchFrom = 0;
  while (searchFrom < text.length) {
    const start = text.indexOf("{", searchFrom);
    if (start < 0) break;
    let depth = 0;
    let inString = false;
    let escaped = false;
    let foundEnd = -1;
    for (let i = start; i < text.length; i++) {
      const ch = text[i];
      if (inString) {
        if (escaped) {
          escaped = false;
        } else if (ch === "\\") {
          escaped = true;
        } else if (ch === "\"") {
          inString = false;
        }
        continue;
      }
      if (ch === "\"") {
        inString = true;
      } else if (ch === "{") {
        depth++;
      } else if (ch === "}") {
        depth--;
        if (depth === 0) {
          foundEnd = i;
          break;
        }
      }
    }
    if (foundEnd >= 0) {
      const candidate = text.slice(start, foundEnd + 1);
      try { JSON.parse(candidate); return candidate; } catch { /* continue */ }
      searchFrom = start + 1;
    } else {
      break;
    }
  }

  return null;
}

export function parsePlanFromOutput(messages: AgentMessage[]): PlanTask[] | null {
  const assistantTexts = messages
    .filter((m) => m.role === "assistant" && m.content)
    .map((m) => m.content);
  if (assistantTexts.length === 0) return null;

  const candidates = [
    assistantTexts[assistantTexts.length - 1],
    assistantTexts.join("\n"),
  ];

  for (const text of candidates) {
    const json = extractJson(text.trim());
    if (!json) continue;

    try {
      const parsed = JSON.parse(json);
      const rawTasks: RawTask[] = parsed.tasks;
      if (!Array.isArray(rawTasks) || rawTasks.length === 0) continue;

      return rawTasks.map((t) => ({
        id: String(t.id),
        title: t.title || "Untitled task",
        description: t.description || "",
        dependencies: Array.isArray(t.dependencies) ? t.dependencies.map(String) : [],
        status: "pending" as const,
        assignee:
          t.assignee === "codex"
            ? ("codex" as const)
            : t.assignee === "agy"
              ? ("agy" as const)
              : ("claude-code" as const),
        model: t.model || undefined,
        terminalSessionId: null,
        resultFilePath: null,
        output: null,
        error: null,
        startedAt: null,
        completedAt: null,
        exitCode: null,
      }));
    } catch {
      continue;
    }
  }

  return null;
}

// ── Status recomputation ──

export function recomputeTaskStatuses(tasks: PlanTask[]): PlanTask[] {
  const byId = new Map(tasks.map((t) => [t.id, t]));
  // Detect missing dependencies and dependency cycles up front so blocked tasks never deadlock.
  const visiting = new Set<string>();
  const visited = new Set<string>();
  const cyclic = new Set<string>();

  const dfs = (id: string, stack: string[]) => {
    if (visited.has(id)) return;
    visiting.add(id);
    stack.push(id);
    const task = byId.get(id);
    if (task) {
      for (const depId of task.dependencies) {
        if (!byId.has(depId)) continue;
        if (visiting.has(depId)) {
          const cycleStart = stack.indexOf(depId);
          for (let i = Math.max(0, cycleStart); i < stack.length; i++) {
            cyclic.add(stack[i]);
          }
          cyclic.add(depId);
        } else if (!visited.has(depId)) {
          dfs(depId, stack);
        }
      }
    }
    stack.pop();
    visiting.delete(id);
    visited.add(id);
  };

  for (const t of tasks) {
    dfs(t.id, []);
  }

  let current = tasks;
  // Iterate to a fixed point so transitive failures (A -> B -> C) propagate in one call.
  for (let pass = 0; pass <= tasks.length; pass++) {
    let changed = false;
    const statusMap = new Map(current.map((t) => [t.id, t.status]));
    const next = current.map((task) => {
      if (task.status !== "pending" && task.status !== "blocked") return task;

      const missingDep = task.dependencies.find((id) => !statusMap.has(id));
      if (missingDep) {
        changed = true;
        return { ...task, status: "failed" as const, error: `Missing dependency: ${missingDep}` };
      }
      if (cyclic.has(task.id)) {
        changed = true;
        return { ...task, status: "failed" as const, error: "Cyclic dependency" };
      }

      const anyDepFailed = task.dependencies.some((id) => statusMap.get(id) === "failed");
      if (anyDepFailed) {
        changed = true;
        return { ...task, status: "failed" as const, error: "Dependency failed" };
      }

      const allDepsDone = task.dependencies.every((id) => statusMap.get(id) === "done");
      const targetStatus = allDepsDone ? ("ready" as const) : ("blocked" as const);
      if (targetStatus !== task.status) {
        changed = true;
        return { ...task, status: targetStatus };
      }
      return task;
    });
    current = next;
    if (!changed) break;
  }

  return current;
}

// ── Context building for downstream tasks ──

export function buildTaskPrompt(task: PlanTask, plan: Plan): string {
  const parts: string[] = [];
  parts.push(`## Overall Goal\n${plan.goal}\n`);

  const deps = task.dependencies
    .map((id) => plan.tasks.find((t) => t.id === id))
    .filter((t): t is PlanTask => t?.status === "done" && !!t.output);

  if (deps.length > 0) {
    parts.push("## Context from Completed Tasks\n");
    for (const dep of deps) {
      const output = dep.output!.length > 4000
        ? dep.output!.slice(0, 4000) + "\n...[truncated]"
        : dep.output!;
      parts.push(`### ${dep.title}\n${output}\n`);
    }
  }

  parts.push(`## Your Task\n**${task.title}**\n\n${task.description}`);

  // Result file instruction
  const rfp = task.resultFilePath;
  if (rfp) {
    parts.push(`\n## Completion\nWhen you have fully completed this task, you MUST create the file \`${rfp}\` with the following JSON content:\n\`\`\`json\n{\n  "status": "done",\n  "summary": "<a concise summary of what you accomplished>"\n}\n\`\`\`\nThis file signals that your task is complete. Do NOT create this file until you are fully done.`);
  }

  return parts.join("\n");
}

// ── Task dispatch (interactive terminal) ──

const INIT_DELAY_MS = 2500;

export async function dispatchTask(
  task: PlanTask,
  plan: Plan,
  createTaskSession: (command: string, name: string) => Promise<string>,
  settings: AgentSettings,
): Promise<{ sessionId: string; resultPath: string }> {
  const rfp = resultFilePath(plan.resultDir, task.id);
  // Temporarily set resultFilePath so buildTaskPrompt can include it
  const taskWithPath = { ...task, resultFilePath: rfp };
  const prompt = buildTaskPrompt(taskWithPath, plan);

  const launchSettings: AgentLaunchSettings = {
    provider:
      task.assignee === "codex"
        ? "codex"
        : task.assignee === "agy"
          ? "agy"
          : "claude-code",
    model: task.model,
    effort: settings.effort,
  };

  // Get the interactive terminal command (no -p, no --output-format)
  const command: string = await invoke("get_agent_terminal_command", {
    provider:
      launchSettings.provider === "codex"
        ? "codex"
        : launchSettings.provider === "agy"
          ? "agy"
          : null,
    extraArgs: buildExtraArgs(launchSettings),
  });

  // Create visible terminal session
  const sessionId = await createTaskSession(command, `Task: ${task.title}`);

  // Wait for the CLI to initialize, then send the prompt
  await sleep(INIT_DELAY_MS);
  await writeSessionInput(sessionId, prompt + "\n", "system");

  return { sessionId, resultPath: rfp };
}

function agyModelSupportsEffort(model: string | undefined): boolean {
  const trimmed = model?.trim().toLowerCase() ?? "";
  if (!trimmed) return false;
  if (trimmed.includes("orchestrator")) return false;
  if (/-(?:low|medium|high|xhigh|max)$/.test(trimmed)) return false;
  return true;
}

function buildExtraArgs(settings: AgentLaunchSettings): string[] {
  const args: string[] = [];
  const model = settings.provider === "codex" ? codexModel(settings.model) : settings.model;
  if (model) {
    args.push("--model", model);
  }
  if (settings.effort && (settings.provider !== "agy" || agyModelSupportsEffort(model))) {
    args.push("--effort", settings.effort);
  }
  return args;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// ── Result file polling ──

export type TaskResultFile = {
  status: "done" | "failed";
  summary: string;
};

/** Try to read a result file. Returns null if it doesn't exist or can't be parsed. */
export async function readTaskResultFile(path: string): Promise<TaskResultFile | null> {
  try {
    const content: string = await invoke("orchestrate_read_file", { path });
    const parsed = JSON.parse(content);
    if (parsed.status === "done" || parsed.status === "failed") {
      return { status: parsed.status, summary: String(parsed.summary ?? "") };
    }
    return null;
  } catch {
    return null;
  }
}

// ── Get ready tasks that can be dispatched ──

export function getDispatchableTasks(plan: Plan): PlanTask[] {
  const runningCount = plan.tasks.filter((t) => t.status === "running").length;
  const available = plan.maxConcurrency - runningCount;
  if (available <= 0) return [];

  return plan.tasks
    .filter((t) => t.status === "ready")
    .slice(0, available);
}

// ── Compute plan status from task statuses ──

export function computePlanStatus(tasks: PlanTask[]): "draft" | "running" | "completed" | "failed" {
  if (tasks.every((t) => t.status === "done")) return "completed";
  if (tasks.some((t) => t.status === "running")) return "running";
  if (tasks.every((t) => t.status === "failed" || t.status === "done")) return "failed";
  if (tasks.some((t) => t.status === "done" || t.status === "ready")) return "running";
  return "draft";
}

// ── Ensure result directory exists ──

export async function ensureResultDir(dir: string): Promise<void> {
  try {
    await invoke("orchestrate_ensure_dir", { path: dir });
  } catch {
    // may already exist
  }
}
