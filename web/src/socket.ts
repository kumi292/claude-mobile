import { useEffect, useRef } from 'preact/hooks';
import type { ClientMsg, ServerMsg } from '../../server/protocol.ts';
import { wsUrl } from './api.ts';
import type { Action } from './store.ts';

export type Send = (msg: ClientMsg) => boolean;

/** 端末の出力は量が多いので store を通さず、開いている端末に直接渡す */
export type TermMsg = Extract<ServerMsg, { type: 'term.data' | 'term.exit' | 'term.history' | 'term.complete' }>;
const termListeners = new Map<string, (m: TermMsg) => void>();
export const subscribeTerm = (termId: string, fn: (m: TermMsg) => void): (() => void) => {
  termListeners.set(termId, fn);
  return () => void termListeners.delete(termId);
};

/** 自動再接続つき WebSocket。iPhoneのスリープ復帰などで切れても張り直す */
export const useSocket = (dispatch: (a: Action) => void, onOpen: (send: Send) => void, onUnauthorized: () => void): Send => {
  const sockRef = useRef<WebSocket | null>(null);
  const onOpenRef = useRef(onOpen);
  onOpenRef.current = onOpen;

  useEffect(() => {
    let stopped = false;
    let retry = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const connect = () => {
      dispatch({ type: 'conn', conn: 'connecting' });
      const sock = new WebSocket(wsUrl());
      sockRef.current = sock;
      sock.onopen = () => {
        retry = 0;
        dispatch({ type: 'conn', conn: 'open' });
        onOpenRef.current((m) => send(m));
      };
      sock.onmessage = (ev) => {
        try {
          const msg = JSON.parse(String(ev.data)) as ServerMsg;
          if (msg.type === 'term.data' || msg.type === 'term.exit' || msg.type === 'term.history' || msg.type === 'term.complete') {
            termListeners.get(msg.termId)?.(msg);
            return;
          }
          dispatch({ type: 'server', msg });
        } catch (e) {
          dispatch({ type: 'localError', text: `受信データを解析できません: ${e instanceof Error ? e.message : String(e)}` });
        }
      };
      sock.onclose = async () => {
        sockRef.current = null;
        dispatch({ type: 'conn', conn: 'closed' });
        if (stopped) return;
        // 認証切れなら再接続せずログイン画面へ
        const me = await fetch('/api/me').catch(() => null);
        if (me?.status === 401) return onUnauthorized();
        timer = setTimeout(connect, Math.min(1000 * 2 ** retry++, 15_000));
      };
    };

    // スリープ復帰時は待たずに即再接続
    const onVisible = () => {
      if (document.visibilityState === 'visible' && sockRef.current === null && !stopped) {
        clearTimeout(timer);
        retry = 0;
        connect();
      }
    };
    document.addEventListener('visibilitychange', onVisible);
    connect();
    return () => {
      stopped = true;
      clearTimeout(timer);
      document.removeEventListener('visibilitychange', onVisible);
      sockRef.current?.close();
    };
  }, []);

  const send: Send = (msg) => {
    const s = sockRef.current;
    if (s === null || s.readyState !== WebSocket.OPEN) return false;
    s.send(JSON.stringify(msg));
    return true;
  };
  return send;
};
