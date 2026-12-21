export class BridgeError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'BridgeError';
    this.code = code;
  }
}

export function requireValue(condition, code, message) {
  if (!condition) throw new BridgeError(code, message);
}
