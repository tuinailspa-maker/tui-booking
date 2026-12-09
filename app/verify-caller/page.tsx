"use client";

import React, { useState, Suspense } from "react";
import { useSearchParams } from "next/navigation";

type Lang = "en" | "fr" | "vi";

const TEXT: Record<
  Lang,
  {
    title: string;
    subtitle: string;
    nameLabel: string;
    namePlaceholder: string;
    phoneLabel: string;
    phonePlaceholder: string;
    phoneHelp: string;
    btn: string;
    sending: string;
    doneTitle: string;
    doneText: string;
    missing: string;
    invalidLink: string;
    error: string;
  }
> = {
  en: {
    title: "Name & Phone",
    subtitle: "Enter your name and phone number so we can look up or create your profile.",
    nameLabel: "Name",
    namePlaceholder: "e.g., Minh Nguyen",
    phoneLabel: "Phone",
    phonePlaceholder: "+1 514 000 0000",
    phoneHelp: "Use the same number that received this text.",
    btn: "Confirm",
    sending: "Sending...",
    doneTitle: "Got it!",
    doneText: "Your details are confirmed. Continue on the call so the assistant can check your booking history.",
    missing: "Please enter your name.",
    invalidLink: "This verification link is incomplete or expired. Please ask the voice assistant to send a new text.",
    error: "We couldn’t confirm your details. Please check your connection and try again."
  },
  fr: {
    title: "Nom & Téléphone",
    subtitle: "Entrez votre nom et votre numéro de téléphone pour vérifier ou créer votre dossier.",
    nameLabel: "Nom",
    namePlaceholder: "ex. : Minh Nguyen",
    phoneLabel: "Téléphone",
    phonePlaceholder: "+1 514 000 0000",
    phoneHelp: "Utilisez le même numéro que celui qui a reçu ce SMS.",
    btn: "Confirmer",
    sending: "Envoi...",
    doneTitle: "C'est noté !",
    doneText: "Vos coordonnées sont confirmées. Continuez l’appel afin que l’assistant vérifie votre historique de réservation.",
    missing: "Veuillez entrer votre nom.",
    invalidLink: "Ce lien de vérification est incomplet ou expiré. Demandez un nouveau texto à l’assistant vocal.",
    error: "Impossible de confirmer vos coordonnées. Vérifiez votre connexion et réessayez."
  },
  vi: {
    title: "Tên họ & Số phone",
    subtitle: "Nhập tên họ và số phone để hệ thống tìm hoặc tạo hồ sơ cho bạn.",
    nameLabel: "Tên họ",
    namePlaceholder: "VD: Minh",
    phoneLabel: "Số phone",
    phonePlaceholder: "+1 514 000 0000",
    phoneHelp: "Vui lòng dùng số điện thoại đã nhận tin nhắn này.",
    btn: "Xác nhận",
    sending: "Đang gửi...",
    doneTitle: "Đã nhận!",
    doneText: "Thông tin đã được xác nhận. Bạn tiếp tục cuộc gọi để trợ lý kiểm tra lịch sử đặt lịch nhé.",
    missing: "Vui lòng nhập tên của bạn.",
    invalidLink: "Liên kết xác minh không đầy đủ hoặc đã hết hạn. Vui lòng yêu cầu trợ lý gửi tin nhắn mới.",
    error: "Không thể xác nhận thông tin. Vui lòng kiểm tra kết nối và thử lại."
  },
};

function PopupForm() {
  const params = useSearchParams();
  const queryLanguage = (params.get("language") ?? params.get("lang") ?? "vi").toLowerCase();
  const [lang, setLang] = useState<Lang>(
    ["en", "fr", "vi"].includes(queryLanguage) ? queryLanguage as Lang : "vi"
  );
  const callId = params.get("call_id") || "";
  const verificationToken = params.get("verification_token") || "";
  const [name, setName] = useState("");
  const [phone] = useState(() => params.get("caller_phone") || params.get("phone") || "");
  const [loading, setLoading] = useState(false);
  const [done, setDone] = useState(false);
  const [err, setErr] = useState("");

  const t = TEXT[lang];
  const hasValidLink = Boolean(callId && verificationToken && phone);

  async function onSubmit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    setErr("");
    if (!hasValidLink) {
      setErr(t.invalidLink);
      return;
    }
    if (!name.trim()) {
      setErr(t.missing);
      return;
    }
    setLoading(true);
    try {
      const res = await fetch("/api/verify-caller", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          call_id: callId,
          customer_name: name.trim(),
          caller_phone: phone.trim(),
          language: lang,
          verification_token: verificationToken,
        }),
      });
      const data = await res.json().catch(() => null) as { ok?: boolean } | null;
      if (!res.ok || !data?.ok) throw new Error("verification_failed");
      setDone(true);
    } catch {
      setErr(t.error);
    } finally {
      setLoading(false);
    }
  }

  return (
    <div lang={lang} className="min-h-dvh bg-slate-900/75 flex items-center justify-center p-4">
      <div className="w-full max-w-sm rounded-2xl bg-white p-5 shadow-xl space-y-4">
        <div className="flex items-center justify-between">
          <span className="text-xs font-semibold text-slate-500">Tui Nail &amp; Spa</span>
          <div className="inline-flex rounded-lg bg-slate-100 p-0.5">
            {(["en", "fr", "vi"] as Lang[]).map((l) => (
              <button
                key={l}
                type="button"
                onClick={() => setLang(l)}
                className={`px-2 py-1 text-xs font-semibold rounded-md ${
                  lang === l ? "bg-slate-900 !text-white" : "text-slate-600"
                }`}
              >
                {l.toUpperCase()}
              </button>
            ))}
          </div>
        </div>

        {done ? (
          <div className="rounded-xl bg-emerald-50 p-4 text-center space-y-1" role="status" aria-live="polite">
            <div className="text-base font-bold text-emerald-900">{t.doneTitle}</div>
            <div className="text-sm text-emerald-800">{t.doneText}</div>
            <div className="text-xs text-emerald-700 pt-1">
              {name} · {phone}
            </div>
          </div>
        ) : !hasValidLink ? (
          <div className="rounded-xl bg-red-50 p-4 text-sm text-red-800" role="alert">
            {t.invalidLink}
          </div>
        ) : (
          <form onSubmit={onSubmit} className="space-y-3">
            <div>
              <h1 className="text-lg font-bold text-slate-900">{t.title}</h1>
              <p className="text-xs text-slate-600 mt-0.5">{t.subtitle}</p>
            </div>

            <div>
              <label htmlFor="verification-name" className="block text-xs font-medium text-slate-700 mb-1">
                {t.nameLabel}
              </label>
              <input
                id="verification-name"
                type="text"
                autoFocus
                autoComplete="name"
                required
                minLength={2}
                maxLength={120}
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder={t.namePlaceholder}
                aria-invalid={Boolean(err)}
                className="w-full rounded-xl border border-slate-300 px-3 py-2 text-sm text-slate-900"
              />
            </div>

            <div>
              <label htmlFor="verification-phone" className="block text-xs font-medium text-slate-700 mb-1">
                {t.phoneLabel}
              </label>
              <input
                id="verification-phone"
                type="tel"
                autoComplete="tel"
                value={phone}
                readOnly
                aria-describedby="verification-phone-help"
                placeholder={t.phonePlaceholder}
                className="w-full rounded-xl border border-slate-300 bg-slate-50 px-3 py-2 text-sm text-slate-900"
              />
              <p id="verification-phone-help" className="mt-1 text-xs text-slate-500">{t.phoneHelp}</p>
            </div>

            {err && <p className="text-xs text-red-600" role="alert">{err}</p>}

            <button
              type="submit"
              disabled={loading}
              className="w-full rounded-xl bg-slate-900 py-2.5 text-sm font-semibold !text-white disabled:opacity-50"
            >
              {loading ? t.sending : t.btn}
            </button>
          </form>
        )}
      </div>
    </div>
  );
}

export default function VerifyCallerPage() {
  return (
    <Suspense fallback={<div className="p-4 text-center text-sm">Loading...</div>}>
      <PopupForm />
    </Suspense>
  );
}
