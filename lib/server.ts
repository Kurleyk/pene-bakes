// Server-only helpers: database gateway, email, Stripe. Never import from client code.
import crypto from "node:crypto"
import catalog from "./catalog.json"

type Product = { id: string; name: string; price: number | null; seasonal?: boolean; orderable?: boolean }
type RawProduct = Omit<Product, "price"> & { price?: number | null; options?: { id: string; label: string; price: number | null }[] }
// Flatten size/flavour options into individually orderable items (option id = cart id)
const PRODUCTS: Product[] = (catalog.products as RawProduct[]).flatMap((p) =>
  p.options
    ? p.options.map((o) => ({ id: o.id, name: `${p.name} — ${o.label}`, price: o.price, seasonal: p.seasonal, orderable: p.orderable }))
    : [{ id: p.id, name: p.name, price: p.price ?? null, seasonal: p.seasonal, orderable: p.orderable }],
)

export const env = {
  supabaseUrl: process.env.PB_SUPABASE_URL || "",
  supabaseAnon: process.env.PB_SUPABASE_ANON_KEY || "",
  serverToken: process.env.PB_SERVER_TOKEN || "",
  resendKey: process.env.RESEND_API_KEY || "",
  emailFrom: process.env.PB_EMAIL_FROM || "Pene Bakes <orders@mail.arkosic.eu>",
  alertFrom: process.env.PB_ALERT_FROM || process.env.PB_EMAIL_FROM || "Pene Bakes <orders@mail.arkosic.eu>",
  notifyTo: process.env.PB_NOTIFY_EMAIL || "",
  alertTo: process.env.PB_ALERT_EMAIL || "",
  customerEmails: process.env.PB_CUSTOMER_EMAILS === "on",
  stripeKey: process.env.STRIPE_SECRET_KEY || "",
  stripeWebhookSecret: process.env.STRIPE_WEBHOOK_SECRET || "",
  siteUrl: process.env.PB_SITE_URL || "https://digital.arkosic.eu/clients/pene_bakes",
  qrLabel: process.env.PB_QR_LABEL || "",
}

/* ---------- validation & pricing (server decides prices, never the browser) ---------- */
const EMAIL_RE = /^[^@\s]+@[^@\s]+\.[^@\s]+$/
export const clean = (v: unknown, max: number) =>
  typeof v === "string" ? v.replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, max) : ""
export const validEmail = (e: string) => EMAIL_RE.test(e) && e.length <= 200

export type Line = { id: string; name: string; qty: number; unit_cents: number | null; line_cents: number | null }

export function priceCart(raw: unknown): { lines: Line[]; subtotal: number | null; allPriced: boolean } | null {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > 30) return null
  const lines: Line[] = []
  for (const r of raw) {
    const p = PRODUCTS.find((x) => x.id === (r as any)?.id)
    const qty = Number((r as any)?.qty)
    if (!p || p.orderable === false || !Number.isInteger(qty) || qty < 1 || qty > 50) return null
    lines.push({ id: p.id, name: p.name, qty, unit_cents: p.price, line_cents: p.price == null ? null : p.price * qty })
  }
  const allPriced = lines.every((l) => l.line_cents != null)
  const subtotal = allPriced ? lines.reduce((s, l) => s + (l.line_cents as number), 0) : null
  return { lines, subtotal, allPriced }
}
type Zone = { id: string; label: string; zipPrefixes: string[]; fee: number | null; note?: string }
const DELIVERY = catalog.delivery as { enabled: boolean; minOrderCents: number | null; zones: Zone[] }

/** Server-side delivery quote from the ZIP code. Returns null when we don't deliver there. */
export function deliveryQuote(zip: string): { zone: Zone; fee: number | null } | null {
  if (!DELIVERY.enabled || !/^\d{5}$/.test(zip)) return null
  const zone = DELIVERY.zones.find((z) => z.zipPrefixes.some((p) => zip.startsWith(p)))
  return zone ? { zone, fee: zone.fee } : null
}
export const deliveryMin = () => DELIVERY.minOrderCents
export const isClosedDate = (d: string) => ((catalog.christmas as any).closedDates || []).includes(d)

export const hasSeasonal = (lines: Line[]) => lines.some((l) => PRODUCTS.find((p) => p.id === l.id)?.seasonal)
export const money = (c: number | null) => (c == null ? "$ — (TBC)" : "$" + (c / 100).toFixed(2))

/* ---------- basic abuse protection (per serverless instance) ---------- */
const hits = new Map<string, number[]>()
export function rateLimited(ip: string, max = 6, windowMs = 10 * 60 * 1000) {
  const now = Date.now()
  const arr = (hits.get(ip) || []).filter((t) => now - t < windowMs)
  arr.push(now)
  hits.set(ip, arr)
  return arr.length > max
}

/* ---------- database gateway (token-checked SECURITY DEFINER functions) ---------- */
export async function rpc<T = unknown>(fn: string, args: Record<string, unknown>): Promise<T> {
  if (!env.supabaseUrl || !env.serverToken) throw new Error("database not configured")
  const res = await fetch(`${env.supabaseUrl}/rest/v1/rpc/${fn}`, {
    method: "POST",
    headers: { apikey: env.supabaseAnon, Authorization: `Bearer ${env.supabaseAnon}`, "Content-Type": "application/json" },
    body: JSON.stringify({ p_token: env.serverToken, ...args }),
    cache: "no-store",
  })
  const text = await res.text()
  if (!res.ok) throw new Error(`db ${fn} ${res.status}: ${text.slice(0, 200)}`)
  return (text ? JSON.parse(text) : null) as T
}

/* ---------- email ---------- */
const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c] as string)

export async function sendEmail(o: { to: string; subject: string; html: string; replyTo?: string; from?: string }) {
  if (!env.resendKey || !o.to) throw new Error("email not configured")
  const res = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: { Authorization: `Bearer ${env.resendKey}`, "Content-Type": "application/json" },
    body: JSON.stringify({ from: o.from || env.emailFrom, to: [o.to], subject: o.subject, html: o.html, reply_to: o.replyTo }),
  })
  if (!res.ok) throw new Error(`email ${res.status}: ${(await res.text()).slice(0, 200)}`)
}

/** Last-resort alert to the site operator. Never throws. */
export async function alertOps(subject: string, detail: string) {
  console.error("[pene-bakes alert]", subject, detail)
  try {
    await sendEmail({ to: env.alertTo || env.notifyTo, from: env.alertFrom, subject: `⚠️ Pene Bakes site: ${subject}`, html: `<pre style="white-space:pre-wrap">${esc(detail)}</pre>` })
  } catch (e) {
    console.error("[pene-bakes alert] alert email failed", e)
  }
}

const shell = (body: string) =>
  `<div style="font-family:Arial,sans-serif;max-width:560px;margin:auto;color:#2b2118"><div style="background:#14532d;color:#fff;padding:16px 20px;font-size:20px;font-weight:bold">Pene Bakes</div><div style="padding:20px;background:#fbf6ec">${body}</div><div style="padding:12px 20px;font-size:12px;color:#7a6f60">Pene Bakes · Authentic Guyanese &amp; Caribbean baking</div></div>`

const PAY_LABEL: Record<string, string> = {
  card: "Card (paid online)",
  qr: "Bank transfer (QR code) — awaiting payment",
  collection: "Pay on collection",
}

export function orderTable(lines: Line[], subtotal: number | null, o?: any) {
  const rows = lines.map((l) => `<tr><td style="padding:4px 0">${l.qty} × ${esc(l.name)}</td><td style="text-align:right">${money(l.line_cents)}</td></tr>`).join("")
  const del = o?.fulfilment === "delivery" ? `<tr><td style="padding:4px 0">Delivery (${esc(o.delivery_zone_label || "")})</td><td style="text-align:right">${o.delivery_fee == null ? "Quoted with order" : money(o.delivery_fee)}</td></tr>` : ""
  const total = o ? o.total : subtotal
  const totalText = total != null ? money(total) : o?.fulfilment === "delivery" && subtotal != null ? `${money(subtotal)} + delivery` : money(null)
  return `<table style="width:100%;border-collapse:collapse">${rows}${del}<tr><td style="padding-top:8px;border-top:1px solid #eaddc7"><b>Total</b></td><td style="text-align:right;padding-top:8px;border-top:1px solid #eaddc7"><b>${totalText}</b></td></tr></table>`
}
const fulfilLine = (o: any) =>
  o.fulfilment === "delivery"
    ? `<b>Delivery to:</b> ${esc(o.delivery_address || "")} ${esc(o.delivery_zip || "")}<br>`
    : `<b>Collection</b><br>`

export function ownerOrderEmail(o: any) {
  return shell(
    `<h2 style="margin-top:0">New order ${esc(o.ref)}</h2>
     <p><b>${esc(o.name)}</b><br>${esc(o.email)}${o.phone ? "<br>" + esc(o.phone) : ""}</p>
     ${orderTable(o.lines, o.subtotal, o)}
     <p>${fulfilLine(o)}<b>Payment:</b> ${PAY_LABEL[o.payment_method]}<br>
     ${o.collection_date ? `<b>Requested date:</b> ${esc(o.collection_date)}<br>` : ""}
     ${o.fulfilment === "delivery" && o.delivery_fee == null ? `<b>Delivery charge:</b> to be quoted — reply to the customer with the charge before confirming.<br>` : ""}
     ${o.notes ? `<b>Notes:</b> ${esc(o.notes)}` : ""}</p>
     ${o.payment_method === "qr" ? `<p style="background:#f6e2b3;padding:10px">Check your bank account for a transfer referencing <b>${esc(o.ref)}</b> before baking.</p>` : ""}
     <p>Reply to this email to contact the customer directly.</p>`,
  )
}

export function customerOrderEmail(o: any) {
  const pay =
    o.payment_method === "card"
      ? "Your payment has been received — thank you."
      : o.payment_method === "qr"
        ? `Please complete your payment using the QR code shown at checkout, quoting <b>${esc(o.ref)}</b> as the reference. We'll confirm once received.`
        : "You'll pay when you collect your order."
  return shell(
    `<h2 style="margin-top:0">Thank you, ${esc(o.name.split(" ")[0])}!</h2>
     <p>We've received your order <b>${esc(o.ref)}</b>.</p>
     ${orderTable(o.lines, o.subtotal, o)}
     <p>${fulfilLine(o)}</p>
     <p>${pay}</p>
     <p>${o.total == null ? "We'll confirm your delivery charge and final total by email before your order is prepared. " : ""}We'll confirm your ${o.fulfilment === "delivery" ? "delivery" : "collection"} date and time by email.</p>
     <p>Any questions? Just reply to this email.</p>`,
  )
}

/* ---------- Stripe (REST, no SDK) ---------- */
export async function createCheckout(ref: string, email: string, lines: Line[], delivery?: { label: string; fee: number }) {
  const p = new URLSearchParams()
  p.set("mode", "payment")
  p.set("customer_email", email)
  p.set("client_reference_id", ref)
  p.set("metadata[order_ref]", ref)
  p.set("payment_intent_data[metadata][order_ref]", ref)
  p.set("success_url", `${env.siteUrl}/?paid=${encodeURIComponent(ref)}`)
  p.set("cancel_url", `${env.siteUrl}/?cancelled=${encodeURIComponent(ref)}`)
  p.set("expires_at", String(Math.floor(Date.now() / 1000) + 60 * 60))
  lines.forEach((l, i) => {
    p.set(`line_items[${i}][quantity]`, String(l.qty))
    p.set(`line_items[${i}][price_data][currency]`, "usd")
    p.set(`line_items[${i}][price_data][unit_amount]`, String(l.unit_cents))
    p.set(`line_items[${i}][price_data][product_data][name]`, l.name)
  })
  if (delivery) {
    const i = lines.length
    p.set(`line_items[${i}][quantity]`, "1")
    p.set(`line_items[${i}][price_data][currency]`, "usd")
    p.set(`line_items[${i}][price_data][unit_amount]`, String(delivery.fee))
    p.set(`line_items[${i}][price_data][product_data][name]`, `Delivery — ${delivery.label}`)
  }
  const res = await fetch("https://api.stripe.com/v1/checkout/sessions", {
    method: "POST",
    headers: { Authorization: `Bearer ${env.stripeKey}`, "Content-Type": "application/x-www-form-urlencoded", "Idempotency-Key": `pb-${ref}` },
    body: p.toString(),
  })
  const j = await res.json()
  if (!res.ok) throw new Error(`stripe ${res.status}: ${j?.error?.message || "unknown"}`)
  return j as { id: string; url: string }
}

export function verifyStripeSignature(payload: string, header: string | null, secret: string, toleranceSec = 300) {
  if (!header || !secret) return false
  const parts = Object.fromEntries(header.split(",").map((kv) => kv.split("=") as [string, string]))
  const sigs = header.split(",").filter((kv) => kv.startsWith("v1=")).map((kv) => kv.slice(3))
  const t = Number(parts.t)
  if (!t || Math.abs(Date.now() / 1000 - t) > toleranceSec) return false
  const expected = crypto.createHmac("sha256", secret).update(`${t}.${payload}`).digest("hex")
  return sigs.some((s) => s.length === expected.length && crypto.timingSafeEqual(Buffer.from(s), Buffer.from(expected)))
}

export const config = {
  cardEnabled: () => Boolean(env.stripeKey && env.stripeWebhookSecret),
  qrEnabled: () => Boolean(env.qrLabel),
}
