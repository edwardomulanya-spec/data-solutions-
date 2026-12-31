import React, { useEffect, useState } from 'react';
import {
  ShieldCheck,
  X,
  Download,
  ExternalLink,
  QrCode,
  AlertTriangle,
  Lock,
  CheckCircle2,
  Copy,
} from 'lucide-react';
import { useData } from '../context/DataContext';
import { maskSensitiveValue } from '../lib/maskUtils';
import {
  generateQrCodeDataUrl,
  generateStoreLicensePdfWithQr,
  getMainStoreLicenseData,
  getStoreLicenseData,
} from '../lib/pdfGenerator';
import { doesOfferBelongToStore, isMainStoreOffer } from '../lib/storeOfferScope';

interface StoreLicenseCardModalProps {
  licenseTarget: string; // 'main' | 'MAIN-HUB-001' | store slug | store id | storeNumber
  onClose: () => void;
  onVisitStore: (storeSlug: string | null) => void;
  onShowToast?: (msg: string) => void;
}

export const StoreLicenseCardModal: React.FC<StoreLicenseCardModalProps> = ({
  licenseTarget,
  onClose,
  onVisitStore,
  onShowToast,
}) => {
  const { stores, siteSettings, bundles, loading } = useData();
  const [licenseQrDataUrl, setLicenseQrDataUrl] = useState<string | null>(null);
  const [loadingQr, setLoadingQr] = useState(false);
  const [downloadingPdf, setDownloadingPdf] = useState(false);
  const [copiedLink, setCopiedLink] = useState(false);

  const normalized = licenseTarget.trim().toLowerCase();
  const isMainStore = normalized === 'main' || normalized === 'main-hub-001' || normalized === 'hub';

  const matchedStore = !isMainStore
    ? stores.find(
        (s) =>
          s.slug?.toLowerCase() === normalized ||
          s.id?.toLowerCase() === normalized ||
          s.storeNumber?.toLowerCase() === normalized
      ) || null
    : null;

  const origin = typeof window !== 'undefined' ? window.location.origin : 'https://vidziko.co.ke';

  const licenseData = isMainStore
    ? getMainStoreLicenseData(origin, {
        storeName: `${siteSettings.title || 'Bingwa Data Solutions'} (Main Store)`,
        contactPhone: siteSettings.supportPhone,
        contactEmail: siteSettings.supportEmail,
        paybillNumber: siteSettings.paybillNumber,
        accountName: siteSettings.accountName,
      })
    : matchedStore
    ? getStoreLicenseData(matchedStore, origin)
    : null;

  useEffect(() => {
    let active = true;
    if (!licenseData) {
      setLicenseQrDataUrl(null);
      return;
    }
    setLoadingQr(true);
    generateQrCodeDataUrl(licenseData.licenseVerifyUrl)
      .then((url) => {
        if (active) setLicenseQrDataUrl(url);
      })
      .catch((err) => console.error('Failed to generate license QR:', err))
      .finally(() => {
        if (active) setLoadingQr(false);
      });
    return () => {
      active = false;
    };
  }, [licenseData?.licenseVerifyUrl]);

  const handleDownloadPdf = async () => {
    if (!licenseData) return;
    setDownloadingPdf(true);
    try {
      const pdf = await generateStoreLicensePdfWithQr({
        ...licenseData,
        qrCodeDataUrl: licenseQrDataUrl || undefined,
      });
      pdf.save(`${licenseData.licenseNumber}_Store_License.pdf`);
      onShowToast?.('Official Store License PDF downloaded.');
    } catch (err: any) {
      onShowToast?.('Failed to download Store License: ' + (err?.message || 'Unknown error'));
    } finally {
      setDownloadingPdf(false);
    }
  };

  const handleCopyVerifyLink = () => {
    if (!licenseData) return;
    navigator.clipboard.writeText(licenseData.licenseVerifyUrl);
    setCopiedLink(true);
    onShowToast?.('License verification link copied.');
    setTimeout(() => setCopiedLink(false), 2000);
  };

  const storeBundlesCount = isMainStore
    ? bundles.filter((b) => isMainStoreOffer(b)).length
    : matchedStore
    ? bundles.filter((b) => doesOfferBelongToStore(b, matchedStore)).length
    : 0;

  // Build masked sensitive details list (strict format: first 3 + ******** + last 3 or 2)
  const sensitiveEntries: { label: string; value: string }[] = isMainStore
    ? [
        { label: 'Store Proprietor', value: maskSensitiveValue('Super Administrator') },
        { label: 'Proprietor Email', value: maskSensitiveValue('omulanyaedward@gmail.com') },
        { label: 'Store Contact Email', value: siteSettings.supportEmail || 'bingwadatasolutions@gmail.com' },
        { label: 'Support Phone Number', value: siteSettings.supportPhone || '0114429864' },
        { label: 'M-Pesa Paybill No.', value: maskSensitiveValue(siteSettings.paybillNumber || '1446558') },
        { label: 'Account Reference', value: maskSensitiveValue(siteSettings.accountName || 'BINGWA DATA') },
        { label: 'Hub Account ID', value: maskSensitiveValue('MAIN-HUB-001') },
      ]
    : matchedStore
    ? [
        {
          label: 'Store Owner Name',
          value: maskSensitiveValue(matchedStore.ownerEmail?.split('@')[0] || matchedStore.name),
        },
        {
          label: 'Owner Account Email',
          value: maskSensitiveValue(matchedStore.ownerEmail || matchedStore.contactEmail),
        },
        {
          label: 'Store Contact Email',
          value: matchedStore.contactEmail || matchedStore.ownerEmail || 'Not Set',
        },
        {
          label: 'Support Phone Number',
          value: matchedStore.contactPhone || 'Not Set',
        },
        ...(matchedStore.paymentConfig?.paybillNumber
          ? [
              {
                label: 'M-Pesa Paybill No.',
                value: maskSensitiveValue(matchedStore.paymentConfig.paybillNumber),
              },
            ]
          : []),
        ...(matchedStore.paymentConfig?.accountNumber
          ? [
              {
                label: 'Paybill Account No.',
                value: maskSensitiveValue(matchedStore.paymentConfig.accountNumber),
              },
            ]
          : []),
        ...(matchedStore.paymentConfig?.tillNumber
          ? [
              {
                label: 'M-Pesa Buy Goods Till',
                value: maskSensitiveValue(matchedStore.paymentConfig.tillNumber),
              },
            ]
          : []),
        {
          label: 'Merchant Account UID',
          value: maskSensitiveValue(matchedStore.ownerUid || matchedStore.id),
        },
        {
          label: 'License Payment Ref.',
          value: maskSensitiveValue(
            matchedStore.subscription?.mpesaReceipt ||
              matchedStore.subscription?.mpesaRef ||
              matchedStore.id
          ),
        },
      ]
    : [];

  return (
    <div
      className="fixed inset-0 z-70 w-full h-[100dvh] bg-white flex flex-col overflow-hidden"
      role="dialog"
      aria-modal="true"
      aria-labelledby="store-license-card-title"
    >
      <div className="bg-white w-full h-full overflow-hidden flex flex-col">
        {/* Top Authority Bar */}
        <div className="bg-slate-900 text-white px-6 py-5 flex items-start justify-between gap-4 border-b border-slate-800 shrink-0">
          <div className="space-y-1">
            <div className="text-xs font-medium text-slate-300 flex flex-wrap items-center gap-2">
              <span>Vidziko Data Solutions</span>
              <span aria-hidden="true">·</span>
              <span>Official Store &amp; License Verification Card</span>
            </div>
            <h2
              id="store-license-card-title"
              className="text-xl sm:text-2xl font-bold tracking-tight text-white"
            >
              {licenseData ? licenseData.storeName : loading ? 'Verifying Store License...' : 'License Not Found'}
            </h2>
            {licenseData && (
              <div className="text-xs text-slate-300 font-mono tabular-nums flex flex-wrap items-center gap-2 pt-0.5">
                <span>License: {licenseData.licenseNumber}</span>
                <span aria-hidden="true">·</span>
                <span>Store ID: {licenseData.storeNumber}</span>
              </div>
            )}
          </div>

          <button
            type="button"
            onClick={onClose}
            aria-label="Close verification card"
            className="p-2 text-slate-300 hover:text-white hover:bg-white/10 rounded-lg transition-colors cursor-pointer shrink-0"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* Scrollable Card Body */}
        <div className="p-6 overflow-y-auto space-y-6">
          {!isMainStore && loading && !matchedStore ? (
            <div className="py-16 text-center space-y-2">
              <div className="text-sm font-semibold text-slate-700">Loading store &amp; license registry...</div>
              <p className="text-xs text-slate-500">Verifying license credentials for {licenseTarget}</p>
            </div>
          ) : !licenseData ? (
            <div className="py-10 text-center space-y-4">
              <div className="w-12 h-12 rounded-xl bg-amber-50 border border-amber-200 text-amber-700 flex items-center justify-center mx-auto">
                <AlertTriangle className="w-6 h-6" />
              </div>
              <div className="space-y-1">
                <h3 className="text-lg font-bold text-slate-900">Store License Record Not Found</h3>
                <p className="text-sm text-slate-600 max-w-md mx-auto">
                  No active or registered store license matches <span className="font-mono font-semibold">{licenseTarget}</span>.
                </p>
              </div>
              <button
                type="button"
                onClick={() => onVisitStore(null)}
                className="px-4 py-2 rounded-lg bg-slate-900 hover:bg-slate-800 text-white text-xs font-semibold cursor-pointer"
              >
                Go to Main Store
              </button>
            </div>
          ) : (
            <>
              {/* License Status Verification Strip */}
              <div
                className={`rounded-xl px-4 py-3.5 border flex flex-col sm:flex-row sm:items-center justify-between gap-3 ${
                  licenseData.isActive
                    ? 'bg-emerald-50/80 border-emerald-200 text-emerald-950'
                    : 'bg-amber-50 border-amber-200 text-amber-950'
                }`}
              >
                <div className="flex items-start sm:items-center gap-3">
                  {licenseData.isActive ? (
                    <CheckCircle2 className="w-5 h-5 text-emerald-700 shrink-0 mt-0.5 sm:mt-0" />
                  ) : (
                    <AlertTriangle className="w-5 h-5 text-amber-700 shrink-0 mt-0.5 sm:mt-0" />
                  )}
                  <div>
                    <div className="text-sm font-bold">{licenseData.status}</div>
                    <div className="text-xs opacity-80">
                      {licenseData.isActive
                        ? 'This store holds a verified operating license and is authorized to serve customers.'
                        : 'This store license has expired or is currently suspended pending renewal.'}
                    </div>
                  </div>
                </div>
                <div className="text-xs font-mono font-bold tabular-nums shrink-0">
                  {licenseData.licenseNumber}
                </div>
              </div>

              {/* Section 1: Store Details + Store License Details (2 Columns) */}
              <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
                {/* Store Details */}
                <section className="space-y-3">
                  <h3 className="text-sm font-bold text-slate-900 border-b border-slate-200 pb-2">
                    Store Details
                  </h3>
                  <dl className="divide-y divide-slate-100 text-xs">
                    <div className="py-2 flex justify-between gap-4">
                      <dt className="text-slate-500 font-medium">Store Name</dt>
                      <dd className="text-slate-900 font-semibold text-right">{licenseData.storeName}</dd>
                    </div>
                    <div className="py-2 flex justify-between gap-4">
                      <dt className="text-slate-500 font-medium">Store Reference</dt>
                      <dd className="text-slate-900 font-mono font-semibold tabular-nums text-right">
                        {licenseData.storeNumber}
                      </dd>
                    </div>
                    <div className="py-2 flex justify-between gap-4">
                      <dt className="text-slate-500 font-medium">Store Type</dt>
                      <dd className="text-slate-900 font-semibold text-right">
                        {isMainStore ? 'Central Main Hub' : 'Licensed Merchant Store'}
                      </dd>
                    </div>
                    <div className="py-2 flex justify-between gap-4">
                      <dt className="text-slate-500 font-medium">Published Products</dt>
                      <dd className="text-slate-900 font-mono font-semibold tabular-nums text-right">
                        {storeBundlesCount} packages
                      </dd>
                    </div>
                    <div className="py-2 flex justify-between gap-4">
                      <dt className="text-slate-500 font-medium">Storefront URL</dt>
                      <dd className="text-sky-700 font-mono text-right break-all">
                        {isMainStore ? '/' : `/?store=${matchedStore?.slug}`}
                      </dd>
                    </div>
                    <div className="py-2 flex justify-between gap-4">
                      <dt className="text-slate-500 font-medium">Support Phone</dt>
                      <dd className="text-slate-900 font-mono font-semibold text-right">
                        {isMainStore
                          ? siteSettings.supportPhone || '0114429864'
                          : matchedStore?.contactPhone || 'Not Set'}
                      </dd>
                    </div>
                    <div className="py-2 flex justify-between gap-4">
                      <dt className="text-slate-500 font-medium">Support Email</dt>
                      <dd className="text-slate-900 font-semibold text-right break-all">
                        {isMainStore
                          ? siteSettings.supportEmail || 'bingwadatasolutions@gmail.com'
                          : matchedStore?.contactEmail || matchedStore?.ownerEmail || 'Not Set'}
                      </dd>
                    </div>
                  </dl>
                </section>

                {/* Store License Details */}
                <section className="space-y-3">
                  <h3 className="text-sm font-bold text-slate-900 border-b border-slate-200 pb-2">
                    Store License Details
                  </h3>
                  <dl className="divide-y divide-slate-100 text-xs">
                    <div className="py-2 flex justify-between gap-4">
                      <dt className="text-slate-500 font-medium">License Number</dt>
                      <dd className="text-emerald-800 font-mono font-bold tabular-nums text-right">
                        {licenseData.licenseNumber}
                      </dd>
                    </div>
                    <div className="py-2 flex justify-between gap-4">
                      <dt className="text-slate-500 font-medium">Issuing Authority</dt>
                      <dd className="text-slate-900 font-semibold text-right">
                        {licenseData.issuingAuthority || 'Vidziko Data Solutions'}
                      </dd>
                    </div>
                    <div className="py-2 flex justify-between gap-4">
                      <dt className="text-slate-500 font-medium">Authorization Tier</dt>
                      <dd className="text-slate-900 font-semibold text-right">{licenseData.planName}</dd>
                    </div>
                    <div className="py-2 flex justify-between gap-4">
                      <dt className="text-slate-500 font-medium">Issue Date</dt>
                      <dd className="text-slate-900 font-mono tabular-nums text-right">{licenseData.issuedDate}</dd>
                    </div>
                    <div className="py-2 flex justify-between gap-4">
                      <dt className="text-slate-500 font-medium">Valid Until</dt>
                      <dd className="text-slate-900 font-mono tabular-nums text-right">{licenseData.expiryDate}</dd>
                    </div>
                  </dl>
                </section>
              </div>

              {/* Section 2: Sensitive Store Details (Protected & Masked) */}
              <section className="bg-slate-50 rounded-xl p-4 sm:p-5 border border-slate-200 space-y-3">
                <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-1 border-b border-slate-200 pb-2.5">
                  <div className="flex items-center gap-2 text-sm font-bold text-slate-900">
                    <Lock className="w-4 h-4 text-slate-600" />
                    <span>Protected Sensitive Store Details</span>
                  </div>
                  <span className="text-[11px] text-slate-500">
                    Masked format: first 3 characters · ******** · last 3/2 characters
                  </span>
                </div>

                <dl className="grid grid-cols-1 sm:grid-cols-2 gap-x-8 gap-y-2.5 text-xs">
                  {sensitiveEntries.map((item) => (
                    <div
                      key={item.label}
                      className="flex items-center justify-between gap-3 py-1.5 border-b border-slate-200/70 last:border-b-0 sm:last:border-b"
                    >
                      <dt className="text-slate-600 font-medium">{item.label}</dt>
                      <dd className="font-mono font-bold text-slate-900 tabular-nums tracking-tight">
                        {item.value}
                      </dd>
                    </div>
                  ))}
                </dl>
              </section>

              {/* Section 3: Scannable License QR Code */}
              <section className="flex flex-col sm:flex-row items-center gap-5 pt-2 border-t border-slate-200">
                <div className="p-2.5 bg-white rounded-xl border border-slate-200 shadow-xs shrink-0">
                  {loadingQr ? (
                    <div className="w-28 h-28 flex items-center justify-center text-[11px] text-slate-400">
                      Loading QR...
                    </div>
                  ) : licenseQrDataUrl ? (
                    <img
                      src={licenseQrDataUrl}
                      alt={`License QR code for ${licenseData.storeName}`}
                      className="w-28 h-28 object-contain"
                    />
                  ) : (
                    <div className="w-28 h-28 flex items-center justify-center text-slate-400">
                      <QrCode className="w-8 h-8" />
                    </div>
                  )}
                </div>

                <div className="flex-1 space-y-2 text-center sm:text-left">
                  <h4 className="text-sm font-bold text-slate-900">License Verification QR Code</h4>
                  <p className="text-xs text-slate-600 leading-relaxed">
                    Scanning this QR code opens this verification card showing the store details, license credential, and masked sensitive records.
                  </p>
                  <p className="text-[11px] font-mono text-slate-500 break-all">{licenseData.licenseVerifyUrl}</p>
                  <div className="flex flex-wrap items-center justify-center sm:justify-start gap-2 pt-1">
                    {licenseQrDataUrl && (
                      <a
                        href={licenseQrDataUrl}
                        download={`${licenseData.licenseNumber}_QR_Code.png`}
                        className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-slate-300 bg-white hover:bg-slate-50 text-slate-800 text-xs font-semibold transition-colors whitespace-nowrap shrink-0"
                      >
                        <Download className="w-3.5 h-3.5" />
                        <span>Download License QR (PNG)</span>
                      </a>
                    )}
                    <button
                      type="button"
                      onClick={handleCopyVerifyLink}
                      className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-slate-300 bg-white hover:bg-slate-50 text-slate-800 text-xs font-semibold transition-colors cursor-pointer whitespace-nowrap shrink-0"
                    >
                      <Copy className="w-3.5 h-3.5" />
                      <span>{copiedLink ? 'Copied Link' : 'Copy Verify Link'}</span>
                    </button>
                  </div>
                </div>
              </section>
            </>
          )}
        </div>

        {/* Footer Actions */}
        {licenseData && (
          <div className="px-6 py-4 bg-slate-50 border-t border-slate-200 flex flex-wrap items-center justify-between gap-3 shrink-0">
            <button
              type="button"
              onClick={handleDownloadPdf}
              disabled={downloadingPdf}
              className="inline-flex items-center gap-2 px-4 py-2 rounded-lg bg-[#0a9f35] hover:bg-[#087e2a] text-white text-xs font-bold transition-colors cursor-pointer disabled:opacity-60 whitespace-nowrap shrink-0"
            >
              <ShieldCheck className="w-4 h-4" />
              <span>{downloadingPdf ? 'Generating PDF...' : 'Download Store License (PDF)'}</span>
            </button>

            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => onVisitStore(isMainStore ? null : matchedStore?.slug || null)}
                className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg bg-slate-900 hover:bg-slate-800 text-white text-xs font-semibold transition-colors cursor-pointer whitespace-nowrap shrink-0"
              >
                <ExternalLink className="w-3.5 h-3.5" />
                <span>{isMainStore ? 'Open Main Store' : 'Visit Storefront'}</span>
              </button>
              <button
                type="button"
                onClick={onClose}
                className="px-4 py-2 rounded-lg border border-slate-300 bg-white hover:bg-slate-100 text-slate-700 text-xs font-semibold transition-colors cursor-pointer whitespace-nowrap shrink-0"
              >
                Close
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
};
