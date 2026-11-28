
import { NextResponse } from "next/server";
import { z } from "zod";
import { db } from "@/lib/db";
import { guard, isErr } from "@/lib/auth";
import { judge, supported } from "@/lib/judge0";
import {
  applySolve,
  isUnlocked,
  nextProblem,
} from "@/lib/gamification";

const schema = z.object({
  problemId: z.number().int().positive(),
  language: z.string(),
  code: z.string().min(1).max(20000),
});

export async function POST(req: Request) {
  const u = await guard();

  if (isErr(u)) return u;

  // Validate request JSON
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

  const { problemId, language, code } = p.data;

  try {
    const problem = await db.problem.findFirst({
      where: {
        id: problemId,
        active: true,
      },
      include: {
        testCases: {
          orderBy: { id: "asc" },
        },
      },
    });

    if (!problem || !problem.testCases.length) {
      return NextResponse.json(
        { error: "Problem not found or has no test cases" },
        { status: 404 }
      );
    }

    if (!(await isUnlocked(u.id, problem))) {
      return NextResponse.json(
        { error: "Level locked" },
        { status: 403 }
      );
    }

    // Execute every configured test case, including hidden tests.
    // Infrastructure errors must NOT become wrong answers.
    let r;

    try {
      r = await judge(
        code,
        language,
        problem.testCases.map((test) => ({
          input: test.input,
          expectedOutput: test.expectedOutput,
        }))
      );
    } catch (error) {
      console.error("Judge0 execution error:", error);

      return NextResponse.json(
        {
          error: "Code judging service unavailable. Please try again.",
          status: "JUDGE_ERROR",
        },
        { status: 503 }
      );
    }

    // Never award rewards unless every test passed.
    const accepted =
      r.status === "ACCEPTED" &&
      r.passed === r.total &&
      r.total === problem.testCases.length;

    const finalStatus = accepted ? "ACCEPTED" : r.status;

    // Store completed submission.
    await db.submission.create({
      data: {
        userId: u.id,
        problemId,
        language,
        code,
        status: finalStatus,
        passed: r.passed,
        total: r.total,
        executionTime: r.time,
        memoryUsed: r.memory,
      },
    });

    // Increment attempts only for completed evaluations.
    const prog = await db.userProblem.upsert({
      where: {
        userId_problemId: {
          userId: u.id,
          problemId,
        },
      },
      create: {
        userId: u.id,
        problemId,
        attempts: 1,
      },
      update: {
        attempts: {
          increment: 1,
        },
      },
    });

    if (!accepted) {
      return NextResponse.json({
        status: finalStatus,
        passed: r.passed,
        total: r.total,
        attempts: prog.attempts,
      });
    }

    // Rewards are handled by the existing gamification engine.
    const reward = await applySolve(u.id, problem);

    return NextResponse.json({
      status: "ACCEPTED",
      passed: r.passed,
      total: r.total,
      attempts: prog.attempts,
      ...reward,
      nextProblem: await nextProblem(problem),
    });

  } catch (error) {
    console.error("Submission processing error:", error);

    return NextResponse.json(
      { error: "Unable to process submission" },
      { status: 500 }
    );
  }
}
