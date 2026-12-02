import { NextResponse } from "next/server";
import { z } from "zod";
import { createClient } from "@/lib/supabase/server";
import { generateMindmap } from "@/lib/ai/gemini";

export const runtime = "nodejs";

const requestSchema = z.object({
  prompt: z
    .string()
    .trim()
    .min(1, "주제를 입력하세요")
    .max(200, "주제가 너무 깁니다 (200자 이내)"),
});

const WINDOW_MS = 60_000;
// 로그인 사용자와 익명(데모 체험)에 다른 상한을 준다. 익명을 아예 막으면 /canvas/demo의
// AI 생성이 죽어 데모 가치가 사라지므로, 막는 대신 좁힌다.
const MAX_PER_WINDOW = { user: 10, anon: 3 };
// 키가 무한히 쌓이지 않도록 이 크기를 넘으면 만료된 항목부터 정리한다.
const MAX_TRACKED_KEYS = 500;

const hits = new Map<string, number[]>();

/**
 * 고정 윈도우 호출 상한. 서버리스 인스턴스 단위 카운터라 전역으로 정확하지는 않지만,
 * 목적은 정확한 과금 통제가 아니라 한 주체가 Gemini 무료 쿼터를 한 번에 태우는 것을 막는 것이다.
 */
function isRateLimited(key: string, limit: number): boolean {
  const now = Date.now();

  if (hits.size > MAX_TRACKED_KEYS) {
    for (const [k, times] of hits) {
      if (times.every((t) => now - t >= WINDOW_MS)) hits.delete(k);
    }
  }

  const recent = (hits.get(key) ?? []).filter((t) => now - t < WINDOW_MS);
  recent.push(now);
  hits.set(key, recent);
  return recent.length > limit;
}

function clientIp(req: Request): string {
  const forwarded = req.headers.get("x-forwarded-for");
  return forwarded?.split(",")[0]?.trim() || "unknown";
}

export async function POST(req: Request) {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();

  const key = user ? `user:${user.id}` : `ip:${clientIp(req)}`;
  const limit = user ? MAX_PER_WINDOW.user : MAX_PER_WINDOW.anon;
  if (isRateLimited(key, limit)) {
    return NextResponse.json(
      { error: "요청이 너무 잦습니다. 잠시 후 다시 시도하세요" },
      { status: 429 },
    );
  }

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json(
      { error: "요청 형식이 올바르지 않습니다" },
      { status: 400 },
    );
  }

  const parsed = requestSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json(
      { error: parsed.error.issues[0]?.message ?? "입력 오류" },
      { status: 400 },
    );
  }

  try {
    const mindmap = await generateMindmap(parsed.data.prompt);
    return NextResponse.json(mindmap);
  } catch (err) {
    // 원문에는 환경변수 미설정 같은 내부 상태가 담긴다 — 로그에만 남기고 응답은 고정 문구로.
    console.error("[ai-generate]", err);
    return NextResponse.json(
      { error: "AI 생성에 실패했습니다" },
      { status: 500 },
    );
  }
}
