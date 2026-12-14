import { NextResponse } from "next/server"
import { Resend } from "resend"
import { z } from "zod"
import { rejectRequest } from "@/lib/guard"
import { escapeHtml } from "@/lib/mail"
import { getBookables } from "@/lib/content"
import { getAllowedEvents } from "@/lib/bookingEvents"
// Für die spätere Buchung direkt über Cal.com (siehe unten):
// import { CAL_API, CAL_USERNAME } from "@/lib/booking"

const schema = z.object({
  event: z.string().min(1).max(80),
  start: z.string().datetime({ offset: true }),
  name: z.string().trim().min(2).max(80).regex(/^[^\r\n]*$/),
  email: z.string().trim().email().max(120),
  phone: z.string().trim().max(30).optional(),
  notes: z.string().trim().max(500).optional(),
  location: z.string().trim().max(60),
  website: z.string().max(0).optional(), // Honeypot gegen Spam-Bots
})

const when = (iso: string) =>
  new Intl.DateTimeFormat("de-DE", { timeZone: "Europe/Berlin", weekday: "long", day: "numeric", month: "long", year: "numeric", hour: "2-digit", minute: "2-digit" }).format(new Date(iso)) + " Uhr"

// Terminwünsche kommen vorerst per E-Mail ins Studio. Sidorela bestätigt jeden Termin selbst,
// die gewählte Zeit wird in Cal.com nicht automatisch belegt.
export async function POST(req: Request) {
  const blocked = rejectRequest(req, "buchen")
  if (blocked) return blocked

  const parsed = schema.safeParse(await req.json().catch(() => null))
  if (!parsed.success) {
    return NextResponse.json({ error: "Bitte prüfe deine Eingaben." }, { status: 400 })
  }
  const data = parsed.data
  if (!(await getAllowedEvents()).includes(data.event)) {
    return NextResponse.json({ error: "Bitte prüfe deine Eingaben." }, { status: 400 })
  }
  if (!process.env.RESEND_API_KEY) {
    return NextResponse.json({ error: "Der Versand ist gerade nicht verfügbar.", taken: false }, { status: 503 })
  }

  const treatment = (await getBookables().catch(() => [])).find((item) => item.event === data.event)?.title ?? data.event
  const time = when(data.start)

  try {
    const resend = new Resend(process.env.RESEND_API_KEY)
    const { error } = await resend.emails.send({
      from: process.env.RESEND_FROM ?? "Sidorela Isa Beauty Studio <onboarding@resend.dev>",
      to: process.env.CONTACT_EMAIL ?? "kontakt@sidorelaisa.de",
      replyTo: data.email,
      subject: `Terminanfrage: ${treatment}, ${time} – ${data.name}`,
      html: `
        <h2>Neue Terminanfrage</h2>
        <p><strong>Behandlung:</strong> ${escapeHtml(treatment)}</p>
        <p><strong>Wunschtermin:</strong> ${escapeHtml(time)}</p>
        <p><strong>Standort:</strong> ${escapeHtml(data.location)}</p>
        <p><strong>Name:</strong> ${escapeHtml(data.name)}</p>
        <p><strong>E-Mail:</strong> ${escapeHtml(data.email)}</p>
        ${data.phone ? `<p><strong>Telefon:</strong> ${escapeHtml(data.phone)}</p>` : ""}
        ${data.notes ? `<p><strong>Nachricht:</strong><br>${escapeHtml(data.notes).replace(/\n/g, "<br>")}</p>` : ""}
        <p>Bitte bestätige oder verschiebe den Termin per Antwort auf diese Mail. Die Zeit ist noch nicht im Kalender eingetragen.</p>
      `,
    })
    if (error) throw new Error(error.message)

    // Eingangsbestätigung an die Kundin. Resend darf erst nach Verifizierung der eigenen Domain an sie senden.
    if (process.env.RESEND_FROM) {
      await resend.emails.send({
        from: process.env.RESEND_FROM,
        to: data.email,
        replyTo: process.env.CONTACT_EMAIL ?? "kontakt@sidorelaisa.de",
        subject: `Deine Terminanfrage: ${treatment}`,
        html: `<p>Hallo ${escapeHtml(data.name)},</p><p>danke für deine Anfrage. Ich habe sie erhalten:</p><p>${escapeHtml(treatment)}<br>${escapeHtml(time)}<br>${escapeHtml(data.location)}</p><p>Ich prüfe den Termin und bestätige ihn dir so schnell wie möglich. Erst dann ist er fest.</p><p>Liebe Grüße<br>Sidorela</p>`,
      }).catch(() => null) // Die Anfrage ist schon im Studio, daran darf sie nicht scheitern.
    }

    return NextResponse.json({ ok: true, pending: true })
  } catch {
    return NextResponse.json({ error: "Die Anfrage hat nicht geklappt.", taken: false }, { status: 502 })
  }

  /*
  // ── Später: Buchung direkt über Cal.com ───────────────────────────────────────────────
  // Zum Umstellen den E-Mail-Teil oben durch diesen Block ersetzen und den Import von
  // CAL_API und CAL_USERNAME wieder einkommentieren.
  //
  // Einstellungen in Cal.com, damit das Studio jeden Termin erst bestätigt:
  // - Für JEDEN Termintyp: Event Types → Termintyp → Advanced (Erweitert) →
  //   "Requires confirmation" (Erfordert Bestätigung) einschalten.
  // - Unbestätigte Termine blockieren die Zeit, bis du sie bestätigst oder ablehnst.
  // - Cal.com schickt dir dann eine Mail mit "Bestätigen" / "Ablehnen", und die Kundin
  //   bekommt automatisch Bescheid.
  // - Ohne diese Einstellung bucht Cal.com sofort fest; die Seite zeigt dann "Dein Termin steht".
  // - Benutzername in CAL_USERNAME (Standard: "sidorelaisa"), die Termintypen (Slugs) stehen in
  //   lib/booking.ts bzw. in Sanity unter "calcomEventType".

  const notes = [`Standort: ${data.location}`, data.phone && `Telefon: ${data.phone}`, data.notes].filter(Boolean).join("\n")

  try {
    const res = await fetch(`${CAL_API}/bookings`, {
      method: "POST",
      headers: { "cal-api-version": "2024-08-13", "Content-Type": "application/json" },
      body: JSON.stringify({
        start: new Date(data.start).toISOString(),
        eventTypeSlug: data.event,
        username: CAL_USERNAME,
        attendee: { name: data.name, email: data.email, timeZone: "Europe/Berlin", language: "de" },
        bookingFieldsResponses: { notes },
      }),
      signal: AbortSignal.timeout(15_000),
    })

    if (!res.ok) {
      // Meist war jemand schneller und die Zeit ist nicht mehr frei.
      const taken = res.status === 400 || res.status === 409
      return NextResponse.json(
        { error: taken ? "Diese Zeit ist leider nicht mehr frei." : "Die Buchung hat nicht geklappt.", taken },
        { status: taken ? 409 : 502 },
      )
    }
    // Verlangt der Termintyp eine Bestätigung, ist die Buchung erst "pending".
    // Im Zweifel gilt sie als Anfrage, damit niemand einen Termin für fest hält, der es noch nicht ist.
    const body = (await res.json().catch(() => null)) as { data?: { status?: string } } | null
    return NextResponse.json({ ok: true, pending: body?.data?.status !== "accepted" })
  } catch {
    return NextResponse.json({ error: "Die Buchung hat nicht geklappt.", taken: false }, { status: 502 })
  }
  */
}
