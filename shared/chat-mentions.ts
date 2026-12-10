const chatMentionPattern = /\[([^\]]+)\]\(asset:([^)]+)\)/g;
export function chatMentions(text: string) {
  return [...text.matchAll(chatMentionPattern)].map((match) => ({
    token: match[0],
    label: match[1]!,
    asset_id: match[2]!,
  }));
}
