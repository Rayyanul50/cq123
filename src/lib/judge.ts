
const LANG: Record<string, number> = {
  python: 71,
  cpp: 54,
  java: 62,
};

export const supported = (language: string) =>
  Object.prototype.hasOwnProperty.call(LANG, language);

export type CaseResult = {
  passed: boolean;
  status: string;
  stdout: string;
  time: number | null;
  memory: number | null;
};

type JudgeStatus =
  | "ACCEPTED"
  | "WRONG_ANSWER"
  | "TIME_LIMIT"
  | "COMPILE_ERROR"
  | "RUNTIME_ERROR"
  | "JUDGE_ERROR";

type JudgeResponse = {
  token?: string;
  status?: {
    id?: number;
    description?: string;
  };
  stdout?: string | null;
  stderr?: string | null;
  compile_output?: string | null;
  message?: string | null;
  time?: string | number | null;
  memory?: number | null;
};

const STATUS: Record<number, JudgeStatus> = {
  3: "ACCEPTED",
  4: "WRONG_ANSWER",
  5: "TIME_LIMIT",
  6: "COMPILE_ERROR",
  7: "RUNTIME_ERROR",
  8: "RUNTIME_ERROR",
  9: "RUNTIME_ERROR",
  10: "RUNTIME_ERROR",
  11: "RUNTIME_ERROR",
  12: "RUNTIME_ERROR",
  13: "JUDGE_ERROR",
  14: "RUNTIME_ERROR",
};

const POLL_INTERVAL = 1000;
const MAX_WAIT = 30000;

function normalizeOutput(value: string | null | undefined) {
  return (value ?? "")
    .replace(/\r\n/g, "\n")
    .trim();
}

function getHeaders() {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
  };

  if (process.env.JUDGE0_API_KEY) {
    headers["X-RapidAPI-Key"] =
      process.env.JUDGE0_API_KEY;

    if (process.env.JUDGE0_API_HOST) {
      headers["X-RapidAPI-Host"] =
        process.env.JUDGE0_API_HOST;
    }
  }

  if (process.env.JUDGE0_AUTH_TOKEN) {
    headers["X-Auth-Token"] =
      process.env.JUDGE0_AUTH_TOKEN;
  }

  return headers;
}

async function request(
  url: string,
  options: RequestInit = {}
): Promise<JudgeResponse> {
  let response: Response;

  try {
    response = await fetch(url, {
      ...options,
      headers: {
        ...getHeaders(),
        ...(options.headers ?? {}),
      },
      signal: AbortSignal.timeout(10000),
      cache: "no-store",
    });
  } catch (error) {
    throw new Error(
      `Judge0 connection failed: ${
        error instanceof Error
          ? error.message
          : "Unknown error"
      }`
    );
  }

  if (!response.ok) {
    const details = await response.text().catch(() => "");

    throw new Error(
      `Judge0 HTTP ${response.status}: ${details.slice(0, 300)}`
    );
  }

  try {
    return await response.json();
  } catch {
    throw new Error("Judge0 returned invalid JSON.");
  }
}

async function createSubmission(
  code: string,
  languageId: number,
  stdin: string,
  expected: string
): Promise<string> {
  const baseUrl = process.env.JUDGE0_URL?.replace(/\/+$/, "");

  if (!baseUrl) {
    throw new Error("Judge0 is not configured.");
  }

  const result = await request(
    `${baseUrl}/submissions?base64_encoded=false&wait=false`,
    {
      method: "POST",
      body: JSON.stringify({
        source_code: code,
        language_id: languageId,
        stdin,
        expected_output: expected,
        cpu_time_limit: 2,
        memory_limit: 128000,
      }),
    }
  );

  if (!result.token) {
    throw new Error("Judge0 did not return a submission token.");
  }

  return result.token;
}

async function getSubmission(
  token: string
): Promise<JudgeResponse> {
  const baseUrl = process.env.JUDGE0_URL?.replace(/\/+$/, "");

  if (!baseUrl) {
    throw new Error("Judge0 is not configured.");
  }

  return request(
    `${baseUrl}/submissions/${encodeURIComponent(token)}?base64_encoded=false&fields=stdout,stderr,compile_output,message,status,time,memory`
  );
}

async function waitForResult(
  token: string
): Promise<JudgeResponse> {
  const start = Date.now();

  while (Date.now() - start < MAX_WAIT) {
    const result = await getSubmission(token);

    const statusId = result.status?.id;

    if (typeof statusId !== "number") {
      throw new Error("Invalid Judge0 execution status.");
    }

    // 1 = In Queue, 2 = Processing
    if (statusId !== 1 && statusId !== 2) {
      return result;
    }

    await new Promise((resolve) =>
      setTimeout(resolve, POLL_INTERVAL)
    );
  }

  throw new Error("Judge0 execution timed out while waiting for results.");
}

async function runOne(
  code: string,
  language: string,
  stdin: string,
  expected: string
): Promise<CaseResult> {
  if (!supported(language)) {
    throw new Error(`Unsupported language: ${language}`);
  }

  const token = await createSubmission(
    code,
    LANG[language],
    stdin,
    expected
  );

  const result = await waitForResult(token);

  const statusId = result.status?.id;

  if (typeof statusId !== "number") {
    throw new Error("Judge0 returned an invalid status.");
  }

  const status = STATUS[statusId];

  if (!status) {
    throw new Error(`Unknown Judge0 status: ${statusId}`);
  }

  if (status === "JUDGE_ERROR") {
    throw new Error(
      `Judge0 internal error: ${result.message ?? "Unknown error"}`
    );
  }

  const stdout = result.stdout ?? "";

  // Judge0 must report Accepted AND actual output must match.
  const outputMatches =
    normalizeOutput(stdout) === normalizeOutput(expected);

  const passed =
    status === "ACCEPTED" && outputMatches;

  return {
    passed,
    status: passed
      ? "ACCEPTED"
      : status === "ACCEPTED"
        ? "WRONG_ANSWER"
        : status,
    stdout:
      stdout ||
      result.compile_output ||
      result.stderr ||
      result.message ||
      "",
    time:
      result.time != null
        ? Number(result.time)
        : null,
    memory:
      result.memory != null
        ? Number(result.memory)
        : null,
  };
}

export async function judge(
  code: string,
  language: string,
  cases: {
    input: string;
    expectedOutput: string;
  }[]
) {
  if (!supported(language)) {
    throw new Error(`Unsupported language: ${language}`);
  }

  if (!code.trim()) {
    throw new Error("Code cannot be empty.");
  }

  if (!cases.length) {
    throw new Error(
      "No test cases configured. Cannot accept submission."
    );
  }

  const results: CaseResult[] = [];

  // Execute ALL test cases, even after a failure.
  // Infrastructure failures throw instead of producing WRONG_ANSWER.
  for (const testCase of cases) {
    const result = await runOne(
      code,
      language,
      testCase.input,
      testCase.expectedOutput
    );

    results.push(result);
  }

  const passed = results.filter(
    (result) => result.passed
  ).length;

  const firstFail = results.find(
    (result) => !result.passed
  );

  return {
    results,
    passed,
    total: cases.length,

    status: (
      firstFail
        ? firstFail.status
        : "ACCEPTED"
    ) as JudgeStatus,

    time: Math.max(
      0,
      ...results.map((result) => result.time ?? 0)
    ),

    memory: Math.max(
      0,
      ...results.map((result) => result.memory ?? 0)
    ),
  };
}
