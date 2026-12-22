// The receipt page the Sahel confirmation links to: the declaration as it was received, with buttons for the PDF.
// The link is the key (a long random token), so the page needs no sign-in; it is not indexed and it expires.
// The PDF itself is made by printing this same page (see src/lib/receipt-pdf.ts).
import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { prisma } from "@/lib/prisma";
import ReceiptView from "@/components/ReceiptView";
import type { ReceiptSnapshot } from "@/lib/receipts";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "إيصال استلام الإقرار الذاتي", robots: { index: false, follow: false } };

export default async function ReceiptPage(props: { params: Promise<{ token: string }> }) {
  const { token } = await props.params;
  if (!/^[A-Za-z0-9_-]{43}$/.test(token)) notFound();
  const receipt = await prisma.declarationReceipt.findUnique({ where: { token } });
  if (!receipt || receipt.status === "SKIPPED") notFound();

  if (receipt.expiresAt < new Date()) {
    return (
      <div className="card">
        <h1 className="text-lg font-bold text-gov-dark">انتهت صلاحية هذا الرابط</h1>
        <p className="mt-2 text-sm text-gray-600">يمكنك الاطلاع على إقرارك من خلال خدمة الإقرار الذاتي في تطبيق سهل.</p>
      </div>
    );
  }

  // A later submission makes this copy out of date; say so instead of letting the farmer read old figures as current.
  const newer = await prisma.declarationReceipt.findFirst({
    where: { civilId: receipt.civilId, id: { gt: receipt.id }, status: { in: ["PENDING", "SENDING", "SENT"] } },
    select: { id: true }
  });

  return (
    <div className="space-y-4">
      {newer && (
        <div className="danger-box text-sm">تم تقديم تحديث لاحق لهذا الإقرار. هذه النسخة تعرض البيانات كما وردت في تاريخ الاستلام المذكور أدناه.</div>
      )}
      <div className="no-print flex flex-wrap gap-3">
        <a href={`/r/${token}/receipt.pdf`} className="btn-primary">عرض ملف PDF</a>
        <a href={`/r/${token}/pdf?download=1`} className="btn-secondary">تحميل الملف</a>
      </div>
      <ReceiptView snapshot={receipt.snapshot as unknown as ReceiptSnapshot} kind={receipt.kind} receivedAt={receipt.createdAt} />
    </div>
  );
}
