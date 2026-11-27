// web-push 4.x は型定義を同梱していないため、使う範囲だけ宣言する
declare module 'web-push' {
  export type PushSubscription = { endpoint: string; keys: { p256dh: string; auth: string } };
  export type SendResult = { statusCode: number; body: string; headers: Record<string, string> };
  export type RequestOptions = {
    TTL?: number;
    urgency?: 'very-low' | 'low' | 'normal' | 'high';
    topic?: string;
    timeout?: number;
  };
  export class WebPushError extends Error {
    statusCode: number;
    body: string;
    endpoint: string;
  }
  export const generateVAPIDKeys: () => { publicKey: string; privateKey: string };
  export const setVapidDetails: (subject: string, publicKey: string, privateKey: string) => void;
  export const sendNotification: (subscription: PushSubscription, payload: string, options?: RequestOptions) => Promise<SendResult>;
}
