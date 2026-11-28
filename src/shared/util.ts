export function randomId(): string {
  const cryptoObj = globalThis.crypto as Crypto | undefined;
  if (cryptoObj?.randomUUID) return cryptoObj.randomUUID();
  return `id${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`;
}

export function clone<T>(value: T): T {
  return structuredClone(value);
}