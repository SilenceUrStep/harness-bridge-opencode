/**
 * tests/opencode/endpoints/domains.test.ts — 四个薄域（credential/mcp/plugin/asset）离线单测。
 *
 * 域薄（每域 2-7 个函数），合并一个文件测试；HTTP 路径契约以本文件固化。
 */

import { describe, expect, it } from 'vitest';
import { activateCredential, listCredentials } from '../../../src/opencode/endpoints/credential.js';
import {
  connectMcpServer,
  disconnectMcpServer,
  listMcpServers,
} from '../../../src/opencode/endpoints/mcp.js';
import {
  checkPluginUpdates,
  listPlugins,
  updatePlugins,
} from '../../../src/opencode/endpoints/plugin.js';
import {
  agentExists,
  getAgent,
  getSkillFile,
  listAgents,
  listCommands,
  listSkills,
} from '../../../src/opencode/endpoints/asset.js';
import { EndpointShapeError } from '../../../src/opencode/endpoints/shared.js';
import { captureClient } from '../../helpers/mock-client.js';

describe('opencode/endpoints/credential — 凭证域', () => {
  it('listCredentials：GET /api/credential', async () => {
    const { client, calls } = captureClient(() => [{ id: 'c1', provider: 'tencenttokenplan' }]);
    const credentials = await listCredentials(client);
    expect(credentials.map((credential) => credential.id)).toEqual(['c1']);
    expect(calls[0]?.url).toBe('http://127.0.0.1:4096/api/credential');
  });

  it('activateCredential：POST /api/credential/{id}/activate（switch）+ 编码', async () => {
    const { client, calls } = captureClient(() => ({ ok: true }));
    await activateCredential(client, 'cred/1');
    expect(calls[0]?.method).toBe('POST');
    expect(calls[0]?.url).toBe('http://127.0.0.1:4096/api/credential/cred%2F1/activate');
  });

  it('listCredentials：形状漂移显性报错', async () => {
    const { client } = captureClient(() => 'not-a-list');
    await expect(listCredentials(client)).rejects.toBeInstanceOf(EndpointShapeError);
  });
});

describe('opencode/endpoints/mcp — MCP 域', () => {
  it('listMcpServers：数组形态归一化（name 候选 name/server/id）', async () => {
    const { client, calls } = captureClient(() => [
      { name: 'kb-jarvis', status: 'connected' },
      { server: 'search', status: 'idle' },
    ]);
    const servers = await listMcpServers(client);
    expect(servers.map((server) => server.name)).toEqual(['kb-jarvis', 'search']);
    expect(calls[0]?.url).toBe('http://127.0.0.1:4096/api/mcp');
  });

  it('listMcpServers：字典形态 {名: 状态} 归一化', async () => {
    const { client } = captureClient(() => ({ 'kb-jarvis': { status: 'connected' }, 'search': null }));
    const servers = await listMcpServers(client);
    expect(servers.map((server) => server.name)).toEqual(['kb-jarvis', 'search']);
    expect(servers[0]?.raw).toEqual({ status: 'connected' });
  });

  it('listMcpServers：无名字项显性报错', async () => {
    const { client } = captureClient(() => [{ status: 'connected' }]);
    await expect(listMcpServers(client)).rejects.toBeInstanceOf(EndpointShapeError);
  });

  it('connectMcpServer：PUT /api/experimental/mcp/{server}（experimental 标注）', async () => {
    const { client, calls } = captureClient(() => ({ ok: true }));
    const result = await connectMcpServer(client, 'kb-jarvis', { url: 'http://x' });
    expect(calls[0]?.method).toBe('PUT');
    expect(calls[0]?.url).toBe('http://127.0.0.1:4096/api/experimental/mcp/kb-jarvis');
    expect(calls[0]?.body).toEqual({ url: 'http://x' });
    expect(result.experimental).toBe(true);
    expect(result.endpoint).toBe('PUT /api/experimental/mcp/{server}');
  });

  it('connectMcpServer：无 config 默认空对象 body', async () => {
    const { client, calls } = captureClient(() => ({}));
    await connectMcpServer(client, 'srv');
    expect(calls[0]?.body).toEqual({});
  });

  it('disconnectMcpServer：DELETE /api/experimental/mcp/{server}', async () => {
    const { client, calls } = captureClient(() => ({ ok: true }));
    const result = await disconnectMcpServer(client, 'kb-jarvis');
    expect(calls[0]?.method).toBe('DELETE');
    expect(result.experimental).toBe(true);
  });
});

describe('opencode/endpoints/plugin — 插件域', () => {
  it('listPlugins：GET /api/plugin + name 候选链（name/id/plugin）', async () => {
    const { client, calls } = captureClient(() => [
      { name: 'opencode-foo' },
      { plugin: 'bar' },
    ]);
    const plugins = await listPlugins(client);
    expect(plugins.map((plugin) => plugin.name)).toEqual(['opencode-foo', 'bar']);
    expect(calls[0]?.url).toBe('http://127.0.0.1:4096/api/plugin');
  });

  it('checkPluginUpdates：POST /api/plugin/check', async () => {
    const { client, calls } = captureClient(() => ({ updates: [] }));
    await checkPluginUpdates(client);
    expect(calls[0]?.method).toBe('POST');
    expect(calls[0]?.url).toBe('http://127.0.0.1:4096/api/plugin/check');
  });

  it('updatePlugins：POST /api/plugin/update（坑防御 #2：更新后须 bin 校验）', async () => {
    const withInput = captureClient(() => ({ ok: true }));
    await updatePlugins(withInput.client, { plugins: ['foo'] });
    expect(withInput.calls[0]?.url).toBe('http://127.0.0.1:4096/api/plugin/update');
    expect(withInput.calls[0]?.body).toEqual({ plugins: ['foo'] });

    const withoutInput = captureClient(() => ({}));
    await updatePlugins(withoutInput.client);
    expect(withoutInput.calls[0]?.body).toEqual({});
  });
});

describe('opencode/endpoints/asset — 资产域（只读）', () => {
  it('listAgents：GET /api/agent', async () => {
    const { client, calls } = captureClient(() => [{ name: 'coder', mode: 'subagent' }]);
    const agents = await listAgents(client);
    expect(agents.map((agent) => agent.name)).toEqual(['coder']);
    expect(calls[0]?.url).toBe('http://127.0.0.1:4096/api/agent');
  });

  it('agentExists：存在/不存在（P0-1 延期项：标签 agent 引用校验挂点）', async () => {
    const hit = captureClient(() => [{ name: 'coder' }, { name: 'tester' }]);
    await expect(agentExists(hit.client, 'coder')).resolves.toBe(true);
    const miss = captureClient(() => [{ name: 'coder' }]);
    await expect(agentExists(miss.client, 'no-such')).resolves.toBe(false);
  });

  it('getAgent：GET /api/agent/{id} + 编码', async () => {
    const { client, calls } = captureClient(() => ({ name: 'coder' }));
    await getAgent(client, 'coder/x');
    expect(calls[0]?.url).toBe('http://127.0.0.1:4096/api/agent/coder%2Fx');
  });

  it('listCommands / listSkills：GET 路径', async () => {
    const commands = captureClient(() => [{ name: 'deploy' }]);
    await listCommands(commands.client);
    expect(commands.calls[0]?.url).toBe('http://127.0.0.1:4096/api/command');

    const skills = captureClient(() => [{ id: 'harness-discipline' }]);
    await listSkills(skills.client);
    expect(skills.calls[0]?.url).toBe('http://127.0.0.1:4096/api/skill');
    expect((await listSkills(skills.client))[0]?.name).toBe('harness-discipline');
  });

  it('getSkillFile：experimental 路径 + 标注', async () => {
    const { client, calls } = captureClient(() => ('# skill body'));
    const result = await getSkillFile(client, 'harness-discipline', 'SKILL.md');
    expect(calls[0]?.url).toBe(
      'http://127.0.0.1:4096/api/experimental/skill/harness-discipline/file/SKILL.md',
    );
    expect(result.experimental).toBe(true);
  });

  it('agent 清单项缺名字 → EndpointShapeError', async () => {
    const { client } = captureClient(() => [{ mode: 'subagent' }]);
    await expect(listAgents(client)).rejects.toBeInstanceOf(EndpointShapeError);
  });
});
