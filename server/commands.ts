import { query, type SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';

import type { CommandInfo, ModelOption } from './protocol.ts';

export type CliMeta = { commands: CommandInfo[]; models: ModelOption[] };

const TTL_MS = 5 * 60 * 1000;

/**
 * 作業ディレクトリで使えるスラッシュコマンドとモデル (スキル・組み込み・プラグイン) を CLI 自身から取得する。
 * 初期化だけ行いプロンプトは送らないので API は呼ばれない。結果は cwd ごとに5分キャッシュ。
 */
export const createCommandLister = (deps: { claudePath: string; env: Readonly<Record<string, string>> }) => {
  const cache = new Map<string, { at: number; items: Promise<CliMeta> }>();

  const fetchCommands = async (cwd: string): Promise<CliMeta> => {
    const never: AsyncIterable<SDKUserMessage> = {
      async *[Symbol.asyncIterator]() {
        await new Promise<never>(() => undefined);
      },
    };
    const q = query({
      prompt: never,
      options: { cwd, pathToClaudeCodeExecutable: deps.claudePath, env: { ...deps.env }, settingSources: ['user', 'project', 'local'] },
    });
    try {
      const [cmds, models] = await Promise.all([q.supportedCommands(), q.supportedModels()]);
      return {
        commands: cmds
          .filter((c) => !c.name.startsWith('_'))
          .map((c) => ({ name: c.name, description: c.description ?? '', argumentHint: c.argumentHint ?? '' }))
          .sort((a, b) => a.name.localeCompare(b.name)),
        models: models.map((m) => ({
          value: m.value,
          resolved: m.resolvedModel ?? m.value,
          displayName: m.displayName,
          efforts: m.supportsEffort === true && m.supportedEffortLevels !== undefined ? [...m.supportedEffortLevels] : null,
        })),
      };
    } finally {
      q.close();
    }
  };

  return (cwd: string): Promise<CliMeta> => {
    const hit = cache.get(cwd);
    if (hit !== undefined && Date.now() - hit.at < TTL_MS) return hit.items;
    const items = fetchCommands(cwd);
    cache.set(cwd, { at: Date.now(), items });
    items.catch(() => cache.delete(cwd)); // 失敗はキャッシュしない
    return items;
  };
};
