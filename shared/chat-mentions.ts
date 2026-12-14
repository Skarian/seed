const chatMentionPattern = /\[([^\]]+)\]\(asset:([^)]+)\)/g;
export function displayMentions(text: string) {
  return text.replace(/\[(?:image|Picture )([1-9][0-9]*)\](?=\(asset:[^)]+\))/g, '[Image $1]');
}
export function chatMentions(text: string) {
  return [...text.matchAll(chatMentionPattern)].map(([token, label = '', asset_id = '']) => ({
    token,
    label,
    asset_id,
  }));
}
