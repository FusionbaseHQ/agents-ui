export const DEFAULT_CODEX_MODEL = "gpt-6.2-sol";

export const CODEX_MODELS = [
  { value: "gpt-6.3-atra", label: "GPT-6.3 Atra" },
  { value: DEFAULT_CODEX_MODEL, label: "GPT-6.2 Sol" },
  { value: "gpt-6.2-astra", label: "GPT-6.2 Astra" },
  { value: "gpt-6.1-sol", label: "GPT-6.1 Sol" },
  { value: "gpt-6-astra", label: "GPT-6 Astra" },
  { value: "gpt-6-luna", label: "GPT-6 Luna" },
];

export function codexModel(model?: string): string {
  return model?.trim() || DEFAULT_CODEX_MODEL;
}
