"use client";

import { FormEvent, useState } from "react";

type Language = "en" | "fr" | "vi";

const copy = {
  en: {
    eyebrow: "TUI NAIL SPA · CALLER DETAILS",
    title: "Let’s get your details right.",
    intro: "Our voice assistant is listening on your call. Confirm your name and phone number so we can help you accurately.",
    name: "Your Name",
    phone: "Phone Number",
    submit: "Confirm & Send to Assistant",
    sending: "Sending your details…",
    privacy: "Your details are used to help with this call and booking.",
    successTitle: "Thank you!",
    success: "Our voice assistant now has your exact details — please continue speaking on the call.",
    error: "We couldn’t save your details. Please check your connection and try again.",
    invalid: "This verification link is incomplete. Please ask the voice assistant to send it again.",
  },
  fr: {
    eyebrow: "TUI NAIL SPA · VOS COORDONNÉES",
    title: "Vérifions vos coordonnées.",
    intro: "Notre assistant vocal est en ligne avec vous. Confirmez votre nom et votre numéro pour que nous puissions vous aider correctement.",
    name: "Votre nom",
    phone: "Téléphone",
    submit: "Confirmer et envoyer à l’assistant",
    sending: "Envoi de vos coordonnées…",
    privacy: "Vos coordonnées servent à vous aider pendant cet appel et votre réservation.",
    successTitle: "Merci !",
    success: "Notre assistant vocal connaît maintenant vos coordonnées exactes — veuillez continuer à parler pendant l’appel.",
    error: "Impossible d’enregistrer vos coordonnées. Vérifiez votre connexion et réessayez.",
    invalid: "Ce lien de vérification est incomplet. Demandez à l’assistant vocal de vous le renvoyer.",
  },
  vi: {
    eyebrow: "TUI NAIL SPA · THÔNG TIN NGƯỜI GỌI",
    title: "Hãy xác nhận thông tin của bạn.",
    intro: "Trợ lý giọng nói đang nghe cuộc gọi của bạn. Hãy xác nhận tên và số điện thoại để chúng tôi hỗ trợ chính xác.",
    name: "Tên của bạn",
    phone: "Số điện thoại",
    submit: "Xác nhận và gửi cho trợ lý",
    sending: "Đang gửi thông tin…",
    privacy: "Thông tin của bạn chỉ được dùng để hỗ trợ cuộc gọi và đặt lịch này.",
    successTitle: "Cảm ơn bạn!",
    success: "Trợ lý giọng nói đã nhận được thông tin chính xác — vui lòng tiếp tục nói trong cuộc gọi.",
    error: "Không thể lưu thông tin. Vui lòng kiểm tra kết nối và thử lại.",
    invalid: "Liên kết xác minh chưa đầy đủ. Vui lòng yêu cầu trợ lý gửi lại liên kết.",
  },
} satisfies Record<Language, Record<string, string>>;

export function CallerVerificationForm({ callId, initialPhone }: { callId: string; initialPhone: string }) {
  const [language, setLanguage] = useState<Language>("en");
  const [name, setName] = useState("");
  const [phone, setPhone] = useState(initialPhone);
  const [error, setError] = useState("");
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [isSubmitted, setIsSubmitted] = useState(false);
  const text = copy[language];
  const hasValidLink = Boolean(callId && initialPhone);

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!hasValidLink || isSubmitting) return;

    setIsSubmitting(true);
    setError("");
    try {
      const response = await fetch("/api/retell/nail/verify-caller", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ call_id: callId, customer_name: name, customer_phone: phone }),
      });
      const result = await response.json().catch(() => null) as { ok?: boolean } | null;
      if (!response.ok || !result?.ok) throw new Error("Verification failed");
      setIsSubmitted(true);
    } catch {
      setError(text.error);
    } finally {
      setIsSubmitting(false);
    }
  }

  return (
    <main lang={language} className="caller-verification-page font-sans">
      <section className="caller-verification-card" aria-labelledby="verify-title">
        <header className="caller-verification-header">
          <a className="caller-verification-brand" href="https://book.tuinailspa.ca" aria-label="Tui Nail Spa home">
            <span className="caller-verification-brand-mark" aria-hidden="true">T</span>
            <span>TUI NAIL SPA</span>
          </a>
          <nav className="caller-verification-languages font-mono" aria-label="Choose language">
            {(["en", "fr", "vi"] as const).map((option) => (
              <button
                key={option}
                type="button"
                lang={option}
                aria-pressed={language === option}
                className={language === option ? "caller-verification-active-language" : undefined}
                onClick={() => setLanguage(option)}
              >
                {option.toUpperCase()}
              </button>
            ))}
          </nav>
        </header>

        {isSubmitted ? (
          <div className="caller-verification-success-state" role="status" aria-live="polite">
            <span className="caller-verification-checkmark" aria-hidden="true">✓</span>
            <p className="caller-verification-eyebrow">{text.eyebrow}</p>
            <h1 id="verify-title" className="caller-verification-title font-serif">{text.successTitle}</h1>
            <p className="caller-verification-description">{text.success}</p>
          </div>
        ) : (
          <>
            <div className="caller-verification-intro">
              <p className="caller-verification-eyebrow">{text.eyebrow}</p>
              <h1 id="verify-title" className="caller-verification-title font-serif">{text.title}</h1>
              <p className="caller-verification-description">{text.intro}</p>
            </div>

            {hasValidLink ? (
              <form className="caller-verification-form" onSubmit={handleSubmit}>
                <label className="caller-verification-field">
                  <span>{text.name}</span>
                  <input
                    autoFocus
                    autoComplete="name"
                    required
                    minLength={2}
                    maxLength={120}
                    value={name}
                    onChange={(event) => setName(event.target.value)}
                  />
                </label>
                <label className="caller-verification-field">
                  <span>{text.phone}</span>
                  <input
                    type="tel"
                    inputMode="tel"
                    autoComplete="tel"
                    required
                    maxLength={50}
                    value={phone}
                    onChange={(event) => setPhone(event.target.value)}
                  />
                </label>
                {error ? <p className="caller-verification-error" role="alert">{error}</p> : null}
                <button className="caller-verification-submit" type="submit" disabled={isSubmitting}>
                  {isSubmitting ? text.sending : text.submit}
                  <span aria-hidden="true">→</span>
                </button>
                <p className="caller-verification-privacy">{text.privacy}</p>
              </form>
            ) : (
              <p className="caller-verification-error" role="alert">{text.invalid}</p>
            )}
          </>
        )}
      </section>
      <p className="caller-verification-footer">Tui Nail Spa · Montréal</p>
    </main>
  );
}
