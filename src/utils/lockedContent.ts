// Match the native v1 envelope (base64 nonce, ciphertext and tag). A plain
// template that only mentions the prefix must not lock the entire profile.
export function hasLockedContent(item: { content: string }): boolean {
  const value = item.content.trimStart();
  if (!value.startsWith("enc:v1:")) return false;
  const encoded = value.slice(7);
  if (encoded.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) return false;
  try {
    return atob(encoded).length >= 28;
  } catch {
    return false;
  }
}

export function unlockContent<T extends { id: string; content: string }>(current: T[], fresh: T[]): T[] {
  const values = new Map(fresh.map((item) => [item.id, item]));
  return current.map((item) => {
    if (!hasLockedContent(item)) return item;
    const unlocked = values.get(item.id);
    if (!unlocked || hasLockedContent(unlocked)) {
      throw new Error("Cannot unlock all saved items. Check Keychain access and retry.");
    }
    return { ...item, content: unlocked.content };
  });
}
