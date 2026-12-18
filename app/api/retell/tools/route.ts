import { handleCancelNailBooking } from "@/app/api/retell/nail/cancel/route";
import { timingSafeEqual } from "node:crypto";
import { POST as lookupCustomerHistory } from "../nail/history/route";
import { POST as checkNailAvailability } from "../nail/availability/route";
import { POST as createNailBooking } from "../nail/book/route";
import { POST as logCallbackRequest } from "../nail/callback/route";

export const maxDuration = 10;

const MAX_BODY_BYTES = 64 * 1024;
const TOOL_TIMEOUT_MS = 8_000;

const TOOL_HANDLERS = {
  lookup_customer_history: { path: "/api/retell/nail/history", handler: lookupCustomerHistory },
  check_nail_availability: { path: "/api/retell/nail/availability", handler: checkNailAvailability },
  create_nail_booking: { path: "/api/retell/nail/book", handler: createNailBooking },
  log_callback_request: { path: "/api/retell/nail/callback", handler: logCallbackRequest },
} as const;

type ToolName = keyof typeof TOOL_HANDLERS;
type JsonObject = Record<string, unknown>;

function asObject(value: unknown): JsonObject | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as JsonObject
    : null;
}

function isAuthorized(request: Request): boolean {
  const expected = process.env.RETELL_WEBHOOK_SECRET?.trim();
  const bearer = request.headers.get("authorization")?.match(/^Bearer\s+(.+)$/i)?.[1];
  const supplied = (
    request.headers.get("x-retell-secret")
    ?? request.headers.get("x-retell-webhook-secret")
    ?? bearer
  )?.trim();
  if (!expected || !supplied) return false;

  const expectedBytes = Buffer.from(expected);
  const suppliedBytes = Buffer.from(supplied);
  return expectedBytes.length === suppliedBytes.length && timingSafeEqual(expectedBytes, suppliedBytes);
}

function parseArguments(value: unknown): JsonObject | null {
  if (typeof value === "string") {
    try {
      return asObject(JSON.parse(value));
    } catch {
      return null;
    }
  }

  return asObject(value);
}

function readToolCall(body: JsonObject): { name: string; args: JsonObject } | null {
  const tool = asObject(body.tool);
  const call = asObject(body.call);
  const functionCall = asObject(body.function);
  const toolCall = asObject(body.tool_call);
  const nestedFunctionCall = asObject(toolCall?.function);

  const name = [
    body.tool_name,
    body.name,
    typeof body.tool === "string" ? body.tool : undefined,
    tool?.name,
    call?.tool_name,
    call?.name,
    functionCall?.name,
    toolCall?.name,
    nestedFunctionCall?.name,
  ].find((value): value is string => typeof value === "string" && value.trim().length > 0)?.trim();

  if (!name) return null;

  const explicitArguments = [
    body.arguments,
    body.args,
    body.parameters,
    tool?.arguments,
    tool?.args,
    call?.arguments,
    call?.args,
    functionCall?.arguments,
    toolCall?.arguments,
    nestedFunctionCall?.arguments,
  ].find((value) => value !== undefined);

  if (explicitArguments !== undefined) {
    const args = parseArguments(explicitArguments);
    return args ? { name, args } : null;
  }

  const args = { ...body };
  for (const key of ["tool_name", "name", "tool", "call", "function", "tool_call"]) {
    delete args[key];
  }

  return { name, args };
}

function jsonError(error: string, status: number) {
  return Response.json({ ok: false, error }, { status });
}

function emptyCustomerHistory() {
  return Response.json({ ok: true, customer: null, history: [], isNewCustomer: true });
}

export async function POST(request: Request) {
  if (!isAuthorized(request)) return jsonError("Unauthorized", 401);

  const declaredLength = Number(request.headers.get("content-length") ?? 0);
  if (Number.isFinite(declaredLength) && declaredLength > MAX_BODY_BYTES) {
    return jsonError("Request body is too large.", 413);
  }

  let body: JsonObject;
  try {
    const raw = await request.text();
    if (Buffer.byteLength(raw, "utf8") > MAX_BODY_BYTES) return jsonError("Request body is too large.", 413);
    const parsed = asObject(JSON.parse(raw));
    if (!parsed) return jsonError("Request body must be a JSON object.", 400);
    body = parsed;
  } catch {
    return jsonError("Request body must be valid JSON.", 400);
  }

  const toolCall = readToolCall(body);
  if (!toolCall) return jsonError("Tool name or arguments are invalid.", 400);
  if (!Object.hasOwn(TOOL_HANDLERS, toolCall.name)) return jsonError("Unsupported tool name.", 400);

  const toolName = toolCall.name as ToolName;
  if (toolName === "create_nail_booking" && "test_mode" in toolCall.args) {
    return jsonError("test_mode is not supported through the Retell tools endpoint.", 400);
  }

  const secret = process.env.RETELL_WEBHOOK_SECRET?.trim();
  if (!secret) return jsonError("Unauthorized", 401);

  const { handler, path } = TOOL_HANDLERS[toolName];
  const controller = new AbortController();
  let timeout: ReturnType<typeof setTimeout> | undefined;

  try {
    const internalRequest = new Request(new URL(path, request.url), {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-retell-webhook-secret": secret,
      },
      body: JSON.stringify(toolCall.args),
      signal: controller.signal,
    });

    const timeoutResponse = new Promise<Response>((resolve) => {
      timeout = setTimeout(() => {
        controller.abort();
        resolve(jsonError("Tool execution timed out.", 504));
      }, TOOL_TIMEOUT_MS);
    });

    const responsePromise = handler(internalRequest).then(async (response) => {
      if (toolName !== "lookup_customer_history" || response.status < 400) return response;
      const payload = asObject(await response.clone().json().catch(() => null));
      if (typeof payload?.error === "string" && /^resource not found\.?$/i.test(payload.error.trim())) {
        return emptyCustomerHistory();
      }
      return response;
    });

    return await Promise.race([responsePromise, timeoutResponse]);
  } catch {
    return jsonError("Tool execution failed.", 500);
  } finally {
    if (timeout) clearTimeout(timeout);
  }
}
