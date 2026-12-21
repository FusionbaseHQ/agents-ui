import { Prism, type EnvConfig, type PrismLib } from "prism-react-renderer";

export type Fence = { language: string; code: string };
export type Highlighted = Fence & { prism: PrismLib };
export type Request = Fence & { id: number };
export type Reply = { id: number; keep: number; tail: string };
export type Tokens = EnvConfig["tokens"];

// Match Highlight's public Prism input, including grammar hooks. Both
// threads parse the same initial text so the first reply needs no transfer.
export function tokenize({ code, language }: Fence): Tokens {
  const grammar = Prism.languages[language];
  const env: EnvConfig = { code, language, grammar, tokens: [] };
  Prism.hooks.run("before-tokenize", env);
  env.tokens = Prism.tokenize(code, grammar);
  Prism.hooks.run("after-tokenize", env);
  return env.tokens;
}

// Use the renderer's existing normalization, theme and escaping. The hooks
// have already run in tokenize. Never mutate the shared Prism instance.
export function highlighted({ language, code }: Fence, tokens: Tokens): Highlighted {
  return {
    language, code,
    prism: { ...Prism, hooks: { ...Prism.hooks, run() {} }, tokenize: () => tokens },
  };
}
