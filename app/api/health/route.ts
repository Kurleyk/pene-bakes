import { NextRequest, NextResponse } from "next/server"
import { alertOps, config, env, rpc } from "@/lib/server"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

// Called daily by Vercel Cron: keeps the database awake and alerts on anything stuck.
export async function GET(req: NextRequest) {
  const isCron = process.env.CRON_SECRET && req.headers.get("authorization") === `Bearer ${process.env.CRON_SECRET}`
  const checks: Record<string, unknown> = {
    database: false,
    email: Boolean(env.resendKey && env.notifyTo),
    card_payments: config.cardEnabled(),
    qr_payments: config.qrEnabled(),
  }
  try {
    const h = await rpc<any>("pb_health", {})
    checks.database = true
    if (isCron && (h.unnotified_orders.length || h.unnotified_messages)) {
      await alertOps("orders or messages were not emailed to the bakery", JSON.stringify(h, null, 2))
    }
  } catch (e: any) {
    if (isCron) await alertOps("daily health check: database unreachable", String(e?.message))
  }
  const ok = checks.database && checks.email
  return NextResponse.json({ ok, checks }, { status: ok ? 200 : 503 })
}
