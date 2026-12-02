// 로컬 dev + 클라우드 배포용 minimal Y.js WebSocket 서버. y-websocket 3.0.0이 서버 코드를
// 분리·미배포해 직접 작성. room(=canvasId) 단위 broadcast를 수행하되, 접속 시 권한을 검증한다.
import http from "node:http";
import { WebSocketServer } from "ws";

const PORT = Number(process.env.PORT ?? 1234);
const SUPABASE_URL = process.env.NEXT_PUBLIC_SUPABASE_URL;
const SUPABASE_KEY = process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY;

// /canvas/demo는 DB row가 없어 권한 조회 대상이 아니다. 누구나 편집하는 공개 놀이터로 둔다.
const PUBLIC_ROOMS = new Set(["demo"]);

// 노드 1만 개 문서의 초기 sync가 수 MB까지 나올 수 있어 넉넉히 잡되 상한은 둔다.
const MAX_PAYLOAD_BYTES = 8 * 1024 * 1024;
const PING_INTERVAL_MS = 30_000;
const MAX_PEERS_PER_ROOM = 32;
const AUTH_TIMEOUT_MS = 5_000;

// y-websocket 메시지의 첫 varint가 타입, sync 타입일 때 두 번째 varint가 하위 종류다.
const MESSAGE_SYNC = 0;
const MESSAGE_AWARENESS = 1;
const SYNC_STEP1 = 0;

/** buf의 pos 위치에서 varint 하나를 읽어 [값, 다음 pos]를 돌려준다. 버퍼를 벗어나면 null. */
function readVarUint(buf, pos) {
  let num = 0;
  let mult = 1;
  while (pos < buf.length) {
    const byte = buf[pos];
    pos += 1;
    num += (byte & 0x7f) * mult;
    if (byte < 0x80) return [num, pos];
    mult *= 128;
  }
  return null;
}

/**
 * view 권한에서 차단해야 할 문서 변경 메시지인지 판별한다.
 * awareness(커서)와 sync step1(문서 요청)은 읽기 전용 참여자에게도 필요하므로 통과시킨다 —
 * 전부 막으면 멀티커서가 같이 죽는다. 해석에 실패하면 차단 쪽으로 판단한다.
 */
function isDocumentWrite(data) {
  const buf = Buffer.isBuffer(data) ? data : Buffer.from(data);
  const first = readVarUint(buf, 0);
  if (first === null) return true;
  const [type, pos] = first;
  if (type === MESSAGE_AWARENESS) return false;
  if (type !== MESSAGE_SYNC) return true;
  const second = readVarUint(buf, pos);
  if (second === null) return true;
  return second[0] !== SYNC_STEP1;
}

async function selectCanvas(query, headers) {
  const res = await fetch(`${SUPABASE_URL}/rest/v1/canvases?${query}`, {
    headers: { apikey: SUPABASE_KEY, ...headers },
    signal: AbortSignal.timeout(AUTH_TIMEOUT_MS),
  });
  if (!res.ok) return null;
  const rows = await res.json();
  return Array.isArray(rows) && rows.length > 0 ? rows[0] : null;
}

/**
 * 접속자가 이 room(=canvasId)에 가지는 권한. null이면 접근 불가.
 * 판정은 전적으로 Supabase RLS에 위임한다 — 권한 규칙이 이 서버에 복제되면 두 곳이 어긋난다.
 */
async function resolveRole(room, { accessToken, shareToken }) {
  if (PUBLIC_ROOMS.has(room)) return "edit";
  if (!SUPABASE_URL || !SUPABASE_KEY) return null;

  // 소유자 판정을 먼저 한다 — 소유자가 자기 공유 링크로 들어와도 owner 권한을 그대로 유지한다.
  if (accessToken) {
    // 인증 사용자에게 자기 행을 노출하는 정책은 "owner all"뿐이라, 행이 보이면 소유자다.
    const row = await selectCanvas(
      `id=eq.${encodeURIComponent(room)}&select=id`,
      {
        Authorization: `Bearer ${accessToken}`,
      },
    );
    if (row) return "owner";
  }

  if (shareToken) {
    // "share_token select" 정책이 x-share-token 헤더와 일치하는 행만 노출한다.
    const row = await selectCanvas(
      `share_token=eq.${encodeURIComponent(shareToken)}&select=id,share_role`,
      { Authorization: `Bearer ${SUPABASE_KEY}`, "x-share-token": shareToken },
    );
    // 토큰이 가리키는 캔버스와 접속하려는 room이 같아야 한다 — 다른 캔버스의 토큰 재사용 차단.
    if (row && row.id === room)
      return row.share_role === "edit" ? "edit" : "view";
  }

  return null;
}

function reject(socket, status, reason) {
  socket.write(`HTTP/1.1 ${status} ${reason}\r\nConnection: close\r\n\r\n`);
  socket.destroy();
}

// HTTP GET은 health check용 200만 응답하고, WebSocket upgrade는 아래 upgrade 핸들러가 가로챈다.
// Render·Koyeb 등 클라우드 호스트의 헬스 체크가 200을 받게 하려고 같은 포트에 http 서버를 둔다.
const server = http.createServer((_req, res) => {
  res.writeHead(200, { "content-type": "text/plain" });
  res.end("ok");
});

// noServer로 두고 upgrade를 직접 처리해야 인증 실패를 WebSocket 수립 전에 401로 끊을 수 있다.
const wss = new WebSocketServer({
  noServer: true,
  maxPayload: MAX_PAYLOAD_BYTES,
});

/** room(canvasId) → Set<WebSocket>. */
const rooms = new Map();

function onSocketError(err) {
  console.error("[upgrade]", err);
}

server.on("upgrade", async (req, socket, head) => {
  // upgrade 이벤트 시점에 Node가 소켓의 error 리스너를 떼어 간다 — 권한 조회를 기다리는 동안
  // 클라이언트가 끊으면 처리되지 않은 error로 프로세스 전체가 죽는다.
  socket.on("error", onSocketError);
  const requestUrl = new URL(req.url ?? "/", "http://localhost");
  const room = requestUrl.pathname.split("/").filter(Boolean).pop() ?? "";
  const accessToken = requestUrl.searchParams.get("access");
  const shareToken = requestUrl.searchParams.get("share");

  let role = null;
  try {
    if (room) role = await resolveRole(room, { accessToken, shareToken });
  } catch (err) {
    // 조회 실패는 권한 없음으로 처리한다 — Supabase 장애 시 열리는 편보다 닫히는 편이 낫다.
    console.error("[auth]", err);
  }
  if (!role) {
    reject(socket, 401, "Unauthorized");
    return;
  }

  if ((rooms.get(room)?.size ?? 0) >= MAX_PEERS_PER_ROOM) {
    reject(socket, 503, "Service Unavailable");
    return;
  }

  socket.removeListener("error", onSocketError);
  wss.handleUpgrade(req, socket, head, (ws) => {
    ws.room = room;
    ws.role = role;
    wss.emit("connection", ws, req);
  });
});

wss.on("connection", (ws) => {
  const room = ws.room;
  let peers = rooms.get(room);
  if (!peers) {
    peers = new Set();
    rooms.set(room, peers);
  }
  peers.add(ws);

  ws.isAlive = true;
  ws.on("pong", () => {
    ws.isAlive = true;
  });

  ws.on("message", (data) => {
    // view는 커서만 공유하고 문서 변경은 중계하지 않는다. UI의 canEdit 차단과 같은 규칙을
    // 서버에서 한 번 더 강제하는 지점 — 클라이언트 코드를 실행하지 않는 접속자를 막는다.
    if (ws.role === "view" && isDocumentWrite(data)) return;
    for (const peer of peers) {
      if (peer !== ws && peer.readyState === peer.OPEN) peer.send(data);
    }
  });

  ws.on("close", () => {
    peers.delete(ws);
    if (peers.size === 0) rooms.delete(room);
  });
});

// 끊긴 커넥션은 close 이벤트 없이 남을 수 있어 rooms에 영원히 누적된다 — ping 무응답 시 강제 종료.
const heartbeat = setInterval(() => {
  for (const ws of wss.clients) {
    if (!ws.isAlive) {
      ws.terminate();
      continue;
    }
    ws.isAlive = false;
    ws.ping();
  }
}, PING_INTERVAL_MS);
wss.on("close", () => clearInterval(heartbeat));

server.listen(PORT, () => {
  if (!SUPABASE_URL || !SUPABASE_KEY) {
    console.warn(
      "[yjs] Supabase 환경변수 없음 — 공개 room 외 모든 접속을 거부합니다",
    );
  }
  console.log(`y-websocket server on :${PORT}`);
});
