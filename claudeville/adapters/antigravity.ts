/**
 * Antigravity adapter
 * Data source: ~/.gemini/antigravity/brain/<conversationId>/.system_generated/logs/transcript.jsonl
 */
import fs from 'fs';
import os from 'os';
import path from 'path';

import type {
  AdapterDetailResult,
  AdapterSessionsResult,
  AgentAdapter,
  AgentSessionSummary,
  WatchPath,
} from '../../shared/types.js';
import { debugAdapterError, readJsonlEntries } from './jsonl-utils.js';
import type { Dirent } from './scan-utils.js';
import {
  degradedWarnings,
  detailFailed,
  detailOk,
  emptyDetail,
  sourceDetail,
} from './sources.js';

const ANTIGRAVITY_DIR = process.env.ANTIGRAVITY_DIR
  || path.join(os.homedir(), '.gemini', 'antigravity');
const BRAIN_DIR = path.join(ANTIGRAVITY_DIR, 'brain');

function stripUserRequestTags(text: string): string {
  const match = text.match(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/);
  const cleaned = match ? match[1] : text;
  return cleaned.replace(/\s+/g, ' ').trim();
}

function summarizeArgs(args: unknown): string | null {
  if (!args || typeof args !== 'object') return null;
  const rec = args as Record<string, unknown>;
  const candidate = rec.CommandLine || rec.Path || rec.focus || rec.query || rec.Prompt;
  if (typeof candidate === 'string' && candidate.trim()) {
    return candidate.replace(/^"|"$/g, '').trim().substring(0, 60);
  }
  try {
    return JSON.stringify(args).substring(0, 60);
  } catch {
    return null;
  }
}

function parseTimestamp(value: unknown): number {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string') {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return 0;
}

async function parseTranscriptSummary(filePath: string) {
  const entries = await readJsonlEntries(filePath, { from: 'end', count: 200, scope: 'antigravity' });
  let model: string | null = null;
  let lastTool: string | null = null;
  let lastToolInput: string | null = null;
  let lastMessage: string | null = null;

  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i];
    if (!entry || typeof entry !== 'object') continue;

    if (entry.type === 'PLANNER_RESPONSE') {
      if (!model && typeof entry.model === 'string' && entry.model.trim()) {
        model = entry.model.trim();
      }
      if (!lastTool && Array.isArray(entry.tool_calls) && entry.tool_calls.length > 0) {
        const lastCall = entry.tool_calls[entry.tool_calls.length - 1];
        if (lastCall && typeof lastCall.name === 'string') {
          lastTool = lastCall.name;
          lastToolInput = summarizeArgs(lastCall.args);
        }
      }
      if (!lastMessage) {
        const raw = typeof entry.response === 'string'
          ? entry.response
          : (typeof entry.content === 'string' ? entry.content : null);
        if (raw && raw.trim()) {
          lastMessage = raw.replace(/\s+/g, ' ').trim().substring(0, 100);
        }
      }
    } else if (!lastMessage && entry.type === 'USER_INPUT' && typeof entry.content === 'string') {
      const cleaned = stripUserRequestTags(entry.content);
      if (cleaned) lastMessage = cleaned.substring(0, 100);
    }

    if (model && lastTool && lastMessage) break;
  }

  return { model, lastTool, lastToolInput, lastMessage };
}

export class AntigravityAdapter implements AgentAdapter {
  get name() { return 'Antigravity'; }
  get provider() { return 'antigravity'; }
  get homeDir() { return ANTIGRAVITY_DIR; }

  isAvailable() {
    return fs.existsSync(BRAIN_DIR);
  }

  async getActiveSessions(activeThresholdMs: number): Promise<AdapterSessionsResult> {
    if (!fs.existsSync(BRAIN_DIR)) return { ok: true, sessions: [], warnings: [] };

    let convDirs: Dirent[] = [];
    try {
      convDirs = (await fs.promises.readdir(BRAIN_DIR, { withFileTypes: true }))
        .filter((d: Dirent) => d.isDirectory() && !d.name.startsWith('.'));
    } catch (err) {
      debugAdapterError('antigravity', 'getActiveSessions readdir brain', err, BRAIN_DIR);
      return {
        ok: false,
        error: {
          code: 'root-unreadable',
          message: sourceDetail('brain directory could not be listed', BRAIN_DIR),
        },
      };
    }

    const now = Date.now();
    let filesUnstattable = 0;

    const results = await Promise.all(convDirs.map(async (convDir: Dirent): Promise<AgentSessionSummary | null> => {
      const transcriptPath = path.join(BRAIN_DIR, convDir.name, '.system_generated', 'logs', 'transcript.jsonl');
      if (!fs.existsSync(transcriptPath)) return null;

      let stat: fs.Stats;
      try {
        stat = await fs.promises.stat(transcriptPath);
      } catch (err) {
        debugAdapterError('antigravity', 'getActiveSessions stat transcript', err, transcriptPath);
        filesUnstattable += 1;
        return null;
      }

      if (now - stat.mtimeMs > activeThresholdMs) return null;

      const summary = await parseTranscriptSummary(transcriptPath);
      return {
        sessionId: `antigravity-${convDir.name}`,
        provider: 'antigravity',
        agentId: convDir.name,
        agentType: 'main',
        model: summary.model || 'antigravity',
        status: 'active',
        lastActivity: stat.mtimeMs,
        project: `antigravity:${convDir.name.substring(0, 8)}`,
        filePath: transcriptPath,
        lastMessage: summary.lastMessage,
        lastTool: summary.lastTool,
        lastToolInput: summary.lastToolInput,
      };
    }));

    const sessions = results
      .filter((s): s is AgentSessionSummary => s !== null)
      .sort((a, b) => b.lastActivity - a.lastActivity);

    const warnings = degradedWarnings(filesUnstattable, 'store-unreadable', 'transcript file(s) could not be stat-ed');

    return { ok: true, sessions, warnings };
  }

  async getSessionDetail(sessionId: string, _project: string | null, filePath: string | null = null): Promise<AdapterDetailResult> {
    const convId = sessionId.startsWith('antigravity-')
      ? sessionId.slice('antigravity-'.length)
      : sessionId;
    const targetPath = filePath || path.join(BRAIN_DIR, convId, '.system_generated', 'logs', 'transcript.jsonl');

    if (!fs.existsSync(targetPath)) {
      return detailOk(emptyDetail());
    }

    let entries: any[];
    try {
      entries = await readJsonlEntries(targetPath, { from: 'end', count: 500, scope: 'antigravity' });
    } catch (err) {
      debugAdapterError('antigravity', 'getSessionDetail read', err, targetPath);
      return detailFailed('store-unreadable', sourceDetail('transcript could not be read', targetPath));
    }

    const toolHistory: Array<{ tool: string; detail: string; ts: number }> = [];
    const messages: Array<{ role: 'user' | 'assistant'; text: string; ts: number }> = [];
    let totalInput = 0;
    let totalOutput = 0;
    let totalCacheRead = 0;
    let hasTokens = false;

    for (const entry of entries) {
      if (!entry || typeof entry !== 'object') continue;
      const ts = parseTimestamp(entry.created_at);

      if (entry.type === 'USER_INPUT' && typeof entry.content === 'string') {
        const text = stripUserRequestTags(entry.content);
        if (text) {
          messages.push({ role: 'user', text: text.substring(0, 200), ts });
        }
      } else if (entry.type === 'PLANNER_RESPONSE') {
        const inTok = Number(entry.input_tokens || 0);
        const outTok = Number(entry.output_tokens || 0);
        const cacheRead = Number(entry.cache_read_tokens || 0);
        if (inTok > 0 || outTok > 0 || cacheRead > 0) {
          totalInput += inTok;
          totalOutput += outTok;
          totalCacheRead += cacheRead;
          hasTokens = true;
        }

        if (Array.isArray(entry.tool_calls)) {
          for (const tc of entry.tool_calls) {
            if (tc && typeof tc.name === 'string') {
              toolHistory.push({
                tool: tc.name,
                detail: summarizeArgs(tc.args) || '',
                ts,
              });
            }
          }
        }

        const raw = typeof entry.response === 'string'
          ? entry.response
          : (typeof entry.content === 'string' ? entry.content : null);
        if (raw && raw.trim()) {
          messages.push({
            role: 'assistant',
            text: raw.replace(/\s+/g, ' ').trim().substring(0, 200),
            ts,
          });
        }
      }
    }

    return detailOk({
      toolHistory: toolHistory.slice(-20),
      messages: messages.slice(-10),
      tokenUsage: hasTokens
        ? {
            input: totalInput,
            output: totalOutput,
            ...(totalCacheRead > 0 ? { cacheRead: totalCacheRead } : {}),
          }
        : null,
      sessionId,
    });
  }

  getWatchPaths(): WatchPath[] {
    if (!fs.existsSync(BRAIN_DIR)) return [];
    return [{ type: 'directory', path: BRAIN_DIR, filter: '.jsonl', recursive: true }];
  }
}
