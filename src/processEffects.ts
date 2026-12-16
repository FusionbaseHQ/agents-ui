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

function normalizeCommandToken(token: string): string {
  const base = token.trim().split(/[\\/]/).pop() ?? token.trim();
  return base.toLowerCase().replace(/\.exe$/, "");
}

const SHELL_COMMAND_WRAPPERS = new Set(["env", "exec", "command", "nohup", "time"]);

function firstToken(commandLine: string): string | null {
  const trimmed = commandLine.trim();
  if (!trimmed) return null;
  const parts = trimmed.split(/\s+/);
  let i = 0;
  while (i < parts.length) {
    const raw = parts[i];
    // Skip leading shell env assignments like FOO=bar
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(raw)) {
      i += 1;
      continue;
    }
    const norm = normalizeCommandToken(raw);
    if (SHELL_COMMAND_WRAPPERS.has(norm)) {
      i += 1;
      // Skip wrapper flags like `env -u FOO` or `command -p`
      while (i < parts.length && parts[i].startsWith("-")) {
        i += 1;
      }
      continue;
    }
    return norm;
  }
  return normalizeCommandToken(parts[0]);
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
