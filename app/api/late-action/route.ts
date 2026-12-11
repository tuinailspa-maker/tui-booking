import { NextResponse } from "next/server";
import {
  BOOKING_URL,
  claimLateAction,
  executeLateAction,
  finishLateAction,
  isLateActionTokenValid,
  notifyOwnerLateAction,
  releaseLateAction,
  type LateAction,
} from "@/data/lateActions";

export const maxDuration = 60;
const BOOKING_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const ACTIONS = new Set<LateAction>(["push15", "cancel", "rebook"]);
const noStore = { "Cache-Control": "no-store, max-age=0" };

function parseCredentials(value: unknown) {
  if (!value || typeof value !== "object") return null;
  const input = value as Record<string, unknown>;
  const id = typeof input.id === "string" ? input.id : typeof input.booking_id === "string" ? input.booking_id : "";
  const token = typeof input.t === "string" ? input.t : typeof input.token === "string" ? input.token : "";
  if (!BOOKING_ID_PATTERN.test(id) || token.length < 32 || token.length > 128) return null;
  return { id, token };
}

export async function GET(request: Request) {
  const url = new URL(request.url);
  const credentials = parseCredentials({
    id: url.searchParams.get("id") ?? url.searchParams.get("booking_id"),
    t: url.searchParams.get("t"),
    token: url.searchParams.get("token"),
  });
  if (!credentials) return NextResponse.json({ valid: false }, { status: 400, headers: noStore });
  try {
    const valid = await isLateActionTokenValid(credentials.id, credentials.token);
    return NextResponse.json({ valid }, { status: valid ? 200 : 410, headers: noStore });
  } catch (error) {
    console.error("Late action validation failed:", error instanceof Error ? error.message : error);
    return NextResponse.json({ valid: false, error: "Service temporarily unavailable." }, { status: 503, headers: noStore });
  }
}

export async function POST(request: Request) {
  const body = await request.json().catch(() => null);
  const credentials = parseCredentials(body);
  const action = body && typeof body === "object" ? (body as Record<string, unknown>).action : null;
  if (!credentials || typeof action !== "string" || !ACTIONS.has(action as LateAction)) {
    return NextResponse.json({ error: "Invalid request." }, { status: 400, headers: noStore });
  }
  const selectedAction = action as LateAction;
  try {
    if (!(await claimLateAction(credentials.id, selectedAction, credentials.token))) {
      return NextResponse.json({ error: "This link has expired or has already been used.", code: "LINK_UNAVAILABLE" }, { status: 410, headers: noStore });
    }
    let result: Awaited<ReturnType<typeof executeLateAction>>;
    try {
      result = await executeLateAction(credentials.id, selectedAction);
    } catch (error) {
      await releaseLateAction(credentials.id, selectedAction).catch(() => undefined);
      if (error instanceof Error && error.message === "NEXT_SLOT_UNAVAILABLE") {
        return NextResponse.json({
          error: "The +15-minute time is currently full. Please choose another time or book a new appointment. / Le créneau +15 minutes est complet. Choisissez une autre heure ou prenez un nouveau rendez-vous.",
          code: "NEXT_SLOT_UNAVAILABLE",
        }, { status: 409, headers: noStore });
      }
      if (error instanceof Error && ["APPOINTMENT_CHANGED", "APPOINTMENT_INACTIVE"].includes(error.message)) {
        return NextResponse.json({
          error: "This appointment has already been changed or cancelled. Please refresh the link or contact the salon. / Ce rendez-vous a déjà été modifié ou annulé. Actualisez le lien ou contactez le salon.",
          code: error.message,
        }, { status: 409, headers: noStore });
      }
      throw error;
    }
    await finishLateAction(credentials.id, selectedAction).catch((error) => {
      console.error("Late action completion record failed:", error instanceof Error ? error.message : error);
    });
    const status = selectedAction === "push15"
      ? `✅ Khách đã dời hẹn +15 phút trên Square / Guest moved appointment +15 minutes on Square.`
      : selectedAction === "cancel"
        ? `✅ Khách đã hủy hẹn trên Square / Guest cancelled the Square appointment.`
        : `✅ Khách đã chọn đặt lại; lịch trễ đã hủy trên Square / Guest chose to rebook; late appointment cancelled on Square.`;
    await notifyOwnerLateAction(credentials.id, status);
    return NextResponse.json({ success: true, action: selectedAction, message: result.message, redirectUrl: selectedAction === "rebook" ? BOOKING_URL : undefined }, { headers: noStore });
  } catch (error) {
    console.error("Late action failed:", error instanceof Error ? error.message : error);
    return NextResponse.json({ error: "We could not update this appointment. Please contact the salon. / Impossible de modifier ce rendez-vous. Veuillez contacter le salon." }, { status: 502, headers: noStore });
  }
}
