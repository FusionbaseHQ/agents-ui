/** Length of the code the iPhone shows during an SSH key transfer. */
export const CODE_LENGTH = 10;

/**
 * Characters the iPhone can show (Crockford base32), plus I, L and O, which
 * the Mac reads as 1, 1 and 0. Anything else (dashes, spaces, U) is ignored.
 */
const ALLOWED = /^[0-9A-TV-Z]$/;

export function emptyCode(): string[] {
  return Array.from({ length: CODE_LENGTH }, () => "");
}

/** Uppercases and keeps only characters that can be part of the code. */
export function codeCharacters(input: string): string[] {
  return Array.from(input.toUpperCase()).filter((character) => ALLOWED.test(character));
}

/**
 * Writes typed or pasted characters into the boxes starting at `index`.
 * Returns the updated boxes and the box that should receive focus next.
 */
export function fillCode(boxes: readonly string[], index: number, input: string): { boxes: string[]; focus: number } {
  const next = [...boxes];
  let position = index;
  for (const character of codeCharacters(input)) {
    if (position >= CODE_LENGTH) break;
    next[position] = character;
    position += 1;
  }
  return { boxes: next, focus: Math.min(position, CODE_LENGTH - 1) };
}

export function isCodeComplete(boxes: readonly string[]): boolean {
  return boxes.length === CODE_LENGTH && boxes.every((character) => character.length === 1);
}
