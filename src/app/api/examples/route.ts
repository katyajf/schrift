import { NextResponse } from "next/server";
import { z } from "zod";
import { getUserOrNull } from "@/lib/auth";
import { AiError } from "@/lib/ai";
import { fillExampleSentences } from "@/lib/example-sentences";

// Writes example sentences for words that have none, one batch per request.
// A route handler rather than a server action: it can take a while, and server
// actions from one page run one at a time, so it would hold up saving answers.
export const maxDuration = 60;

const Body = z.object({ entryIds: z.array(z.uuid()).max(100).optional() });

export async function POST(request: Request) {
  const user = await getUserOrNull();
  if (!user) return NextResponse.json({ error: "Not signed in" }, { status: 401 });
  const parsed = Body.safeParse(await request.json().catch(() => ({})));
  if (!parsed.success) return NextResponse.json({ error: "Invalid request" }, { status: 400 });

  try {
    return NextResponse.json(await fillExampleSentences(user.supabase, parsed.data.entryIds));
  } catch (error) {
    console.error("fillExampleSentences failed", error);
    const message = error instanceof AiError ? error.message : "Couldn't write sentences.";
    return NextResponse.json({ error: message }, { status: 502 });
  }
}
