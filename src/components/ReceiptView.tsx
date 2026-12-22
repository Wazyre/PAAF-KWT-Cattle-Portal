// What the farmer sees on the receipt page and in the PDF: who declared, and each place with its animals, laid out like Sahel's review screen.
import BrandLogo from "@/components/BrandLogo";
import { animalTypeLabel, gatheringPointLabel } from "@/lib/constants";
import { buildSites, siteKey, totalHerders } from "@/lib/sites";
import type { ReceiptKind, ReceiptLocation, ReceiptSnapshot } from "@/lib/receipts";

const AUTHORITY_NAME = "الهيئة العامة لشئون الزراعة والثروة السمكية";

// Kuwait has no daylight saving; the server's own time zone must not decide what the farmer reads.
const when = (d: Date) =>
  new Intl.DateTimeFormat("ar-KW-u-nu-latn", { dateStyle: "long", timeStyle: "short", timeZone: "Asia/Kuwait" }).format(d);

// `ltr` keeps numbers such as coordinates in reading order inside the right-to-left page ("29.348488, 48.003284", not reversed).
function Field({ label, value, ltr }: { label: string; value: string; ltr?: boolean }) {
  return (
    <div>
      <div className="text-xs text-gray-500">{label}</div>
      <div className="break-words font-semibold text-gray-800">{value ? ltr ? <bdi dir="ltr">{value}</bdi> : value : "—"}</div>
    </div>
  );
}

export default function ReceiptView({ snapshot, kind, receivedAt }: { snapshot: ReceiptSnapshot; kind: ReceiptKind | string; receivedAt: Date }) {
  const sites = buildSites(snapshot.groups);
  const rowsBySite = new Map<string, Array<{ animalType: string; loc: ReceiptLocation }>>();
  for (const g of snapshot.groups) {
    for (const loc of g.locations) {
      const key = siteKey(loc);
      rowsBySite.set(key, [...(rowsBySite.get(key) ?? []), { animalType: g.animalType, loc }]);
    }
  }

  return (
    <div className="space-y-4">
      <style>{"@page { size: A4; margin: 8mm; }"}</style>
      <div className="card flex items-center gap-4">
        <BrandLogo className="h-16 w-16 shrink-0" />
        <div className="leading-snug">
          <div className="text-xs text-gray-500">{AUTHORITY_NAME}</div>
          <h1 className="text-xl font-bold text-gov-dark">إيصال استلام الإقرار الذاتي</h1>
          <div className="text-sm text-gray-600">{kind === "UPDATED" ? "تحديث إقرار" : "إقرار جديد"}</div>
        </div>
      </div>

      <div className="card space-y-3">
        <div className="grid gap-3 text-sm sm:grid-cols-[1fr_1.8fr_1fr_1fr]">
          <Field label="رقم المعاملة" value={String(snapshot.transactionId)} />
          <Field label="تاريخ ووقت الاستلام" value={when(receivedAt)} />
          <Field label="عدد المواقع" value={String(sites.length)} />
          <Field label="إجمالي الرعاة" value={String(totalHerders(sites))} />
        </div>
        <h2 className="pt-2 text-base font-bold text-gov-dark">بيانات المربي</h2>
        <div className="grid gap-3 text-sm sm:grid-cols-2">
          <Field label="الاسم" value={snapshot.name} />
          <Field label="الرقم المدني" value={snapshot.civilId} ltr />
          <Field label="رقم الهاتف الشخصي" value={snapshot.mobile} ltr />
          {snapshot.mobile2 && <Field label="رقم هاتف إضافي" value={snapshot.mobile2} ltr />}
        </div>
      </div>

      {sites.map((site, i) => (
        <div key={site.key} className="card space-y-3 break-inside-avoid">
          <h2 className="text-base font-bold text-gov-dark">الموقع {i + 1}</h2>
          <div className="grid gap-3 text-sm sm:grid-cols-2">
            <Field label="نقطة التجمّع" value={gatheringPointLabel(site.gatheringPoint)} />
            <Field label="الإحداثيات" value={`${site.latitude.toFixed(6)}, ${site.longitude.toFixed(6)}`} ltr />
            <Field label="عدد الرعاة المسجلين على الموقع" value={String(site.herders)} />
          </div>
          <table className="w-full border-collapse text-sm">
            <thead>
              <tr className="bg-gov-light text-gov-dark">
                <th className="border border-gray-300 px-2 py-1">النوع</th>
                <th className="border border-gray-300 px-2 py-1">المُرقّمة</th>
                <th className="border border-gray-300 px-2 py-1">الذكور</th>
                <th className="border border-gray-300 px-2 py-1">الإناث</th>
              </tr>
            </thead>
            <tbody>
              {(rowsBySite.get(site.key) ?? []).map(({ animalType, loc }) => (
                <tr key={animalType} className="text-center">
                  <td className="border border-gray-300 px-2 py-1 font-semibold">{animalTypeLabel(animalType)}</td>
                  <td className="border border-gray-300 px-2 py-1">{loc.chippedCount}</td>
                  <td className="border border-gray-300 px-2 py-1">{loc.males}</td>
                  <td className="border border-gray-300 px-2 py-1">{loc.females}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ))}

      <p className="break-inside-avoid text-xs text-gray-500">هذا الإيصال يثبت استلام البيانات المبينة أعلاه كما وردت، وتخضع للمراجعة والتحقق.</p>
    </div>
  );
}
