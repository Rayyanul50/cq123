
import { NextResponse } from "next/server";
import { z } from "zod";
import { db } from "@/lib/db";
import { guard, isErr } from "@/lib/auth";
import { judge, supported } from "@/lib/judge0";

const schema = z.object({
  problemId: z.number().int().positive(),
  language: z.string(),
  code: z.string().min(1).max(20000),
});

export async function POST(req: Request) {
  const u = await guard();
  if (isErr(u)) return u;

  try {
    let body: unknown;

    try {
      body = await req.json();
    } catch {
      return NextResponse.json(
        { error: "Invalid JSON request" },
        { status: 400 }
      );
    }

    const p = schema.safeParse(body);

    if (!p.success || !supported(p.data.language)) {
      return NextResponse.json(
        { error: "Invalid request" },
        { status: 400 }
      );
    }

    const cases = await db.testCase.findMany({
      where: {
        problemId: p.data.problemId,
        hidden: false,
      },
      orderBy: { id: "asc" },
    });

    if (!cases.length) {
      return NextResponse.json(
        { error: "No sample tests configured" },
        { status: 404 }
      );
    }

    const r = await judge(
      p.data.code,
      p.data.language,
      cases.map((c) => ({
        input: c.input,
        expectedOutput: c.expectedOutput,
      }))
    );

    return NextResponse.json({
      status: r.status,
      passed: r.passed,
      total: r.total,
      results: r.results.map((x, i) => ({
        ...x,
        input: cases[i].input,
        expected: cases[i].expectedOutput,
      })),
    });
  } catch (error) {
    console.error("Code execution failed:", error);

    return NextResponse.json(
      {
        error: "Code execution service unavailable",
        status: "JUDGE_ERROR",
      },
      { status: 503 }
    );
  }
}
