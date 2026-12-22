// GET /r/<token>/pdf: the receipt as a PDF (made on the first request if the worker has not made it yet).
// ?download=1 asks the browser to save the file instead of showing it.
import { prisma } from "@/lib/prisma";
import { ensurePdf } from "@/lib/receipts";

export const dynamic = "force-dynamic";

const plain = (status: number, text: string) =>
  new Response(text, { status, headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" } });

export async function GET(req: Request, ctx: { params: Promise<{ token: string }> }): Promise<Response> {
  const { token } = await ctx.params;
  if (!/^[A-Za-z0-9_-]{43}$/.test(token)) return plain(404, "Not found");
  const receipt = await prisma.declarationReceipt.findUnique({ where: { token }, select: { id: true, status: true, expiresAt: true, declarationId: true } });
  if (!receipt || receipt.status === "SKIPPED") return plain(404, "Not found");
  if (receipt.expiresAt < new Date()) return plain(410, "انتهت صلاحية هذا الرابط");

  let pdf: Buffer;
  try {
    pdf = await ensurePdf(receipt.id);
  } catch (e) {
    console.error(`[receipts] PDF for receipt ${receipt.id} could not be made:`, e);
    return plain(503, "تعذّر إنشاء الملف حالياً. يرجى المحاولة لاحقاً.");
  }
  const disposition = new URL(req.url).searchParams.get("download") ? "attachment" : "inline";
  return new Response(new Uint8Array(pdf), {
    headers: {
      "Content-Type": "application/pdf",
      "Content-Disposition": `${disposition}; filename="declaration-${receipt.declarationId}.pdf"`,
      "Cache-Control": "private, no-store",
      "X-Robots-Tag": "noindex"
    }
  });
}
