import React, { useState, useEffect } from 'react';
import { useData } from '../context/DataContext';
import {
  PhoneCall,
  Mail,
  FileDown,
  MessageCircle,
  Users,
  Store as StoreIcon,
  QrCode,
  ShieldCheck,
  Download,
  Copy,
  X,
  ExternalLink,
} from 'lucide-react';
import { getStoreTheme } from '../lib/storeThemes';
import {
  generateQrCodeDataUrl,
  generateStoreLicensePdfWithQr,
  getMainStoreLicenseData,
  getStoreLicenseData,
} from '../lib/pdfGenerator';
import {
  sanitizeSafeCatalogOrImageUrl,
  sanitizeSafeExternalUrl,
} from '../lib/securityUtils';

interface FooterProps {
  onOpenLicenseCard?: (target: string) => void;
}

export const Footer: React.FC<FooterProps> = ({ onOpenLicenseCard }) => {
  const { siteSettings, currentStore } = useData();
  const storeTheme = getStoreTheme(currentStore?.theme);

  const [qrModalOpen, setQrModalOpen] = useState(false);
  const [qrTab, setQrTab] = useState<'store' | 'license'>('store');
  const [qrDataUrl, setQrDataUrl] = useState<string | null>(null);
  const [licenseQrDataUrl, setLicenseQrDataUrl] = useState<string | null>(null);
  const [loadingQr, setLoadingQr] = useState(false);
  const [downloadingLicense, setDownloadingLicense] = useState(false);
  const [copiedLink, setCopiedLink] = useState(false);

  const phone = siteSettings.supportPhone || '0114429864';
  const email = siteSettings.supportEmail || 'bingwadatasolutions@gmail.com';
  const origin = typeof window !== 'undefined' ? window.location.origin : 'https://vidziko.co.ke';

  const activeStoreUrl = currentStore ? `${origin}/?store=${currentStore.slug}` : `${origin}/`;
  const activeLicenseTarget = currentStore ? currentStore.slug : 'main';
  const activeLicenseVerifyUrl = `${origin}/?license=${encodeURIComponent(activeLicenseTarget)}`;
  const activeStoreName = currentStore
    ? currentStore.name
    : siteSettings.title || 'Bingwa Data Solutions';
  const activeStoreNumber = currentStore
    ? currentStore.storeNumber || `STORE-${currentStore.id.slice(0, 6).toUpperCase()}`
    : 'MAIN-HUB-001';
  const activeLicenseNumber = `LIC-${activeStoreNumber}`;

  useEffect(() => {
    setQrDataUrl(null);
    setLicenseQrDataUrl(null);
  }, [activeStoreUrl]);

  const handleOpenQrModal = async (initialTab: 'store' | 'license' = 'store') => {
    setQrTab(initialTab);
    setQrModalOpen(true);
    if (!qrDataUrl || !licenseQrDataUrl) {
      setLoadingQr(true);
      try {
        const [storeQr, licQr] = await Promise.all([
          qrDataUrl ? Promise.resolve(qrDataUrl) : generateQrCodeDataUrl(activeStoreUrl),
          licenseQrDataUrl ? Promise.resolve(licenseQrDataUrl) : generateQrCodeDataUrl(activeLicenseVerifyUrl),
        ]);
        setQrDataUrl(storeQr);
        setLicenseQrDataUrl(licQr);
      } catch (e) {
        console.error('Failed to generate Store QR:', e);
      } finally {
        setLoadingQr(false);
      }
    }
  };

  const handleDownloadStoreLicense = async () => {
    setDownloadingLicense(true);
    try {
      let licQr = licenseQrDataUrl;
      if (!licQr) {
        licQr = await generateQrCodeDataUrl(activeLicenseVerifyUrl);
        setLicenseQrDataUrl(licQr);
      }

      const licenseData = currentStore
        ? getStoreLicenseData(currentStore, origin, licQr || undefined)
        : getMainStoreLicenseData(origin, {
            storeName: `${siteSettings.title || 'Bingwa Data Solutions'} (Main Store)`,
            contactPhone: phone,
            contactEmail: email,
            paybillNumber: siteSettings.paybillNumber,
            accountName: siteSettings.accountName,
            qrCodeDataUrl: licQr || undefined,
          });

      const pdf = await generateStoreLicensePdfWithQr(licenseData);
      pdf.save(`${licenseData.licenseNumber}_Store_License.pdf`);
    } catch (e) {
      console.error('Failed to download Store License PDF:', e);
    } finally {
      setDownloadingLicense(false);
    }
  };

  const formatWhatsAppNumber = (rawPhone?: string | null) => {
    if (!rawPhone) return '';
    let cleaned = rawPhone.replace(/[^0-9]/g, '');
    if (cleaned.startsWith('07') || cleaned.startsWith('01')) {
      cleaned = '254' + cleaned.slice(1);
    }
    return cleaned;
  };

  const cleanWaNumber = currentStore ? formatWhatsAppNumber(currentStore.whatsappNumber) : '';
  const waGroupLink = sanitizeSafeExternalUrl(currentStore?.whatsappGroupLink);
  const safeStoreCatalogUrl = sanitizeSafeCatalogOrImageUrl(currentStore?.catalogUrl);
  const safeMainLogoUrl = sanitizeSafeCatalogOrImageUrl(siteSettings.storeLogoUrl);
  const safeMainChannelLink = sanitizeSafeExternalUrl(siteSettings.whatsappChannelLink);

  const hasStoreCustomButtons = Boolean(
    currentStore &&
    (safeStoreCatalogUrl || cleanWaNumber || waGroupLink)
  );

  const displayedQrUrl = qrTab === 'license' ? licenseQrDataUrl : qrDataUrl;
  const displayedLink = qrTab === 'license' ? activeLicenseVerifyUrl : activeStoreUrl;

  return (
    <footer className="border-t border-gray-200 bg-white py-8 mt-12">
      <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8">
        {/* Store-Specific Footer Actions: Catalog & WhatsApp Community (Only rendered if on a store and store owner added them) */}
        {hasStoreCustomButtons && currentStore && (
          <div className={`mb-6 pb-6 border-b border-gray-200 flex flex-col md:flex-row md:items-center justify-between gap-4 ${storeTheme.footerBoxBg} p-4 sm:p-5 rounded-2xl border ${storeTheme.footerBoxBorder} shadow-xs`}>
            <div className="flex items-center gap-3">
              {sanitizeSafeCatalogOrImageUrl(currentStore.storeLogoUrl) ? (
                <img
                  src={sanitizeSafeCatalogOrImageUrl(currentStore.storeLogoUrl)}
                  alt={currentStore.name}
                  className="w-10 h-10 rounded-xl object-cover border border-gray-200 bg-white flex-shrink-0 shadow-2xs"
                />
              ) : (
                <div className={`w-10 h-10 rounded-xl ${storeTheme.iconBoxBg} border ${storeTheme.iconBoxBorder} flex items-center justify-center ${storeTheme.iconBoxColor} flex-shrink-0`}>
                  <StoreIcon className="w-5 h-5" />
                </div>
              )}
              <div>
                <div className="font-extrabold text-sm sm:text-base text-gray-900 leading-tight">
                  {currentStore.name}
                </div>
                <div className="text-[11px] text-gray-600 mt-0.5">
                  Official vendor catalog &amp; customer community links
                </div>
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-2.5">
              {/* 1. Catalog Download Button */}
              {safeStoreCatalogUrl && (
                <a
                  href={safeStoreCatalogUrl}
                  download={currentStore.catalogFileName || `${currentStore.name.replace(/[^a-zA-Z0-9]/g, '_')}_catalog`}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center gap-2 px-4 py-2.5 rounded-xl text-white text-xs font-black shadow-sm transition-all cursor-pointer hover:opacity-90"
                  style={{ backgroundColor: storeTheme.primaryColor }}
                  title={`Download ${currentStore.name} catalog`}
                >
                  <FileDown className="w-4 h-4 text-white" />
                  <span>Catalog</span>
                </a>
              )}

              {/* 2. Chat on WhatsApp Button */}
              {currentStore.whatsappNumber && cleanWaNumber && (
                <a
                  href={`https://wa.me/${cleanWaNumber}?text=${encodeURIComponent(`Hello ${currentStore.name}, I would like to make an inquiry.`)}`}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center gap-2 px-4 py-2.5 rounded-xl bg-[#25D366] hover:bg-[#1ebe5b] text-white text-xs font-black shadow-sm transition-all cursor-pointer"
                  title="Chat directly on WhatsApp"
                >
                  <MessageCircle className="w-4 h-4 text-white fill-white" />
                  <span>Chat on WhatsApp</span>
                </a>
              )}

              {/* 3. Join our chanel or group and stay updated Button */}
              {currentStore.whatsappGroupLink && waGroupLink && (
                <a
                  href={waGroupLink}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center gap-2 px-4 py-2.5 rounded-xl bg-[#075e54] hover:bg-[#128C7E] text-white text-xs font-black shadow-sm transition-all cursor-pointer"
                  title="Join our WhatsApp channel or group"
                >
                  <Users className="w-4 h-4 text-white" />
                  <span>Join our chanel or group and stay updated</span>
                </a>
              )}
            </div>
          </div>
        )}

        {/* Main Store Logo/Badge & WhatsApp Channel / Group Bar */}
        {!currentStore && (safeMainChannelLink || siteSettings.supportWhatsApp || safeMainLogoUrl) && (
          <div className="mb-6 pb-6 border-b border-gray-200 flex flex-col md:flex-row md:items-center justify-between gap-4 bg-emerald-50/50 p-4 sm:p-5 rounded-2xl border border-emerald-200 shadow-xs">
            <div className="flex items-center gap-3">
              {safeMainLogoUrl ? (
                <img
                  src={safeMainLogoUrl}
                  alt={activeStoreName}
                  className="w-11 h-11 rounded-xl object-cover border border-emerald-200 bg-white shrink-0 shadow-2xs"
                />
              ) : (
                <div className="w-11 h-11 rounded-xl bg-[#0a9f35] text-white flex items-center justify-center font-black text-lg shrink-0 shadow-2xs">
                  {(activeStoreName || 'B').trim().charAt(0).toUpperCase() || 'B'}
                </div>
              )}
              <div>
                <div className="font-extrabold text-sm sm:text-base text-gray-900 leading-tight flex flex-wrap items-center gap-2">
                  <span>{activeStoreName}</span>
                  {siteSettings.badge && (
                    <span className="text-[10px] font-black uppercase px-2 py-0.5 rounded bg-emerald-100 text-emerald-800 border border-emerald-200">
                      {siteSettings.badge}
                    </span>
                  )}
                </div>
                <div className="text-[11px] text-gray-600 mt-0.5">
                  Official main store community updates &amp; customer WhatsApp support
                </div>
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-2.5">
              {siteSettings.supportWhatsApp && formatWhatsAppNumber(siteSettings.supportWhatsApp) && (
                <a
                  href={`https://wa.me/${formatWhatsAppNumber(siteSettings.supportWhatsApp)}?text=${encodeURIComponent(`Hello ${activeStoreName}, I would like to make an inquiry.`)}`}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center gap-2 px-4 py-2.5 rounded-xl bg-[#25D366] hover:bg-[#1ebe5b] text-white text-xs font-black shadow-sm transition-all cursor-pointer"
                  title="Chat directly on WhatsApp"
                >
                  <MessageCircle className="w-4 h-4 text-white fill-white" />
                  <span>Chat on WhatsApp</span>
                </a>
              )}

              {safeMainChannelLink && (
                <a
                  href={safeMainChannelLink}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center gap-2 px-4 py-2.5 rounded-xl bg-[#075e54] hover:bg-[#128C7E] text-white text-xs font-black shadow-sm transition-all cursor-pointer"
                  title="Join our WhatsApp channel or group"
                >
                  <Users className="w-4 h-4 text-white" />
                  <span>Join our WhatsApp channel or group</span>
                </a>
              )}
            </div>
          </div>
        )}

        {/* Store Verification Bar: Official Store QR Code & Operating License (Shown on both Main Store & Vendor Stores) */}
        <div className="mb-6 pb-6 border-b border-gray-200 flex flex-col lg:flex-row lg:items-center justify-between gap-4 bg-emerald-50/70 p-4 sm:p-5 rounded-2xl border border-emerald-200 shadow-2xs">
          <div className="flex items-center gap-3">
            <div className="w-10 h-10 rounded-xl bg-white border border-emerald-200 flex items-center justify-center text-[#0a9f35] shrink-0 shadow-2xs">
              <ShieldCheck className="w-5 h-5" />
            </div>
            <div>
              <div className="font-extrabold text-sm text-gray-900 leading-tight">
                {activeStoreName} — Official Store QR Code &amp; License ({activeLicenseNumber})
              </div>
              <div className="text-[11px] text-gray-600 mt-0.5">
                Scan the License QR code to inspect the Store &amp; License Card with protected credentials, or download the official PDF
              </div>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => handleOpenQrModal('store')}
              className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-white hover:bg-emerald-50 text-emerald-900 border border-emerald-300 text-xs font-extrabold cursor-pointer shadow-2xs transition-colors whitespace-nowrap shrink-0"
            >
              <QrCode className="w-3.5 h-3.5 text-[#0a9f35]" />
              <span>{currentStore ? 'Store & License QR' : 'Main Store & License QR'}</span>
            </button>

            {onOpenLicenseCard && (
              <button
                type="button"
                onClick={() => onOpenLicenseCard(activeLicenseTarget)}
                className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-slate-900 hover:bg-slate-800 text-white text-xs font-extrabold cursor-pointer shadow-xs transition-colors whitespace-nowrap shrink-0"
              >
                <ExternalLink className="w-3.5 h-3.5" />
                <span>View License Card</span>
              </button>
            )}

            <button
              type="button"
              onClick={handleDownloadStoreLicense}
              disabled={downloadingLicense}
              className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-[#0a9f35] hover:bg-[#087e2a] text-white text-xs font-extrabold cursor-pointer shadow-xs transition-colors disabled:opacity-60 whitespace-nowrap shrink-0"
            >
              <ShieldCheck className="w-3.5 h-3.5" />
              <span>{downloadingLicense ? 'Preparing License...' : 'Download Store License (PDF)'}</span>
            </button>
          </div>
        </div>

        {/* Global Footer Copyright & Central Support */}
        <div className="flex flex-col md:flex-row items-center justify-between gap-4 text-xs text-gray-500">
          <div className="flex items-center gap-2">
            <span className="font-extrabold text-gray-900">
              {currentStore ? currentStore.name : 'Bingwa Data Solutions'}
            </span>
            <span>•</span>
            <span>© {new Date().getFullYear()} All rights reserved.</span>
          </div>

          <div className="flex flex-wrap items-center gap-6 font-semibold text-gray-700">
            <a
              href={`tel:${currentStore?.contactPhone || phone}`}
              className="flex items-center gap-1.5 hover:text-[#0a9f35] transition-colors"
            >
              <PhoneCall className="w-3.5 h-3.5 text-[#0a9f35]" />
              <span>Support: {currentStore?.contactPhone || phone}</span>
            </a>
            <a
              href={`mailto:${currentStore?.contactEmail || email}`}
              className="flex items-center gap-1.5 hover:text-[#0a9f35] transition-colors"
            >
              <Mail className="w-3.5 h-3.5 text-[#0a9f35]" />
              <span>{currentStore?.contactEmail || email}</span>
            </a>
          </div>
        </div>
      </div>

      {/* Customer Store QR Code & Official Store License Modal */}
      {qrModalOpen && (
        <div className="fixed inset-0 z-70 flex items-center justify-center p-4 bg-black/60 backdrop-blur-2xs animate-in fade-in">
          <div className="bg-white rounded-3xl max-w-md w-full p-6 shadow-2xl border border-gray-100 space-y-4">
            <div className="flex items-center justify-between pb-3 border-b border-gray-100">
              <div className="flex items-center gap-2.5">
                <div className="w-10 h-10 rounded-xl bg-emerald-50 border border-emerald-200 flex items-center justify-center text-[#0a9f35]">
                  <QrCode className="w-5 h-5" />
                </div>
                <div>
                  <h4 className="text-lg font-black text-gray-900 tracking-tight">
                    {qrTab === 'license' ? 'License Verification QR' : 'Storefront QR Code'}
                  </h4>
                  <p className="text-xs text-gray-500">
                    {qrTab === 'license'
                      ? `Scan to view ${activeStoreName} license & masked details`
                      : `Scan to open ${activeStoreName}`}
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setQrModalOpen(false)}
                className="p-1.5 text-gray-400 hover:text-black hover:bg-gray-100 rounded-full cursor-pointer"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            {/* Segmented QR Type Switcher */}
            <div className="grid grid-cols-2 gap-1 p-1 bg-slate-100 rounded-xl">
              <button
                type="button"
                onClick={() => setQrTab('store')}
                className={`py-2 px-3 rounded-lg text-xs font-bold transition-colors cursor-pointer whitespace-nowrap ${
                  qrTab === 'store'
                    ? 'bg-white text-slate-900 shadow-xs'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                Storefront QR
              </button>
              <button
                type="button"
                onClick={() => setQrTab('license')}
                className={`py-2 px-3 rounded-lg text-xs font-bold transition-colors cursor-pointer whitespace-nowrap ${
                  qrTab === 'license'
                    ? 'bg-white text-slate-900 shadow-xs'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                License Verification QR
              </button>
            </div>

            <div className="bg-emerald-50/40 rounded-2xl p-5 border border-emerald-100 flex flex-col items-center text-center space-y-3">
              <div className="p-3 bg-white rounded-2xl shadow-md border border-gray-200">
                {loadingQr ? (
                  <div className="w-44 h-44 flex items-center justify-center text-xs font-bold text-gray-400 animate-pulse">
                    Generating QR Code...
                  </div>
                ) : displayedQrUrl ? (
                  <img
                    src={displayedQrUrl}
                    alt={`${activeStoreName} QR Code`}
                    className="w-44 h-44 rounded-xl object-contain"
                  />
                ) : (
                  <div className="w-44 h-44 flex items-center justify-center text-xs text-red-500">
                    Failed to generate QR
                  </div>
                )}
              </div>

              <div className="space-y-1">
                <div className="text-[11px] font-bold text-emerald-800">
                  {activeStoreNumber} · {activeLicenseNumber}
                </div>
                <h5 className="font-black text-base text-gray-900">{activeStoreName}</h5>
                <p className="text-xs text-gray-500 font-mono break-all">{displayedLink}</p>
              </div>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
              {displayedQrUrl && (
                <a
                  href={displayedQrUrl}
                  download={
                    qrTab === 'license'
                      ? `${activeLicenseNumber}_QR_Code.png`
                      : `${activeStoreNumber}_QR_Code.png`
                  }
                  className="p-3 bg-sky-50 border border-sky-200 hover:border-sky-300 rounded-xl text-left hover:bg-sky-100/70 transition-colors cursor-pointer flex items-center justify-between gap-2"
                >
                  <div>
                    <div className="text-xs font-extrabold text-sky-900">
                      {qrTab === 'license' ? 'License QR (PNG)' : 'Store QR (PNG)'}
                    </div>
                    <div className="text-[10px] text-gray-500">High-res image</div>
                  </div>
                  <Download className="w-4 h-4 text-sky-600 shrink-0" />
                </a>
              )}

              <button
                type="button"
                onClick={handleDownloadStoreLicense}
                disabled={downloadingLicense}
                className="p-3 bg-emerald-50 border border-emerald-200 hover:border-emerald-300 rounded-xl text-left hover:bg-emerald-100/70 transition-colors cursor-pointer flex items-center justify-between gap-2 disabled:opacity-60"
              >
                <div>
                  <div className="text-xs font-extrabold text-emerald-900">Store License</div>
                  <div className="text-[10px] text-gray-500">PDF with License QR</div>
                </div>
                <ShieldCheck className="w-4 h-4 text-emerald-600 shrink-0" />
              </button>
            </div>

            {onOpenLicenseCard && (
              <button
                type="button"
                onClick={() => {
                  setQrModalOpen(false);
                  onOpenLicenseCard(activeLicenseTarget);
                }}
                className="w-full py-2.5 px-4 rounded-xl bg-slate-900 hover:bg-slate-800 text-white text-xs font-bold flex items-center justify-center gap-2 cursor-pointer transition-colors"
              >
                <ExternalLink className="w-3.5 h-3.5" />
                <span>Open Store &amp; License Verification Card</span>
              </button>
            )}

            <div className="flex items-center justify-between gap-2 pt-2 border-t border-gray-100">
              <button
                type="button"
                onClick={() => {
                  navigator.clipboard.writeText(displayedLink);
                  setCopiedLink(true);
                  setTimeout(() => setCopiedLink(false), 2000);
                }}
                className="px-3.5 py-2 rounded-xl border border-gray-200 text-xs font-bold text-gray-700 hover:bg-gray-50 cursor-pointer flex items-center gap-1.5"
              >
                <Copy className="w-3.5 h-3.5 text-gray-500" />
                <span>{copiedLink ? 'Copied!' : 'Copy Link'}</span>
              </button>

              <button
                type="button"
                onClick={() => setQrModalOpen(false)}
                className="px-5 py-2 rounded-xl bg-gray-900 hover:bg-black text-white text-xs font-bold cursor-pointer"
              >
                Close
              </button>
            </div>
          </div>
        </div>
      )}
    </footer>
  );
};


