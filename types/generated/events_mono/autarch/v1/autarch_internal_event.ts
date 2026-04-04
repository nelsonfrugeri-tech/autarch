export default {};
export const ClaudeCodeInternalEvent = {
  toJSON(obj: any) { return JSON.stringify(obj || {}); },
  fromJSON(str: string) { try { return JSON.parse(str); } catch { return {}; } },
} as any;
