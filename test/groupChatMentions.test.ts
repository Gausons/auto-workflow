import assert from 'node:assert/strict';
import test from 'node:test';
import { hasTaskText, mentionedParticipants } from '../shared/groupChatMentions.js';

const participants = ['Agent', 'Agent 1', '开发', 'C++', 'Codex'].map(name => ({
  id: name, name, agent: 'codex', deviceId: 'local', projectId: 'p', cwd: '/repo', responsibility: ''
}));

test('chat mentions use literal full names, prefer the longest match and keep first occurrence order', () => {
  const message = '@Agent 1，@开发、@C++：检查测试\n@Agent 1 @Agent 补充用例';
  assert.deepEqual(mentionedParticipants(message, participants).map(item => item.name), ['Agent 1', '开发', 'C++', 'Agent']);
  assert.equal(hasTaskText(message, participants), true);
  assert.equal(hasTaskText(' @开发，@Agent 1\n@C++！', participants), false);
});

test('chat does not dispatch on emails, package scopes, unknown names or partial handles', () => {
  for (const message of ['me@Codex.com', 'name@Agent', '@Agent/plugin', '@Agent2', '@开发者', '@codex 检查', '@未加入', '@@Agent']) {
    assert.deepEqual(mentionedParticipants(message, participants), [], message);
  }
});
