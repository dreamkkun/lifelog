// 브라우저 쪽 푸시 구독 도우미: 권한을 묻고, 이 기기를 구독해서 서버(push_subscriptions)에 저장한다.
// 어느 단계에서 실패했는지 사용자에게 그대로 보여 줄 수 있도록 단계별로 다른 문구를 돌려준다.
import { createClient } from '@/lib/supabase/client';

/**
 * Vercel 에 값을 넣을 때 따옴표나 "NEXT_PUBLIC_VAPID_PUBLIC_KEY=" 까지 함께 붙여 넣는 실수가 잦아서 걸러 낸다.
 * 정상 키는 base64url 87자(65바이트, 0x04 로 시작)다.
 */
function cleanKey(raw: string | undefined): string {
  return (raw ?? '')
    .trim()
    .replace(/^NEXT_PUBLIC_VAPID_PUBLIC_KEY\s*=\s*/, '')
    .replace(/^["']|["']$/g, '')
    .trim();
}

const VAPID_PUBLIC_KEY = cleanKey(process.env.NEXT_PUBLIC_VAPID_PUBLIC_KEY);

export function pushSupported(): boolean {
  return typeof window !== 'undefined' && 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
}

export function pushConfigured(): boolean {
  return !!VAPID_PUBLIC_KEY;
}

function keyBytes(base64Url: string): Uint8Array<ArrayBuffer> | null {
  if (!/^[A-Za-z0-9_-]+={0,2}$/.test(base64Url)) return null;
  try {
    const pad = '='.repeat((4 - (base64Url.length % 4)) % 4);
    const raw = atob((base64Url.replace(/=+$/, '') + pad).replace(/-/g, '+').replace(/_/g, '/'));
    const out = new Uint8Array(new ArrayBuffer(raw.length));
    for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
    return out.length === 65 && out[0] === 4 ? out : null;
  } catch {
    return null;
  }
}

function timeout<T>(p: Promise<T>, ms: number, message: string): Promise<T> {
  return Promise.race([p, new Promise<T>((_, reject) => window.setTimeout(() => reject(new Error(message)), ms))]);
}

/**
 * 서비스 워커를 확실히 준비한다. 등록이 안 돼 있으면 지금 등록하고, 오래 걸리면 기다리지 않고 알린다.
 * (navigator.serviceWorker.ready 는 등록이 없으면 영원히 끝나지 않아서 스위치가 멈춘 것처럼 보일 수 있다.)
 */
export async function getRegistration(): Promise<ServiceWorkerRegistration> {
  const existing = await navigator.serviceWorker.getRegistration('/');
  if (!existing) await navigator.serviceWorker.register('/sw.js', { scope: '/' });
  return timeout(navigator.serviceWorker.ready, 10_000, '알림 준비(서비스 워커)가 끝나지 않았어요. 앱을 완전히 닫았다가 다시 열고 시도해 주세요.');
}

/** 이 기기가 알림을 받을 수 있는 상태인지(권한 허용 + 구독 존재). */
export async function isPushActive(): Promise<boolean> {
  if (!pushSupported() || Notification.permission !== 'granted') return false;
  try {
    const reg = await navigator.serviceWorker.getRegistration('/');
    return !!(reg && (await reg.pushManager.getSubscription()));
  } catch {
    return false;
  }
}

export type EnableResult = { ok: true } | { ok: false; error: string; permission: NotificationPermission };

/** 권한을 묻고 구독을 저장한다. 실패하면 사용자에게 보여 줄 문구를 error 로 돌려준다. */
export async function enablePush(userId: string, onStep?: (step: string) => void): Promise<EnableResult> {
  if (!pushSupported()) {
    return { ok: false, error: '이 브라우저에서는 알림을 받을 수 없어요. 아이폰은 홈 화면에 추가한 앱으로 열어야 해요(iOS 16.4 이상).', permission: 'default' };
  }
  if (!VAPID_PUBLIC_KEY) return { ok: false, error: '알림 서버 설정이 아직 끝나지 않았어요.', permission: Notification.permission };
  const appKey = keyBytes(VAPID_PUBLIC_KEY);
  if (!appKey) {
    return {
      ok: false,
      error: '[키 오류] 알림 공개키 형식이 올바르지 않아요. Vercel 의 NEXT_PUBLIC_VAPID_PUBLIC_KEY 에 키 값만(따옴표·이름 없이) 넣었는지 확인하고 다시 배포해 주세요.',
      permission: Notification.permission,
    };
  }

  onStep?.('알림 허용 확인 중');
  let permission: NotificationPermission;
  try {
    permission = await timeout(Notification.requestPermission(), 30_000, '알림 허용 창이 응답하지 않아요. 앱을 완전히 닫았다가 다시 열고 시도해 주세요.');
  } catch (e) {
    return { ok: false, error: `[허용 오류] ${e instanceof Error ? e.message : String(e)}`, permission: Notification.permission };
  }
  if (permission === 'denied') return { ok: false, error: '알림이 차단돼 있어요. 아래 방법으로 허용한 뒤 다시 켜 주세요.', permission };
  if (permission !== 'granted') {
    return { ok: false, error: '알림 허용 창에서 선택하지 않았어요. 다시 켜고 뜨는 창에서 ‘허용’을 눌러 주세요. 창이 안 뜨면 주소창의 종 모양 아이콘이나 자물쇠에서 알림을 허용해 주세요.', permission };
  }

  onStep?.('서비스 워커 준비 중');
  let reg: ServiceWorkerRegistration;
  try {
    reg = await getRegistration();
  } catch (e) {
    return { ok: false, error: `[준비 오류] ${e instanceof Error ? e.message : String(e)}`, permission };
  }

  onStep?.('이 기기 등록 중');
  let sub: PushSubscription;
  try {
    const current = await timeout(reg.pushManager.getSubscription(), 10_000, '기존 알림 정보를 읽지 못했어요.');
    sub =
      current ??
      (await timeout(
        reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: appKey }),
        20_000,
        '알림 서버(푸시 서비스) 응답이 없어요. 네트워크나 브라우저의 푸시 설정을 확인해 주세요.',
      ));
  } catch (e) {
    const name = e instanceof DOMException ? e.name : '';
    const hint =
      name === 'InvalidStateError'
        ? ' 예전에 다른 키로 등록된 알림이 남아 있어요. 알림을 한 번 끄고 다시 켜 주세요.'
        : name === 'AbortError' || name === 'NotAllowedError'
          ? ' 브라우저가 알림 서버에 연결하지 못했어요. 브레이브 등 일부 브라우저는 설정에서 "푸시 메시징용 Google 서비스 사용"을 켜야 해요.'
          : '';
    return { ok: false, error: `[등록 오류] 이 기기를 알림에 등록하지 못했어요 (${name || (e instanceof Error ? e.message : 'unknown')}).${hint}`, permission };
  }

  const json = sub.toJSON();
  if (!json.endpoint || !json.keys?.p256dh || !json.keys.auth) {
    return { ok: false, error: '[등록 오류] 이 기기의 알림 정보를 만들지 못했어요.', permission };
  }
  onStep?.('서버에 저장 중');
  let error: { message: string } | null;
  try {
    const res = await timeout(
      Promise.resolve(
        createClient()
          .from('push_subscriptions')
          .upsert({ user_id: userId, endpoint: json.endpoint, p256dh: json.keys.p256dh, auth: json.keys.auth }, { onConflict: 'endpoint' }),
      ),
      15_000,
      '서버 응답이 없어요. 네트워크를 확인해 주세요.',
    );
    error = res.error;
  } catch (e) {
    return { ok: false, error: `[저장 오류] ${e instanceof Error ? e.message : String(e)}`, permission };
  }
  if (error) {
    const missing = /push_subscriptions|schema cache|does not exist/i.test(error.message);
    return { ok: false, error: missing ? '[저장 오류] 알림 테이블이 없어요. Supabase 에서 supabase/schema.sql 을 다시 실행해 주세요.' : `[저장 오류] ${error.message}`, permission };
  }
  return { ok: true };
}

/** 예전 키로 만든 구독이 남아 있으면 새 키로 등록이 안 되므로, 이 기기의 구독을 지우고 서버에서도 뺀다. */
export async function disablePush(): Promise<void> {
  const reg = await navigator.serviceWorker.getRegistration('/');
  const sub = reg ? await reg.pushManager.getSubscription() : null;
  if (!sub) return;
  await createClient().from('push_subscriptions').delete().eq('endpoint', sub.endpoint);
  await sub.unsubscribe();
}
