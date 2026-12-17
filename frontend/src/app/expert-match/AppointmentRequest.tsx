"use client";
import { useEffect, useState } from "react";
import {
  appointmentTimes,
  requestAppointment,
  customerProof,
  startCustomerEmailVerification,
  confirmCustomerEmailVerification,
} from "@/lib/backend-api";
import type { AssessmentSubmission } from "@/types";

export function VerifyAgain({ email, onVerified }: { email: string; onVerified: () => void }) {
  const [code, setCode] = useState("");
  const [sent, setSent] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  async function verify(send: boolean) {
    setBusy(true);
    setMessage("");
    try {
      if (send) {
        const result = await startCustomerEmailVerification(email);
        if (!result.data.delivered) throw new Error("Could not send a code. Please try again shortly.");
        setSent(true);
        setCode("");
        setMessage("Enter the six digits we sent to your email.");
      } else {
        await confirmCustomerEmailVerification(email, code);
        onVerified();
      }
    } catch (err) {
      setMessage(err instanceof Error ? err.message : "Please try again.");
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="mt-3 space-y-2 text-sm text-slate-800">
      <p>Verify {email} again to continue. Your selections are saved on this page.</p>
      <button type="button" className="text-blue-700 underline" onClick={() => verify(true)} disabled={busy}>
        {sent ? "Resend code" : "Send verification code"}
      </button>
      {sent && (
        <div className="flex flex-wrap gap-2">
          <input
            aria-label="Email verification code"
            inputMode="numeric"
            autoComplete="one-time-code"
            className="w-28 rounded-lg border px-2 py-1"
            value={code}
            onChange={(event) => setCode(event.target.value.replace(/\D/g, "").slice(0, 6))}
          />
          <button
            type="button"
            disabled={busy || code.length !== 6}
            onClick={() => verify(false)}
            className="rounded-lg bg-blue-700 px-3 py-1.5 text-white disabled:opacity-50"
          >
            Verify email
          </button>
        </div>
      )}
      <p role="status">{message}</p>
    </div>
  );
}

export function AppointmentRequest({
  expertId,
  serviceId,
  submission,
}: {
  expertId: string;
  serviceId: string;
  submission: AssessmentSubmission;
}) {
  const [verify, setVerify] = useState(false);
  const [date, setDate] = useState("");
  const [slots, setSlots] = useState<{ startsAt: string; endsAt: string }[]>([]);
  const [time, setTime] = useState("");
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState("");
  const [sent, setSent] = useState(false);
  useEffect(() => {
    if (!date) return;
    let active = true;
    setBusy(true);
    appointmentTimes(expertId, serviceId, date)
      .then((rows) => {
        if (!active) return;
        setSlots(rows);
        if (!rows.length) setFeedback("No open times on this date. Try another day or send an introduction.");
      })
      .catch((err) => {
        if (active) setFeedback(err.message);
      })
      .finally(() => {
        if (active) setBusy(false);
      });
    return () => {
      active = false;
    };
  }, [expertId, serviceId, date]);
  async function submit() {
    if (!customerProof(submission.lead.workEmail)) {
      setVerify(true);
      return;
    }
    setBusy(true);
    setFeedback("");
    try {
      await requestAppointment(expertId, serviceId, date, time, submission);
      setSent(true);
    } catch (err) {
      if (err instanceof Error && /verify your email/i.test(err.message)) setVerify(true);
      else setFeedback(err instanceof Error ? err.message : "Please choose another time.");
    } finally {
      setBusy(false);
    }
  }
  if (sent)
    return (
      <p role="status" className="mt-3 text-sm font-medium text-green-800">
        Request sent for {date} at {time}. Check your email for the provider’s decision.
      </p>
    );
  return (
    <details className="mt-3 border-t border-slate-200 pt-3 text-sm">
      <summary className="cursor-pointer font-semibold text-blue-700">Request an appointment</summary>
      <p className="my-2 text-xs text-slate-600">
        Bahamas time. This sends an introduction and requests the time for provider approval.
      </p>
      <input
        aria-label="Appointment date"
        type="date"
        className="max-w-full rounded-lg border px-2 py-2"
        value={date}
        disabled={busy}
        min={new Intl.DateTimeFormat("sv-SE", { timeZone: "America/Nassau" }).format(new Date())}
        onChange={(e) => {
          setDate(e.target.value);
          setTime("");
          setSlots([]);
          setFeedback("");
        }}
      />
      <div className="mt-2 flex flex-wrap gap-2">
        {slots.map((s) => (
          <button
            type="button"
            key={s.startsAt}
            aria-pressed={time === s.startsAt}
            disabled={busy}
            onClick={() => setTime(s.startsAt)}
            className="rounded-lg border px-3 py-2 aria-pressed:bg-blue-700 aria-pressed:text-white"
          >
            {s.startsAt}–{s.endsAt}
          </button>
        ))}
      </div>
      {verify && (
        <VerifyAgain
          email={submission.lead.workEmail}
          onVerified={() => {
            setVerify(false);
            setFeedback("Email verified. You can now request your selected time.");
          }}
        />
      )}
      {time && !verify && (
        <button
          type="button"
          disabled={busy}
          onClick={submit}
          className="mt-3 rounded-lg bg-blue-700 px-4 py-2 font-semibold text-white disabled:opacity-60"
        >
          Request {time}
        </button>
      )}
      <p role="status" className="mt-2 text-xs text-slate-700">
        {busy ? "Please wait…" : feedback}
      </p>
    </details>
  );
}
