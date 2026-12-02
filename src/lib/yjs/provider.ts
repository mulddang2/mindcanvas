import * as Y from "yjs";
import { WebsocketProvider } from "y-websocket";
import { IndexeddbPersistence } from "y-indexeddb";
import { createClient } from "@/lib/supabase/client";

export type YjsStatus = "connecting" | "connected" | "disconnected";

interface Bundle {
  doc: Y.Doc;
  provider: WebsocketProvider;
  persistence: IndexeddbPersistence;
  refCount: number;
  authSub: { unsubscribe: () => void } | null;
}

const bundles = new Map<string, Bundle>();

function getWsUrl(): string {
  // 빌드 시점에 inject되는 NEXT_PUBLIC_ prefix env. 명시 값이 있으면 그대로 사용.
  const url = process.env.NEXT_PUBLIC_YJS_WS_URL;
  if (url) return url;
  // 미설정·빈 값: dev는 로컬 Y.js 서버로 연결, 프로덕션은 빈 값으로 둬 협업을 끈다(오프라인 단독 편집).
  return process.env.NODE_ENV === "development" ? "ws://localhost:1234" : "";
}

/**
 * canvasId(room) 단위로 Y.Doc + WebsocketProvider + IndexeddbPersistence 싱글톤.
 * 같은 canvasId를 두 컴포넌트가 동시에 잡으면 refCount만 증가, 둘 다 release한 뒤에야 destroy.
 * persistence는 Y.Doc 변경을 IndexedDB에 자동 저장하고, 페이지 진입 시 로컬 데이터를 doc에 hydrate한다.
 */
export function acquire(
  canvasId: string,
  shareToken?: string | null,
): {
  doc: Y.Doc;
  provider: WebsocketProvider;
  persistence: IndexeddbPersistence;
} {
  const existing = bundles.get(canvasId);
  if (existing) {
    existing.refCount += 1;
    return {
      doc: existing.doc,
      provider: existing.provider,
      persistence: existing.persistence,
    };
  }
  const doc = new Y.Doc();
  const persistence = new IndexeddbPersistence(canvasId, doc);
  const wsUrl = getWsUrl();
  // Y.js 서버가 연결 요청 시점에 토큰을 검증하므로, params에 토큰을 넣기 전에 붙으면 401로 거부된다.
  // 실제 연결은 authorizeAndConnect가 토큰을 넣은 뒤에 시작한다.
  const provider = new WebsocketProvider(
    wsUrl || "ws://localhost:1234",
    canvasId,
    doc,
    {
      connect: false,
    },
  );
  const bundle: Bundle = {
    doc,
    provider,
    persistence,
    refCount: 1,
    authSub: null,
  };
  bundles.set(canvasId, bundle);
  // wsUrl이 비면 협업 off — https 페이지에서의 mixed-content 재연결 시도를 막으려 아예 연결하지 않는다.
  if (wsUrl !== "")
    void authorizeAndConnect(canvasId, bundle, shareToken ?? null);
  return { doc, provider, persistence };
}

/**
 * 가진 토큰을 모두 싣는다. 서버는 소유자 여부를 먼저 판정하므로, 소유자가 자기 공유 링크로
 * 들어와도 access_token이 함께 실려 있으면 owner 권한을 그대로 유지한다.
 */
function buildParams(
  shareToken: string | null,
  accessToken: string | null,
): Record<string, string> {
  const params: Record<string, string> = {};
  if (accessToken) params.access = accessToken;
  if (shareToken) params.share = shareToken;
  return params;
}

/**
 * Y.js 서버 인증에 쓸 토큰을 params에 넣은 뒤 연결한다. params의 값은 y-websocket이
 * 접속 주소의 쿼리스트링(?access=…)으로 붙여 보낸다.
 * params는 연결할 때마다 다시 읽으므로, 값을 갱신해두면 재연결에도 자동 반영된다.
 */
async function authorizeAndConnect(
  canvasId: string,
  bundle: Bundle,
  shareToken: string | null,
): Promise<void> {
  const { provider } = bundle;
  const supabase = createClient();
  const { data } = await supabase.auth.getSession();
  provider.params = buildParams(shareToken, data.session?.access_token ?? null);
  // 세션 토큰은 약 1시간 뒤 만료된다. 갱신될 때마다 params를 덮어써야 재연결이 401을 피한다.
  const { data: sub } = supabase.auth.onAuthStateChange((_event, session) => {
    provider.params = buildParams(shareToken, session?.access_token ?? null);
  });
  bundle.authSub = sub.subscription;
  // await 사이에 release됐다면 provider는 이미 destroy된 상태 — connect()로 되살리지 않는다.
  if (bundles.get(canvasId) !== bundle) {
    bundle.authSub?.unsubscribe();
    return;
  }
  provider.connect();
}

/** 해당 canvasId 사용을 끝낸 컴포넌트가 호출. refCount가 0이 되면 모두 destroy. */
export function release(canvasId: string): void {
  const bundle = bundles.get(canvasId);
  if (!bundle) return;
  bundle.refCount -= 1;
  if (bundle.refCount <= 0) {
    bundle.authSub?.unsubscribe();
    bundle.provider.destroy();
    bundle.persistence.destroy();
    bundle.doc.destroy();
    bundles.delete(canvasId);
  }
}
