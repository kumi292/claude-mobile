export type Config = {
  readonly bindHost: string;
  readonly port: number;
  readonly authToken: string;
  readonly webRoot: string;
  readonly claudePath: string;
  readonly hookPort: number;
  readonly hookToken: string;
  readonly vapid: { readonly publicKey: string; readonly privateKey: string; readonly subject: string };
};

const required = (env: NodeJS.ProcessEnv, key: string): string => {
  const value = env[key];
  if (value === undefined || value === '') {
    throw new Error(`環境変数 ${key} が未設定です (.env を確認してください)`);
  }
  return value;
};

export const loadConfig = (env: NodeJS.ProcessEnv): Config => {
  const port = Number(required(env, 'PORT'));
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`PORT が不正です: ${env['PORT']}`);
  }
  const authToken = required(env, 'AUTH_TOKEN');
  if (authToken.length < 32) {
    throw new Error('AUTH_TOKEN は32文字以上にしてください');
  }
  const hookPort = Number(required(env, 'HOOK_PORT'));
  if (!Number.isInteger(hookPort) || hookPort < 1 || hookPort > 65535) {
    throw new Error(`HOOK_PORT が不正です: ${env['HOOK_PORT']}`);
  }
  const hookToken = required(env, 'HOOK_TOKEN');
  if (hookToken.length < 32) throw new Error('HOOK_TOKEN は32文字以上にしてください');
  const subject = required(env, 'VAPID_SUBJECT');
  if (!/^(mailto:|https:\/\/)/.test(subject)) throw new Error('VAPID_SUBJECT は mailto: か https:// で始めてください');
  return {
    vapid: { publicKey: required(env, 'VAPID_PUBLIC_KEY'), privateKey: required(env, 'VAPID_PRIVATE_KEY'), subject },
    hookPort,
    hookToken,
    bindHost: required(env, 'BIND_HOST'),
    port,
    authToken,
    claudePath: env['CLAUDE_PATH'] ?? `${env['HOME'] ?? ''}/.local/bin/claude`,
    webRoot: new URL('../dist/web/', import.meta.url).pathname,
  };
};
