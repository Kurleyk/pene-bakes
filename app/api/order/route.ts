import { NextRequest, NextResponse } from "next/server"
import {
  alertOps, clean, config, isClosedDate, createCheckout, customerOrderEmail, deliveryMin, deliveryQuote, env, hasSeasonal, ownerOrderEmail,
  priceCart, rateLimited, rpc, sendEmail, validEmail,
} from "@/lib/server"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

const bad = (msg: string, status = 400) => NextResponse.json({ ok: false, error: msg }, { status })

export async function POST(req: NextRequest) {
  const ip = (req.headers.get("x-forwarded-for") || "").split(",")[0].trim() || "unknown"
  if (rateLimited(ip)) return bad("Too many requests — please wait a few minutes and try again.", 429)

  let body: any
  try {
    const raw = await req.text()
    if (raw.length > 20_000) return bad("Request too large.")
    body = JSON.parse(raw)
  } catch {
    return bad("Invalid request.")
  }
  // Honeypot: real visitors never fill this hidden field.
  if (clean(body?.website, 200)) return NextResponse.json({ ok: true, ref: "PB-RECEIVED" })

  const name = clean(body?.name, 120)
  const email = clean(body?.email, 200).toLowerCase()
  if (!name || !validEmail(email)) return bad("Please enter your name and a valid email address.")

  /* ---------------- contact message ---------------- */
  if (body?.type === "message") {
    const message = clean(body?.message, 3000)
    if (!message) return bad("Please write a message.")
    let id: string | null = null
    try {
      id = await rpc<string>("pb_submit_message", { p_name: name, p_email: email, p_message: message })
    } catch (e: any) {
      await alertOps("contact message NOT saved to database", `${e?.message}\n\nFrom: ${name} <${email}>\n\n${message}`)
    }
    try {
      await sendEmail({
        to: env.notifyTo, replyTo: email, subject: `New message from ${name}`,
        html: `<p><b>${name.replace(/</g, "&lt;")}</b> &lt;${email}&gt; wrote:</p><p style="white-space:pre-wrap">${message.replace(/</g, "&lt;")}</p><p>Reply to this email to answer directly.</p>`,
      })
      if (id) await rpc("pb_mark_notified", { p_kind: "message", p_key: id }).catch(() => {})
    } catch (e: any) {
      if (!id) return bad("Sorry, we couldn't send your message. Please try again or call us.", 500)
      await alertOps("contact message saved but email notification failed", `${e?.message}\nMessage id ${id}`)
    }
    return NextResponse.json({ ok: true })
  }

  /* ---------------- order ---------------- */
  const priced = priceCart(body?.items)
  if (!priced) return bad("Your cart couldn't be read — please refresh and try again.")
  const method = body?.payment_method
  if (!["card", "qr", "collection"].includes(method)) return bad("Please choose a payment option.")
  // Fulfilment: collection or delivery (fee always decided here, never by the browser)
  const fulfilment = body?.fulfilment === "delivery" ? "delivery" : "collection"
  let delivery: { address: string; zip: string; zoneId: string; zoneLabel: string; fee: number | null } | null = null
  if (fulfilment === "delivery") {
    const address = clean(body?.delivery_address, 300)
    const zip = clean(body?.delivery_zip, 5)
    if (address.length < 6) return bad("Please enter your full delivery address.")
    const q = deliveryQuote(zip)
    if (!q) return bad("Sorry, we don't deliver to that ZIP code yet — please choose collection or contact us.")
    const min = deliveryMin()
    if (min != null && priced.subtotal != null && priced.subtotal < min) return bad(`Delivery orders must be at least $${(min / 100).toFixed(2)}.`)
    delivery = { address, zip, zoneId: q.zone.id, zoneLabel: q.zone.label, fee: q.fee }
  }
  const fullyPriced = priced.allPriced && (!delivery || delivery.fee != null)
  const total = fullyPriced ? (priced.subtotal as number) + (delivery?.fee ?? 0) : null

  if (method === "card" && (!config.cardEnabled() || !fullyPriced)) return bad("Card payment isn't available for this order yet — please choose another option.")
  if (method === "qr" && !config.qrEnabled()) return bad("QR payment isn't available yet — please choose another option.")

  // Requested date: YYYY-MM-DD, at least 48 hours' notice (New York time)
  const requested = clean(body?.collection_date, 10)
  const earliest = new Date(Date.now() + 48 * 3600 * 1000).toLocaleDateString("en-CA", { timeZone: "America/New_York" })
  if (!/^\d{4}-\d{2}-\d{2}$/.test(requested) || requested < earliest) return bad("Please choose a date at least 48 hours from now.")
  if (isClosedDate(requested)) return bad("Sorry, we're closed on that date — please choose another day.")

  const order = {
    name, email,
    phone: clean(body?.phone, 40),
    notes: clean(body?.notes, 1000),
    collection_date: requested,
    lines: priced.lines,
    subtotal: priced.subtotal,
    payment_method: method,
    fulfilment,
    delivery_address: delivery?.address,
    delivery_zip: delivery?.zip,
    delivery_zone_label: delivery?.zoneLabel,
    delivery_fee: delivery?.fee ?? null,
    total,
  }

  let ref: string
  let saved = true
  try {
    ref = await rpc<string>("pb_submit_order", {
      p_order: {
        name, email, phone: order.phone, notes: order.notes, collection_date: order.collection_date,
        items: priced.lines, subtotal_cents: priced.subtotal ?? "",
        pricing_status: fullyPriced ? "priced" : "tbc",
        fulfilment, delivery_address: delivery?.address ?? "", delivery_zip: delivery?.zip ?? "",
        delivery_zone: delivery?.zoneId ?? "", delivery_fee_cents: delivery?.fee ?? "", total_cents: total ?? "",
        payment_method: method,
        payment_status: method === "card" ? "pending" : method === "qr" ? "awaiting_transfer" : "pay_on_collection",
      },
    })
  } catch (e: any) {
    // Fail-safe: never lose an order. Email it to the bakery and alert the operator.
    saved = false
    ref = "PB-" + Date.now().toString(36).toUpperCase()
    await alertOps("order NOT saved to database (emailed instead)", `${e?.message}\n\n${JSON.stringify({ ref, ...order }, null, 2)}`)
    if (method === "card") return bad("Online payment is temporarily unavailable — please choose pay on collection.", 503)
  }

  // Card: send the customer to Stripe; notifications go out when payment is confirmed (webhook).
  if (method === "card") {
    try {
      const session = await createCheckout(ref, email, priced.lines, delivery ? { label: delivery.zoneLabel, fee: delivery.fee as number } : undefined)
      await rpc("pb_set_session", { p_ref: ref, p_session: session.id })
      return NextResponse.json({ ok: true, ref, redirect: session.url })
    } catch (e: any) {
      await alertOps("Stripe checkout could not be created", `${e?.message}\nOrder ${ref}`)
      return bad("Online payment is temporarily unavailable — please choose another payment option.", 503)
    }
  }

  const o = { ...order, ref }
  try {
    await sendEmail({ to: env.notifyTo, replyTo: email, subject: `New order ${ref} — ${name}`, html: ownerOrderEmail(o) })
    if (saved) await rpc("pb_mark_notified", { p_kind: "order", p_key: ref }).catch(() => {})
  } catch (e: any) {
    if (!saved) return bad("Sorry, we couldn't place your order. Please try again or call us.", 500)
    await alertOps("order saved but bakery email failed", `${e?.message}\nOrder ${ref}`)
  }
  if (env.customerEmails) {
    await sendEmail({ to: email, replyTo: env.notifyTo, subject: `Your Pene Bakes order ${ref}`, html: customerOrderEmail(o) }).catch((e) =>
      alertOps("customer confirmation email failed", `${e?.message}\nOrder ${ref}`),
    )
  }
  return NextResponse.json({ ok: true, ref, qrLabel: method === "qr" ? env.qrLabel : undefined })
}
