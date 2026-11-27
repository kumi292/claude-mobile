export type AuthState = 'checking' | 'in' | 'out';

export const checkAuth = async (): Promise<Exclude<AuthState, 'checking'>> => {
  const res = await fetch('/api/me');
  if (res.ok) return 'in';
  if (res.status === 401) return 'out';
  throw new Error(`認証確認に失敗: HTTP ${res.status}`);
};

export const login = async (token: string): Promise<boolean> => {
  const res = await fetch('/api/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ token }),
  });
  if (res.ok) return true;
  if (res.status === 401) return false;
  throw new Error(`ログインに失敗: HTTP ${res.status}`);
};

export const logout = async (): Promise<void> => {
  await fetch('/api/logout', { method: 'POST' });
};

export const wsUrl = (): string =>
  `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws`;
