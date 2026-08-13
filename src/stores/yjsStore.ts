import { create } from 'zustand';
import type { YjsStatus } from '@/lib/yjs/provider';

interface YjsStore {
  status: YjsStatus;
  setStatus: (status: YjsStatus) => void;
  /** IndexedDB persistence가 로컬 데이터 hydrate를 마쳤는지. CanvasView가 이후에 initialGraph 적용. */
  indexeddbSynced: boolean;
  setIndexeddbSynced: (v: boolean) => void;
  /** 다른 접속자와의 첫 문서 동기화가 끝났는지. 이 전에 스냅샷을 주입하면 문서가 갈라진다. */
  wsSynced: boolean;
  setWsSynced: (v: boolean) => void;
}

export const useYjsStore = create<YjsStore>((set) => ({
  status: 'disconnected',
  setStatus: (status) => set({ status }),
  indexeddbSynced: false,
  setIndexeddbSynced: (v) => set({ indexeddbSynced: v }),
  wsSynced: false,
  setWsSynced: (v) => set({ wsSynced: v }),
}));
