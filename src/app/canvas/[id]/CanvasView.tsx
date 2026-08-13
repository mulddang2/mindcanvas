'use client';

import { useEffect, useRef } from 'react';
import { useNodeStore } from '@/stores/nodeStore';
import { InfiniteCanvas } from '@/components/canvas/InfiniteCanvas';
import { AiPromptBar } from '@/components/canvas/AiPromptBar';
import { Toolbar } from '@/components/canvas/Toolbar';
import { ContextMenu } from '@/components/canvas/ContextMenu';
import { CanvasTitle } from '@/components/canvas/CanvasTitle';
import { Minimap } from '@/components/canvas/Minimap';
import { Cursors } from '@/components/canvas/Cursors';
import { UserMenu } from '@/components/auth/UserMenu';
import { useAutosave } from '@/hooks/useAutosave';
import { useYjs } from '@/hooks/useYjs';
import { useAwareness } from '@/hooks/useAwareness';
import { useRoleStore } from '@/stores/roleStore';
import { useShareTokenStore } from '@/stores/shareTokenStore';
import { useYjsStore } from '@/stores/yjsStore';
import { canEdit, type CanvasRole } from '@/lib/supabase/permissions';
import type { CanvasGraph } from '@/lib/supabase/canvases';

interface Props {
  canvasId: string;
  title: string;
  initialGraph: CanvasGraph;
  /** demo는 DB 저장 없이 임시로 동작한다. */
  demo?: boolean;
  /** 공유 라우트(/canvas/share/[token])에서 진입 시 'view'·'edit'. 기본 'owner'(소유자 직접 진입). */
  role?: CanvasRole;
  /** 공유 라우트 토큰. shareTokenStore에 set돼 createClient가 헤더로 주입한다. */
  shareToken?: string;
  /** iframe 임베드 모드 — toolbar·AI·타이틀·사용자 메뉴 숨김(캔버스·미니맵·멀티커서만). */
  embed?: boolean;
}

/** 캔버스 페이지의 클라이언트 진입점. 초기 그래프를 store에 hydrate하고 자동 저장 hook을 건다. */
export function CanvasView({
  canvasId,
  title,
  initialGraph,
  demo = false,
  role = 'owner',
  shareToken,
  embed = false,
}: Props) {
  const hydrateIfEmpty = useNodeStore((s) => s.hydrateIfEmpty);
  const setRole = useRoleStore((s) => s.setRole);
  const setShareToken = useShareTokenStore((s) => s.setToken);
  const indexeddbSynced = useYjsStore((s) => s.indexeddbSynced);
  // 자동저장은 편집 권한이 있을 때만(owner·edit). demo는 항상 비활성.
  const status = useAutosave({ canvasId, enabled: !demo && canEdit(role) });
  // Y.Doc · WebsocketProvider + nodeStore 바인딩 + 멀티커서 awareness.
  useYjs(canvasId, shareToken ?? null);
  useAwareness(canvasId, shareToken ?? null);
  const hydratedRef = useRef(false);

  // 현재 role을 roleStore에 동기화 — 자식 UI가 canEdit/canManage로 차단 여부 판단.
  useEffect(() => {
    setRole(role);
    return () => setRole(null);
  }, [role, setRole]);

  // 공유 라우트에서 받은 토큰을 store에 set — createClient가 헤더로 자동 주입.
  useEffect(() => {
    setShareToken(shareToken ?? null);
    return () => setShareToken(null);
  }, [shareToken, setShareToken]);

  // IndexedDB hydrate가 끝난 뒤에 서버 데이터를 Y.Doc에 주입.
  // hydrateIfEmpty가 Y.Doc 비어있을 때만 채우므로, IndexedDB가 먼저 채우면 자동 skip.
  useEffect(() => {
    if (!indexeddbSynced || hydratedRef.current) return;
    hydratedRef.current = true;
    hydrateIfEmpty(initialGraph.nodes, initialGraph.edges);
  }, [indexeddbSynced, initialGraph, hydrateIfEmpty]);

  return (
    <>
      <InfiniteCanvas />
      {!embed && <AiPromptBar />}
      {!embed && <Toolbar />}
      <ContextMenu />
      {!embed && (
        <CanvasTitle
          canvasId={canvasId}
          initialTitle={title}
          editable={!demo && role === 'owner'}
          status={status}
        />
      )}
      <Minimap />
      <Cursors />
      {!embed && <UserMenu />}
    </>
  );
}
