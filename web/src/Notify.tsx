import { useEffect, useState } from 'preact/hooks';
import { Icon } from './Icon.tsx';
import { Sheet } from './Sheet.tsx';

type Status =
  | { kind: 'loading' }
  | { kind: 'unsupported'; reason: string }
  | { kind: 'denied' }
  | { kind: 'off' }
  | { kind: 'on'; endpoint: string };

const errText = (e: unknown): string => (e instanceof Error ? e.message : String(e));

const postJson = async <T,>(url: string, body: unknown): Promise<T> => {
  const res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const json = (await res.json().catch(() => ({}))) as T & { error?: string };
  if (!res.ok) throw new Error(json.error ?? `HTTP ${res.status}`);
  return json;
};

/** Base64URL の VAPID 公開鍵を applicationServerKey の形式に */
const keyBytes = (b64url: string): Uint8Array<ArrayBuffer> => {
  const b64 = b64url.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(b64url.length / 4) * 4, '=');
  const bin = atob(b64);
  const out = new Uint8Array(new ArrayBuffer(bin.length));
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
};

const unsupportedReason = (): string | null => {
  if (!window.isSecureContext) return 'HTTPS で開いたときだけ使えます (https://…:8443)';
  if (!('serviceWorker' in navigator) || !('PushManager' in window)) {
    const standalone = window.matchMedia('(display-mode: standalone)').matches;
    return standalone ? 'このブラウザは通知に対応していません' : 'iPhone では「ホーム画面に追加」したアプリから開くと使えます';
  }
  return null;
};

const readStatus = async (): Promise<Status> => {
  const reason = unsupportedReason();
  if (reason !== null) return { kind: 'unsupported', reason };
  if (Notification.permission === 'denied') return { kind: 'denied' };
  const reg = await navigator.serviceWorker.ready;
  const sub = await reg.pushManager.getSubscription();
  if (sub === null) return { kind: 'off' };
  // サーバー側で購読が消えていれば (期限切れ等) 未登録扱い
  const { subscribed } = await postJson<{ subscribed: boolean }>('/api/push/status', { endpoint: sub.endpoint });
  return subscribed ? { kind: 'on', endpoint: sub.endpoint } : { kind: 'off' };
};

const enable = async (): Promise<void> => {
  // iOS ではユーザー操作の直後に呼ぶ必要がある
  const perm = await Notification.requestPermission();
  if (perm !== 'granted') throw new Error('通知が許可されませんでした');
  const reg = await navigator.serviceWorker.ready;
  const keyRes = await fetch('/api/push/key');
  if (!keyRes.ok) throw new Error(`公開鍵の取得に失敗: HTTP ${keyRes.status}`);
  const { publicKey } = (await keyRes.json()) as { publicKey: string };
  const sub = (await reg.pushManager.getSubscription()) ?? (await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: keyBytes(publicKey) }));
  await postJson('/api/push/subscribe', { subscription: sub.toJSON() });
};

const disable = async (endpoint: string): Promise<void> => {
  const reg = await navigator.serviceWorker.ready;
  const sub = await reg.pushManager.getSubscription();
  await postJson('/api/push/unsubscribe', { endpoint });
  if (sub !== null) await sub.unsubscribe();
};

export const NotifySheet = ({ onClose }: { onClose: () => void }) => {
  const [status, setStatus] = useState<Status>({ kind: 'loading' });
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);

  const reload = (): void => {
    readStatus().then(setStatus, (e: unknown) => setStatus({ kind: 'unsupported', reason: errText(e) }));
  };
  useEffect(reload, []);

  const run = (f: () => Promise<string>): void => {
    setBusy(true);
    setMsg(null);
    f().then(
      (text) => setMsg({ ok: true, text }),
      (e: unknown) => setMsg({ ok: false, text: errText(e) }),
    ).finally(() => {
      setBusy(false);
      reload();
    });
  };

  return (
    <Sheet onClose={onClose}>
      {(close) => (
        <>
          <div class="sheet-head">
            <strong>通知</strong>
            <button type="button" class="icon-btn" onClick={close} aria-label="閉じる"><Icon name="close" /></button>
          </div>
          <div class="sheet-body notify">
            <p class="muted small">許可・質問の確認、応答の完了、エラー停止を通知します。アプリで開いて見ているセッションは通知しません。</p>
            {status.kind === 'loading' && <p class="muted">確認中…</p>}
            {status.kind === 'unsupported' && <p class="ng">{status.reason}</p>}
            {status.kind === 'denied' && <p class="ng">通知が拒否されています。iPhone の「設定」→「通知」から、このアプリの通知を許可してください。</p>}
            {status.kind === 'off' && (
              <button type="button" disabled={busy} onClick={() => run(async () => (await enable(), '通知を有効にしました'))}>通知を有効にする</button>
            )}
            {status.kind === 'on' && (
              <div class="row wrap">
                <span class="ok">有効</span>
                <button
                  type="button"
                  class="secondary"
                  disabled={busy}
                  onClick={() =>
                    run(async () => {
                      const r = await postJson<{ sent: number; failed: number }>('/api/push/test', {});
                      return r.failed > 0 ? `送信 ${r.sent} 件 / 失敗 ${r.failed} 件` : 'テスト通知を送りました';
                    })
                  }
                >
                  テスト送信
                </button>
                <button type="button" class="secondary" disabled={busy} onClick={() => run(async () => (await disable(status.endpoint), '通知を無効にしました'))}>
                  無効にする
                </button>
              </div>
            )}
            {msg !== null && <p class={msg.ok ? 'muted small' : 'ng small'}>{msg.text}</p>}
          </div>
        </>
      )}
    </Sheet>
  );
};
