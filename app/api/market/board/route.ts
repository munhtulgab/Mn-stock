import { NextResponse } from "next/server";
import { getDb } from "@/lib/mongodb";
import { getCurrentUser } from "@/lib/auth";
import { getMarketBoard } from "@/lib/marketBoard";

/** The indices and the movers, for a home page that is already open. */
export async function GET() {
  const db = await getDb();
  if (!(await getCurrentUser(db))) {
    return NextResponse.json({ error: "Нэвтэрнэ үү" }, { status: 401 });
  }
  return NextResponse.json(await getMarketBoard(db), {
    headers: { "Cache-Control": "no-store" },
  });
}
