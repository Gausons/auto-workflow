import type { GroupChatParticipant } from './groupChatTypes.js';

// Match literal room names (including spaces) without treating emails, paths or
// longer handles as task requests. Prefer the longest complete name at each @.
const separator = /[\s，。！？、：；,!?;:]/u;
export function isMentionStart(text: string, index: number) {
  return index >= 0 && text[index] === '@' && (index === 0 || separator.test(text[index - 1]));
}

function parse(message: string, participants: GroupChatParticipant[]) {
  const names = [...participants].sort((a, b) => b.name.length - a.name.length);
  const mentioned = new Set<GroupChatParticipant>();
  let task = '', cursor = 0;
  for (let at = message.indexOf('@'); at !== -1; at = message.indexOf('@', at + 1)) {
    if (!isMentionStart(message, at)) continue;
    const match = names.find(({ name }) => {
      const end = at + 1 + name.length;
      return message.startsWith(name, at + 1) && (end === message.length || separator.test(message[end]));
    });
    if (!match) continue;
    mentioned.add(match);
    task += message.slice(cursor, at);
    at += match.name.length;
    cursor = at + 1;
  }
  return { mentioned: [...mentioned], task: task + message.slice(cursor) };
}

export function mentionedParticipants(message: string, participants: GroupChatParticipant[]) {
  return parse(message, participants).mentioned;
}

export function hasTaskText(message: string, participants: GroupChatParticipant[]) {
  return parse(message, participants).task.split(separator).some(Boolean);
}
