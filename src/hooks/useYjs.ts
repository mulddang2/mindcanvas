import { useEffect } from "react";
import { acquire, release, type YjsStatus } from "@/lib/yjs/provider";
import { useYjsStore } from "@/stores/yjsStore";
import { bindNodeStore, unbindNodeStore } from "@/stores/nodeStore";

/**
 * canvasId(room) 단위로 Y.Doc + WebsocketProvider를 잡고, nodeStore을 Y.Doc에 바인딩한 뒤
 * 연결 상태를 yjsStore에 반영한다. 컴포넌트 unmount·canvasId 변경 시 unbind + release.
 */
export function useYjs(canvasId: string, shareToken?: string | null): void {
  const setStatus = useYjsStore((s) => s.setStatus);
  const setIndexeddbSynced = useYjsStore((s) => s.setIndexeddbSynced);
  const setWsSynced = useYjsStore((s) => s.setWsSynced);
  useEffect(() => {
    const { doc, provider, persistence } = acquire(
      canvasId,
      shareToken ?? null,
    );
    bindNodeStore(doc);
    // 초기 상태: 핸드셰이크 전. provider.wsconnected 플래그가 즉시 true일 수도 있어 한 번 동기화.
    // 협업 비활성(connect:false)이면 connecting이 아니라 disconnected로 정직하게 표시.
    setStatus(
      provider.wsconnected
        ? "connected"
        : provider.shouldConnect
          ? "connecting"
          : "disconnected",
    );
    const onStatus = (event: { status: YjsStatus }) => setStatus(event.status);
    provider.on("status", onStatus);

    // 첫 동기화가 끝나야 문서에 뭐가 있는지 알 수 있다 — 그 전에 스냅샷을 넣으면 합쳐져 버린다.
    setWsSynced(provider.synced);
    const onSync = (isSynced: boolean) => setWsSynced(isSynced);
    provider.on("sync", onSync);

    // IndexedDB hydrate가 끝나야 hydrateIfEmpty가 안전 — 끝나면 store에 알린다.
    if (persistence.synced) {
      setIndexeddbSynced(true);
    } else {
      persistence.once("synced", () => setIndexeddbSynced(true));
    }
    return () => {
      provider.off("status", onStatus);
      provider.off("sync", onSync);
      unbindNodeStore();
      release(canvasId);
      // unmount 후 status를 정리 — 다음 마운트에서 다시 connecting부터.
      setStatus("disconnected");
      setIndexeddbSynced(false);
      setWsSynced(false);
    };
  }, [canvasId, shareToken, setStatus, setIndexeddbSynced, setWsSynced]);
}
