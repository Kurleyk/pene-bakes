import { NextRequest, NextResponse } from "next/server"
import { alertOps, customerOrderEmail, env, ownerOrderEmail, rpc, sendEmail, verifyStripeSignature } from "@/lib/server"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

export async function POST(req: NextRequest) {
  const payload = await req.text()
  if (!verifyStripeSignature(payload, req.headers.get("stripe-signature"), env.stripeWebhookSecret)) {
    return NextResponse.json({ error: "invalid signature" }, { status: 400 })
  }
  const event = JSON.parse(payload)
  const s = event?.data?.object
  if (event.type !== "checkout.session.completed" && event.type !== "checkout.session.async_payment_succeeded") {
    return NextResponse.json({ received: true })
  }
  if (s?.payment_status !== "paid") return NextResponse.json({ received: true })

  try {
    const ref = await rpc<string | null>("pb_mark_paid", { p_session: s.id })
    if (!ref) return NextResponse.json({ received: true, duplicate: true }) // already processed
    const row = await rpc<any>("pb_get_order", { p_ref: ref })
    const o = {
      ref, name: row.customer_name, email: row.email, phone: row.phone, notes: row.notes,
      collection_date: row.collection_date, lines: row.items, subtotal: row.subtotal_cents, payment_method: "card",
      fulfilment: row.fulfilment, delivery_address: row.delivery_address, delivery_zip: row.delivery_zip,
      delivery_zone_label: row.delivery_zone, delivery_fee: row.delivery_fee_cents, total: row.total_cents,
    }
    await sendEmail({ to: env.notifyTo, replyTo: o.email, subject: `New PAID order ${ref} — ${o.name}`, html: ownerOrderEmail(o) })
    await rpc("pb_mark_notified", { p_kind: "order", p_key: ref }).catch(() => {})
    if (env.customerEmails) {
      await sendEmail({ to: o.email, replyTo: env.notifyTo, subject: `Your Pene Bakes order ${ref}`, html: customerOrderEmail(o) }).catch((e) =>
        alertOps("customer confirmation email failed", `${e?.message}\nOrder ${ref}`),
      )
    }
  } catch (e: any) {
    await alertOps("paid order could not be processed", `${e?.message}\nStripe session ${s?.id}`)
    return NextResponse.json({ error: "processing failed" }, { status: 500 }) // Stripe will retry
  }
  return NextResponse.json({ received: true })
}
