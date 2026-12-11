import { timingSafeEqual } from "node:crypto";
import { NextResponse } from "next/server";
import { CANCEL_CALLBACK_PREFIX, PUSH_15_CALLBACK_PREFIX, telegram } from "@/data/lateCheckin";
import { claimLateAction, executeLateAction, finishLateAction, notifyOwnerLateAction, releaseLateAction, type LateAction } from "@/data/lateActions";
import { executeOwnerCheckIn, OWNER_CHECKIN_CALLBACK_PREFIX } from "@/data/ownerCheckin";

type CallbackQuery = {
  id: string;
  data?: string;
  message?: { message_id: number; text?: string; chat?: { id?: number } };
};

function safeEqual(a: string, b: string) {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

const ok = () => NextResponse.json({ ok: true });

export async function POST(request: Request) {
  const webhookSecret = process.env.TELEGRAM_WEBHOOK_SECRET;
  if (!webhookSecret || !safeEqual(request.headers.get("x-telegram-bot-api-secret-token") ?? "", webhookSecret)) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  const ownerChatId = process.env.OWNER_CHAT_ID;
  const update = await request.json().catch(() => null);
  const callback: CallbackQuery | undefined = update?.callback_query;
  if (!callback?.id || !ownerChatId) return ok();

  const chatId = String(callback.message?.chat?.id ?? "");
  if (chatId !== String(ownerChatId)) {
    await telegram("answerCallbackQuery", { callback_query_id: callback.id, text: "Not allowed." }).catch(() => undefined);
    return ok();
  }

  const isCheckIn = callback.data?.startsWith(OWNER_CHECKIN_CALLBACK_PREFIX) ?? false;
  const action: LateAction | null = callback.data?.startsWith(CANCEL_CALLBACK_PREFIX)
    ? "cancel"
    : callback.data?.startsWith(PUSH_15_CALLBACK_PREFIX) ? "push15" : null;
  const prefix = isCheckIn
    ? OWNER_CHECKIN_CALLBACK_PREFIX
    : action === "cancel" ? CANCEL_CALLBACK_PREFIX : PUSH_15_CALLBACK_PREFIX;
  const bookingId = action || isCheckIn ? callback.data!.slice(prefix.length) : "";
  if ((!action && !isCheckIn) || !/^[A-Za-z0-9_-]{1,64}$/.test(bookingId) || !callback.message) {
    await telegram("answerCallbackQuery", { callback_query_id: callback.id, text: "Unknown action." }).catch(() => undefined);
    return ok();
  }

  const originalText = callback.message.text ?? "";
  try {
    if (isCheckIn) {
      const result = await executeOwnerCheckIn(bookingId);
      const status = `✅ Đã Check-in cho ${result.customerName}`;
      await telegram("editMessageText", {
        chat_id: chatId,
        message_id: callback.message.message_id,
        text: `${originalText}\n\n${status}`,
        reply_markup: { inline_keyboard: [[{ text: "📅 Đặt lịch mới / Book again", url: "https://book.tuinailspa.ca" }]] },
      }).catch((error) => console.error("Telegram check-in message update failed:", error instanceof Error ? error.message : error));
      await telegram("answerCallbackQuery", {
        callback_query_id: callback.id,
        text: result.alreadyCheckedIn ? "Already checked in" : "Checked in",
      }).catch(() => undefined);
      return ok();
    }
    if (!action) return ok();
    if (!(await claimLateAction(bookingId, action))) {
      await telegram("answerCallbackQuery", { callback_query_id: callback.id, text: "This appointment action was already completed or is in progress.", show_alert: true }).catch(() => undefined);
      return ok();
    }
    try {
      await executeLateAction(bookingId, action);
    } catch (error) {
      await releaseLateAction(bookingId, action).catch(() => undefined);
      throw error;
    }
    await finishLateAction(bookingId, action).catch((error) => {
      console.error("Telegram late action completion record failed:", error instanceof Error ? error.message : error);
    });
    const status = action === "push15"
      ? "✅ Owner moved the late appointment +15 minutes on Square. / Chủ tiệm đã dời hẹn +15 phút trên Square."
      : "✅ Owner cancelled the late appointment on Square. / Chủ tiệm đã hủy lịch trễ trên Square.";
    await telegram("editMessageText", {
      chat_id: chatId,
      message_id: callback.message.message_id,
      text: `${originalText}\n\n${status}`,
      reply_markup: { inline_keyboard: [[{ text: "📅 Đặt lịch mới / Book again", url: "https://book.tuinailspa.ca" }]] },
    }).catch((error) => console.error("Telegram late message update failed:", error instanceof Error ? error.message : error));
    await notifyOwnerLateAction(bookingId, status);
    await telegram("answerCallbackQuery", { callback_query_id: callback.id, text: action === "push15" ? "Moved +15 minutes" : "Cancelled" }).catch(() => undefined);
  } catch (error) {
    const message = error instanceof Error ? error.message : "Action failed.";
    console.error("Telegram late action failed:", message);
    const translated = message === "NEXT_SLOT_UNAVAILABLE"
      ? "+15-minute time is full. Choose another time or book a new appointment. / Le créneau +15 minutes est complet. Choisissez une autre heure ou prenez un nouveau rendez-vous."
      : ["APPOINTMENT_CHANGED", "APPOINTMENT_INACTIVE"].includes(message)
        ? "This appointment was already changed or cancelled. / Ce rendez-vous a déjà été modifié ou annulé."
        : `Action failed: ${message}`;
    await telegram("answerCallbackQuery", { callback_query_id: callback.id, text: translated.slice(0, 200), show_alert: true }).catch(() => undefined);
  }
  return ok();
}
