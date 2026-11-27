import { readFile, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { query, type SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import type { PlanUsage, UsageWindow } from './protocol.ts';

const CONFIG = join(homedir(), '.claude.json');
const POLL_MS = 5000;
const MIN_REFRESH_MS = 2 * 60 * 1000;

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

const toWindow = (v: unknown): UsageWindow | null => {
  if (!isRecord(v) || typeof v['utilization'] !== 'number') return null;
  return { percent: v['utilization'], resetsAt: typeof v['resets_at'] === 'string' ? v['resets_at'] : null };
};

const fromLimits = (limits: unknown, fetchedAt: number, source: PlanUsage['source']): PlanUsage | null => {
  if (!isRecord(limits)) return null;
  return {
    fiveHour: toWindow(limits['five_hour']),
    sevenDay: toWindow(limits['seven_day']),
    sevenDayOpus: toWindow(limits['seven_day_opus']),
    sevenDaySonnet: toWindow(limits['seven_day_sonnet']),
    fetchedAt,
    source,
  };
};

/** CLI が ~/.claude.json に保存しているプラン使用率のキャッシュ (非公開フォーマットのため防御的に読む) */
const readCache = async (): Promise<PlanUsage | null> => {
  const j: unknown = JSON.parse(await readFile(CONFIG, 'utf8'));
  if (!isRecord(j) || !isRecord(j['cachedUsageUtilization'])) return null;
  const c = j['cachedUsageUtilization'];
  return fromLimits(c['utilization'], typeof c['fetchedAtMs'] === 'number' ? c['fetchedAtMs'] : 0, 'cache');
};

export const createUsageWatcher = (deps: {
  claudePath: string;
  env: Readonly<Record<string, string>>;
  onChange: (u: PlanUsage) => void;
  log: { warn: (o: object, m: string) => void };
}) => {
  let current: PlanUsage | null = null;
  let lastMtime = 0;
  let lastRefresh = 0;
  let refreshing: Promise<void> | null = null;

  const set = (u: PlanUsage | null): void => {
    if (u === null) return;
    // 新しい方だけ採用 (キャッシュより API で取り直した値の方が新しいことがある)
    if (current !== null && u.fetchedAt < current.fetchedAt) return;
    const changed = JSON.stringify(u) !== JSON.stringify(current);
    current = u;
    if (changed) deps.onChange(u);
  };

  const poll = async (): Promise<void> => {
    const st = await stat(CONFIG).catch(() => null);
    if (st === null || st.mtimeMs === lastMtime) return;
    lastMtime = st.mtimeMs;
    set(await readCache());
  };
  const timer = setInterval(() => {
    poll().catch((e: unknown) => deps.log.warn({ err: e instanceof Error ? e.message : String(e) }, 'usage cache read failed'));
  }, POLL_MS);
  void poll().catch(() => undefined);

  /** SDK の実験的 API で最新値を取り直す (モデルは呼ばない)。失敗時はキャッシュのまま */
  const refresh = async (): Promise<void> => {
    if (Date.now() - lastRefresh < MIN_REFRESH_MS) return;
    if (refreshing !== null) return refreshing;
    lastRefresh = Date.now();
    refreshing = (async () => {
      const never: AsyncIterable<SDKUserMessage> = {
        async *[Symbol.asyncIterator]() {
          await new Promise<never>(() => undefined);
        },
      };
      const q = query({ prompt: never, options: { cwd: homedir(), pathToClaudeCodeExecutable: deps.claudePath, env: { ...deps.env }, settingSources: ['user'] } });
      try {
        const r = await q.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET({ skipBehaviors: true });
        if (r?.rate_limits_available === true) set(fromLimits(r.rate_limits, Date.now(), 'live'));
      } catch (e) {
        deps.log.warn({ err: e instanceof Error ? e.message : String(e) }, 'usage refresh failed (using cache)');
      } finally {
        q.close();
        refreshing = null;
      }
    })();
    return refreshing;
  };

  return {
    current: (): PlanUsage | null => current,
    refresh,
    close: () => clearInterval(timer),
  };
};
