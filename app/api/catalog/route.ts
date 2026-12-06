import { NextResponse } from "next/server"
import catalog from "@/lib/catalog.json"
import { config } from "@/lib/server"

export const dynamic = "force-dynamic"

export async function GET() {
  return NextResponse.json(
    { ...catalog, _note: undefined, delivery: { ...catalog.delivery, _costing: undefined }, payments: { card: config.cardEnabled(), qr: config.qrEnabled(), qrLabel: process.env.PB_QR_LABEL || "" } },
    { headers: { "Cache-Control": "public, max-age=60, s-maxage=60" } },
  )
}
