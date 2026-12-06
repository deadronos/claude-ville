import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

describe('AntigravityAdapter', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'antigravity-adapter-test-'));
    vi.resetModules();
    process.env.ANTIGRAVITY_DIR = tmpDir;
  });

  afterEach(() => {
    delete process.env.ANTIGRAVITY_DIR;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('discovers active conversations and extracts model, tools, messages, and tokens', async () => {
    const convId = '11111111-2222-3333-4444-555555555555';
    const logsDir = path.join(tmpDir, 'brain', convId, '.system_generated', 'logs');
    fs.mkdirSync(logsDir, { recursive: true });
    const transcriptPath = path.join(logsDir, 'transcript.jsonl');

    const lines = [
      JSON.stringify({
        step_index: 0,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        status: 'DONE',
        created_at: '2026-12-06T14:50:21Z',
        content: '<USER_REQUEST>\nfix the adapters\n</USER_REQUEST>',
      }),
      JSON.stringify({
        step_index: 1,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-06T14:50:22Z',
        model: 'gemini-4-neon-low',
        input_tokens: 1200,
        cache_read_tokens: 300,
        output_tokens: 150,
        tool_calls: [{ name: 'run_command', args: { CommandLine: 'npm test' } }],
        response: 'All tests are passing now.',
      }),
    ];
    fs.writeFileSync(transcriptPath, `${lines.join('\n')}\n`, 'utf-8');

    const { AntigravityAdapter } = await import('./antigravity.js');
    const adapter = new AntigravityAdapter();

    expect(adapter.isAvailable()).toBe(true);
    expect(adapter.provider).toBe('antigravity');

    const res = await adapter.getActiveSessions(60_000);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.sessions).toHaveLength(1);
    expect(res.sessions[0].sessionId).toBe(`antigravity-${convId}`);
    expect(res.sessions[0].model).toBe('gemini-4-neon-low');
    expect(res.sessions[0].lastTool).toBe('run_command');
    expect(res.sessions[0].lastToolInput).toBe('npm test');
    expect(res.sessions[0].lastMessage).toBe('All tests are passing now.');

    const detailRes = await adapter.getSessionDetail(
      res.sessions[0].sessionId,
      res.sessions[0].project ?? null,
      res.sessions[0].filePath ?? null,
    );
    expect(detailRes.ok).toBe(true);
    if (!detailRes.ok) return;
    expect(detailRes.detail.messages).toHaveLength(2);
    expect(detailRes.detail.messages[0]).toMatchObject({ role: 'user', text: 'fix the adapters' });
    expect(detailRes.detail.messages[1]).toMatchObject({ role: 'assistant', text: 'All tests are passing now.' });
    expect(detailRes.detail.toolHistory).toHaveLength(1);
    expect(detailRes.detail.toolHistory[0]).toMatchObject({ tool: 'run_command', detail: 'npm test' });
    expect(detailRes.detail.tokenUsage).toEqual({
      input: 1200,
      output: 150,
      cacheRead: 300,
    });
  });

  it('returns empty list when brain directory does not exist', async () => {
    const { AntigravityAdapter } = await import('./antigravity.js');
    const adapter = new AntigravityAdapter();
    expect(adapter.isAvailable()).toBe(false);
    const res = await adapter.getActiveSessions(60_000);
    expect(res).toEqual({ ok: true, sessions: [], warnings: [] });
  });
});
