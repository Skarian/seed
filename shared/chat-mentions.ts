const chatMentionPattern = /\[([^\]]+)\]\(asset:([^)]+)\)/g;
export function chatMentions(text: string) {
  return [...text.matchAll(chatMentionPattern)].map(([token, label = '', asset_id = '']) => ({
    token,
    label,
    asset_id,
  }));
}
