export type ChatAccount = { key: string; email: string; refreshToken: string };

export function parseChatAccounts(json: string): ChatAccount[] {
  if (!json) return [];
  return JSON.parse(json) as ChatAccount[];
}
