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
    btn: string;
    sending: string;
    doneTitle: string;
    doneText: string;
    missing: string;
  }
> = {
  en: {
    title: "Name & Phone",
    subtitle: "Enter your name and phone number so we can look up or create your profile.",
    nameLabel: "Name",
    namePlaceholder: "e.g., Minh Nguyen",
    phoneLabel: "Phone",
    phonePlaceholder: "+1 514 000 0000",
    btn: "Confirm",
    sending: "Sending...",
    doneTitle: "Got it!",
    doneText: "Please continue on the call.",
    missing: "Please enter both name and phone.",
  },
  fr: {
    title: "Nom & Téléphone",
    subtitle: "Entrez votre nom et votre numéro de téléphone pour vérifier ou créer votre dossier.",
    nameLabel: "Nom",
    namePlaceholder: "ex. : Minh Nguyen",
    phoneLabel: "Téléphone",
    phonePlaceholder: "+1 514 000 0000",
    btn: "Confirmer",
    sending: "Envoi...",
    doneTitle: "C'est noté !",
    doneText: "Vous pouvez continuer l'appel.",
    missing: "Veuillez entrer le nom et le téléphone.",
  },
  vi: {
    title: "Tên họ & Số phone",
    subtitle: "Nhập tên họ và số phone để hệ thống tìm hoặc tạo hồ sơ cho bạn.",
    nameLabel: "Tên họ",
    namePlaceholder: "VD: Minh",
    phoneLabel: "Số phone",
    phonePlaceholder: "+1 514 000 0000",
    btn: "Xác nhận",
    sending: "Đang gửi...",
    doneTitle: "Đã nhận!",
    doneText: "Bạn tiếp tục nói chuyện trên cuộc gọi nhé.",
    missing: "Vui lòng nhập tên họ và số phone.",
  },
};

function PopupForm() {
  const params = useSearchParams();
  const qLang = (params.get("lang") as Lang) || "vi";
  const [lang, setLang] = useState<Lang>(
    ["en", "fr", "vi"].includes(qLang) ? qLang : "vi"
  );
  const callId = params.get("call_id") || "";
  const [name, setName] = useState("");
  const [phone, setPhone] = useState(() => params.get("phone") || "");
  const [loading, setLoading] = useState(false);
  const [done, setDone] = useState(false);
  const [err, setErr] = useState("");

  const t = TEXT[lang];

  async function onSubmit(e: React.FormEvent) {
    e.preventDefault();
    setErr("");
    if (!name.trim() || !phone.trim()) {
      setErr(t.missing);
      return;
    }
    setLoading(true);
    try {
      const res = await fetch("/api/retell/nail/verify-caller", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          call_id: callId,
          customer_name: name.trim(),
          customer_phone: phone.trim(),
          lang,
        }),
      });
      const data = await res.json();
      if (!res.ok || !data?.ok) {
        throw new Error(data?.error || "Error");
      }
      setDone(true);
    } catch (error) {
      setErr(error instanceof Error ? error.message : "Error");
    } finally {
      setLoading(false);
    }
  }

  return (
    <div className="min-h-dvh bg-slate-900/75 flex items-center justify-center p-4">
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
          <div className="rounded-xl bg-emerald-50 p-4 text-center space-y-1">
            <div className="text-base font-bold text-emerald-900">{t.doneTitle}</div>
            <div className="text-sm text-emerald-800">{t.doneText}</div>
            <div className="text-xs text-emerald-700 pt-1">
              {name} · {phone}
            </div>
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
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder={t.namePlaceholder}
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
                value={phone}
                onChange={(e) => setPhone(e.target.value)}
                placeholder={t.phonePlaceholder}
                className="w-full rounded-xl border border-slate-300 px-3 py-2 text-sm text-slate-900"
              />
            </div>

            {err && <p className="text-xs text-red-600">{err}</p>}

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
