import { NextResponse } from "next/server";
import { adminCsv, isAdmin } from "@/lib/admin";
import { db } from "@/lib/db";
import { getOwner } from "@/lib/session";

// CSV downloads for /admin: every business, every agent payment, every naira order.

const TABLES = ["payments", "naira", "businesses"] as const;

export async function GET(req: Request) {
  if (!isAdmin(await getOwner())) return NextResponse.json({ error: "Not found." }, { status: 404 });
  const table = new URL(req.url).searchParams.get("table");
  if (!TABLES.includes(table as (typeof TABLES)[number])) return NextResponse.json({ error: "Bad request." }, { status: 400 });
  const csv = await adminCsv(db(), table as (typeof TABLES)[number]);
  return new NextResponse(csv, {
    headers: { "content-type": "text/csv; charset=utf-8", "content-disposition": `attachment; filename="bursr-${table}-${new Date().toISOString().slice(0, 10)}.csv"`, "cache-control": "no-store" },
  });
}
