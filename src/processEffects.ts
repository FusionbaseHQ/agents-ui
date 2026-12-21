const claudeIcon = "/agent-icons/claude-code-icon.png";
const codexIcon = "/agent-icons/openai-codex-icon.png";
const agyIcon = "/agent-icons/antigravity-icon.png";

export type ProcessEffect = {
  id: string;
  label: string;
  matchCommands: string[];
  idleAfterMs?: number;
  iconSrc?: string;
};

export const PROCESS_EFFECTS: ProcessEffect[] = [
  { id: "codex", label: "codex", matchCommands: ["codex"], idleAfterMs: 2000, iconSrc: codexIcon },
  { id: "claude", label: "claude", matchCommands: ["claude"], idleAfterMs: 2000, iconSrc: claudeIcon },
  {
    id: "agy",
    label: "agy",
    matchCommands: ["agy", "antigravity", "antigravity-cli"],
    idleAfterMs: 2000,
    iconSrc: agyIcon,
  },
];

// Most lines of a pasted script contain no agent name. Avoid tokenizing
// every line, but still check the actual executable for candidate matches.
const AGENT_NAME = new RegExp(PROCESS_EFFECTS.flatMap(effect => effect.matchCommands)
  .map(name => name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|"), "i");

export function startsAgent(line: string): boolean {
  return AGENT_NAME.test(line) && detectProcessEffect({ command: line }) !== null;
}

function normalizeCommandToken(token: string): string {
  const text = token.trim();
  const base = text.slice(1 + Math.max(text.lastIndexOf("/"), text.lastIndexOf("\\")));
  return base.toLowerCase().replace(/\.exe$/, "");
}

const SHELL_COMMAND_WRAPPERS = new Set(["env", "exec", "command", "nohup", "time"]);

function firstToken(commandLine: string): string | null {
  // The prompt following the command can be megabytes. Read only the
  // leading assignments and wrappers required to find the executable.
  const words = /\S+/g;
  const first = words.exec(commandLine)?.[0];
  if (!first) return null;
  let raw: string | undefined = first;
  while (raw) {
    // Skip leading shell env assignments like FOO=bar
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(raw)) {
      raw = words.exec(commandLine)?.[0];
      continue;
    }
    const norm = normalizeCommandToken(raw);
    if (SHELL_COMMAND_WRAPPERS.has(norm)) {
      // Skip wrapper flags like `env -u FOO` or `command -p`
      do { raw = words.exec(commandLine)?.[0]; } while (raw?.startsWith("-"));
      continue;
    }
    return norm;
  }
  return normalizeCommandToken(first);
}

export function commandTagFromCommandLine(commandLine: string | null | undefined): string | null {
  if (!commandLine) return null;
  return firstToken(commandLine);
}

export function detectProcessEffect(input: {
  command?: string | null;
  name?: string | null;
}): ProcessEffect | null {
  const cmd = input.command ? firstToken(input.command) : null;
  const name = input.name ? normalizeCommandToken(input.name) : null;

  if (!cmd && !name) return null;

  for (const effect of PROCESS_EFFECTS) {
    const matches =
      (cmd && effect.matchCommands.includes(cmd)) ||
      (name && effect.matchCommands.includes(name));
    if (matches) return effect;
  }
  return null;
}

export function getProcessEffectById(id: string | null | undefined): ProcessEffect | null {
  if (!id) return null;
  return PROCESS_EFFECTS.find((e) => e.id === id) ?? null;
}
