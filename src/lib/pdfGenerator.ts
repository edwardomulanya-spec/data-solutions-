import { jsPDF } from 'jspdf';
import QRCode from 'qrcode';
import { maskPhoneNumber, maskSensitiveValue } from './maskUtils';

export interface PaymentReceiptData {
  receiptNo: string;
  storeName: string;
  storeNumber: string;
  ownerName: string;
  ownerEmail: string;
  payerPhone: string;
  planName: string;
  amount: number;
  paidAt: string;
  expiresAt: string;
  storeUrl: string;
  qrCodeDataUrl?: string;
}

export interface StoreDetailsData {
  storeNumber: string;
  storeName: string;
  ownerName: string;
  storeUrl: string;
  storeEmail: string;
  contactPhone: string;
  contactEmail: string;
  activationDate: string;
  expiryDate: string;
  planName: string;
  qrCodeDataUrl?: string;
}

/**
 * Generates a high-resolution QR code data URL for a store or arbitrary link
 */
export async function generateQrCodeDataUrl(
  text: string,
  options?: { width?: number; margin?: number; darkColor?: string; lightColor?: string }
): Promise<string> {
  try {
    return await QRCode.toDataURL(text, {
      width: options?.width || 360,
      margin: options?.margin ?? 1,
      color: {
        dark: options?.darkColor || '#0f172a',
        light: options?.lightColor || '#ffffff',
      },
      errorCorrectionLevel: 'M',
    });
  } catch (err) {
    console.error('Error generating QR code data URL:', err);
    return '';
  }
}

/**
 * Generates an official M-Pesa Subscription Payment Receipt PDF
 */
export function generatePaymentReceiptPdf(data: PaymentReceiptData): jsPDF {
  const doc = new jsPDF({
    orientation: 'portrait',
    unit: 'mm',
    format: 'a4',
  });

  const pageWidth = doc.internal.pageSize.getWidth();

  // Top header banner (Emerald/Safaricom green)
  doc.setFillColor(10, 159, 53); // #0a9f35
  doc.rect(0, 0, pageWidth, 26, 'F');

  // Brand Name
  doc.setTextColor(255, 255, 255);
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(16);
  doc.text('VIDZIKO DATA HUB', 14, 13);

  doc.setFontSize(9);
  doc.setFont('helvetica', 'normal');
  doc.text('Official Telecom Marketplace & Vendor Network', 14, 19);

  // Receipt Label
  doc.setFontSize(11);
  doc.setFont('helvetica', 'bold');
  doc.text('PAYMENT RECEIPT', pageWidth - 14, 13, { align: 'right' });
  doc.setFontSize(9);
  doc.setFont('helvetica', 'normal');
  doc.text('M-PESA EXPRESS', pageWidth - 14, 19, { align: 'right' });

  // Receipt & Status Card
  doc.setFillColor(248, 250, 252); // #f8fafc
  doc.setDrawColor(226, 232, 240); // #e2e8f0
  doc.roundedRect(14, 32, pageWidth - 28, 24, 3, 3, 'FD');

  doc.setTextColor(100, 116, 139);
  doc.setFontSize(8);
  doc.setFont('helvetica', 'bold');
  doc.text('M-PESA RECEIPT NO:', 20, 40);
  doc.text('PAYMENT STATUS:', 85, 40);
  doc.text('TRANSACTION DATE:', 145, 40);

  doc.setTextColor(15, 23, 42);
  doc.setFontSize(11);
  doc.text(data.receiptNo, 20, 48);

  // Status Badge (Paid)
  doc.setTextColor(10, 159, 53);
  doc.setFont('helvetica', 'bold');
  doc.text('COMPLETED (PAID)', 85, 48);

  doc.setTextColor(15, 23, 42);
  doc.setFont('helvetica', 'normal');
  doc.setFontSize(9);
  doc.text(data.paidAt, 145, 48);

  // Billed To & Store Info Columns
  let y = 64;

  // Left Column: Customer & Store Owner Details
  doc.setFillColor(241, 245, 249);
  doc.rect(14, y, (pageWidth - 32) / 2, 7, 'F');
  doc.setTextColor(51, 65, 85);
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(9);
  doc.text('BILLED TO (STORE OWNER)', 18, y + 5);

  y += 12;
  doc.setFont('helvetica', 'normal');
  doc.setFontSize(9);
  doc.setTextColor(15, 23, 42);
  doc.text(`Name: ${data.ownerName || 'Store Owner'}`, 18, y);
  y += 6;
  doc.text(`Email: ${data.ownerEmail}`, 18, y);
  y += 6;
  doc.text(`M-Pesa Phone: ${maskPhoneNumber(data.payerPhone) || 'Not Set'}`, 18, y);

  // Right Column: Store Identification
  const rightX = 14 + (pageWidth - 32) / 2 + 4;
  let ry = 64;
  doc.setFillColor(241, 245, 249);
  doc.rect(rightX, ry, (pageWidth - 32) / 2, 7, 'F');
  doc.setTextColor(51, 65, 85);
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(9);
  doc.text('STORE IDENTITY', rightX + 4, ry + 5);

  ry += 12;
  doc.setFont('helvetica', 'normal');
  doc.setFontSize(9);
  doc.setTextColor(15, 23, 42);
  doc.text(`Store Name: ${data.storeName}`, rightX + 4, ry);
  ry += 6;
  doc.setFont('helvetica', 'bold');
  doc.setTextColor(10, 159, 53);
  doc.text(`Store Number: ${data.storeNumber}`, rightX + 4, ry);
  ry += 6;
  doc.setFont('helvetica', 'normal');
  doc.setTextColor(15, 23, 42);
  doc.text(`Link: ${data.storeUrl}`, rightX + 4, ry);

  // Table of Paid Items
  y = 96;
  doc.setFillColor(15, 23, 42); // dark slate table header
  doc.rect(14, y, pageWidth - 28, 8, 'F');
  doc.setTextColor(255, 255, 255);
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(9);
  doc.text('ITEM DESCRIPTION', 18, y + 5.5);
  doc.text('PERIOD', 110, y + 5.5);
  doc.text('AMOUNT (KES)', pageWidth - 18, y + 5.5, { align: 'right' });

  y += 8;
  doc.setFillColor(255, 255, 255);
  doc.setDrawColor(226, 232, 240);
  doc.rect(14, y, pageWidth - 28, 20, 'FD');

  doc.setTextColor(15, 23, 42);
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(10);
  doc.text(`Store Subscription — ${data.planName}`, 18, y + 8);
  doc.setFont('helvetica', 'normal');
  doc.setFontSize(8);
  doc.setTextColor(100, 116, 139);
  doc.text(`Full access, custom pricing & automated M-Pesa order gateway`, 18, y + 14);

  doc.setFontSize(9);
  doc.setTextColor(15, 23, 42);
  doc.text('30 Days', 110, y + 9);

  doc.setFont('helvetica', 'bold');
  doc.setFontSize(10);
  doc.text(`KES ${data.amount.toLocaleString()}`, pageWidth - 18, y + 9, { align: 'right' });

  // Summary Table
  y += 24;
  doc.setDrawColor(226, 232, 240);
  doc.line(pageWidth - 95, y, pageWidth - 14, y);

  y += 6;
  doc.setFont('helvetica', 'normal');
  doc.setFontSize(9);
  doc.setTextColor(100, 116, 139);
  doc.text('Subtotal:', pageWidth - 80, y);
  doc.setTextColor(15, 23, 42);
  doc.text(`KES ${data.amount.toLocaleString()}`, pageWidth - 18, y, { align: 'right' });

  y += 6;
  doc.setTextColor(100, 116, 139);
  doc.text('Processing Fee (0%):', pageWidth - 80, y);
  doc.setTextColor(15, 23, 42);
  doc.text('KES 0.00', pageWidth - 18, y, { align: 'right' });

  y += 7;
  doc.setFillColor(240, 253, 244); // light emerald
  doc.rect(pageWidth - 95, y - 4, 81, 10, 'F');
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(10);
  doc.setTextColor(10, 159, 53);
  doc.text('TOTAL PAID:', pageWidth - 80, y + 2.5);
  doc.text(`KES ${data.amount.toLocaleString()}`, pageWidth - 18, y + 2.5, { align: 'right' });

  // Validity Dates Box & QR Code card side by side
  y += 18;
  const qrCardWidth = 44;
  const mainBoxWidth = data.qrCodeDataUrl ? pageWidth - 28 - qrCardWidth - 4 : pageWidth - 28;

  doc.setFillColor(248, 250, 252);
  doc.setDrawColor(226, 232, 240);
  doc.roundedRect(14, y, mainBoxWidth, 38, 2, 2, 'FD');

  doc.setFontSize(8.5);
  doc.setTextColor(71, 85, 105);
  doc.setFont('helvetica', 'bold');
  doc.text('SUBSCRIPTION TIMELINE & ACCESS:', 18, y + 6);

  doc.setFont('helvetica', 'normal');
  doc.setFontSize(8.5);
  doc.setTextColor(15, 23, 42);
  doc.text(`Activated: ${data.paidAt}`, 18, y + 13);
  doc.text(`Valid Until: ${data.expiresAt}`, 18, y + 19);

  doc.setTextColor(10, 159, 53);
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(8);
  doc.text('• Direct Store Link:', 18, y + 26);
  doc.setTextColor(0, 102, 204);
  doc.setFont('helvetica', 'normal');
  doc.text(data.storeUrl, 18, y + 31);

  if (data.qrCodeDataUrl) {
    const qrX = 14 + mainBoxWidth + 4;
    doc.setFillColor(255, 255, 255);
    doc.setDrawColor(167, 243, 208); // green border
    doc.roundedRect(qrX, y, qrCardWidth, 38, 2, 2, 'FD');

    // QR Image
    doc.addImage(data.qrCodeDataUrl, 'PNG', qrX + (qrCardWidth - 26) / 2, y + 2.5, 26, 26);

    doc.setFontSize(7);
    doc.setFont('helvetica', 'bold');
    doc.setTextColor(10, 159, 53);
    doc.text('SCAN TO VISIT', qrX + qrCardWidth / 2, y + 31, { align: 'center' });

    doc.setFontSize(5.5);
    doc.setFont('helvetica', 'normal');
    doc.setTextColor(100, 116, 139);
    doc.text('Camera / QR Scanner', qrX + qrCardWidth / 2, y + 35, { align: 'center' });
  }

  // Footer Note & Stamp
  y += 44;
  doc.setFontSize(8);
  doc.setTextColor(148, 163, 184);
  doc.text(
    'This is a computer-generated receipt issued by Vidziko Data Hub upon successful M-Pesa verification. No physical signature is required.',
    14,
    y
  );

  doc.setFontSize(8);
  doc.setTextColor(10, 159, 53);
  doc.setFont('helvetica', 'bold');
  doc.text('AUTHENTICATED TRANSACTION • STORE IS ACTIVE AND FULLY PROVISIONED', 14, y + 6);

  return doc;
}

/**
 * Generates an official Store Details & Activation Certificate PDF
 */
export function generateStoreDetailsPdf(data: StoreDetailsData): jsPDF {
  const doc = new jsPDF({
    orientation: 'portrait',
    unit: 'mm',
    format: 'a4',
  });

  const pageWidth = doc.internal.pageSize.getWidth();

  // Decorative border
  doc.setDrawColor(10, 159, 53);
  doc.setLineWidth(1);
  doc.rect(8, 8, pageWidth - 16, doc.internal.pageSize.getHeight() - 16);
  doc.setLineWidth(0.2);

  // Header Banner
  doc.setFillColor(15, 23, 42); // #0f172a
  doc.rect(12, 12, pageWidth - 24, 28, 'F');

  doc.setTextColor(255, 255, 255);
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(18);
  doc.text('STORE ACTIVATION CERTIFICATE', pageWidth / 2, 24, { align: 'center' });

  doc.setFontSize(9);
  doc.setFont('helvetica', 'normal');
  doc.setTextColor(148, 163, 184);
  doc.text('VIDZIKO DATA SOLUTIONS • OFFICIAL VENDOR RECORD', pageWidth / 2, 32, { align: 'center' });

  // Prominent Store Number Box
  let y = 46;
  doc.setFillColor(240, 253, 244); // light green
  doc.setDrawColor(167, 243, 208); // green border
  doc.roundedRect(14, y, pageWidth - 28, 22, 3, 3, 'FD');

  doc.setTextColor(5, 150, 105);
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(9);
  doc.text('ASSIGNED STORE NUMBER:', pageWidth / 2, y + 7, { align: 'center' });

  doc.setFontSize(17);
  doc.setTextColor(6, 95, 70);
  doc.text(data.storeNumber, pageWidth / 2, y + 16, { align: 'center' });

  // Store Specifications List
  y = 76;
  doc.setTextColor(15, 23, 42);
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(13);
  doc.text('Registered Store Details', 14, y);

  y += 6;
  const items: [string, string][] = [
    ['Store Number', data.storeNumber],
    ['Store Name', data.storeName],
    ['Store Owner Name', data.ownerName],
    ['Store Link / URL', data.storeUrl],
    ['Store Registered Email', data.storeEmail],
    ['Contact Phone Number', maskPhoneNumber(data.contactPhone) || 'Not Set'],
    ['Contact Email Address', data.contactEmail || data.storeEmail],
    ['Date of Activation', data.activationDate],
    ['Date of Expiry', data.expiryDate],
    ['Subscription Plan', `${data.planName} (Active)`],
    ['Store Status', 'Verified, Active & Open for Public Customers'],
  ];

  doc.setFontSize(9.5);
  items.forEach(([label, value], idx) => {
    const rowY = y + idx * 9.5;
    // Alternating zebra row background
    if (idx % 2 === 0) {
      doc.setFillColor(248, 250, 252);
      doc.rect(14, rowY - 5, pageWidth - 28, 9.5, 'F');
    }

    doc.setFont('helvetica', 'bold');
    doc.setTextColor(71, 85, 105);
    doc.text(label, 18, rowY + 1.5);

    doc.setFont('helvetica', 'normal');
    if (label === 'Store Number' || label === 'Store Status') {
      doc.setFont('helvetica', 'bold');
      doc.setTextColor(10, 159, 53);
    } else if (label === 'Store Link / URL') {
      doc.setTextColor(0, 102, 204);
    } else {
      doc.setTextColor(15, 23, 42);
    }
    doc.text(value, 78, rowY + 1.5);
  });

  // Sharing & Management Instructions + QR Card
  y += items.length * 9.5 + 6;
  const qrBoxWidth = 48;
  const instWidth = data.qrCodeDataUrl ? pageWidth - 28 - qrBoxWidth - 4 : pageWidth - 28;

  doc.setFillColor(238, 242, 255); // Indigo tint
  doc.setDrawColor(199, 210, 254);
  doc.roundedRect(14, y, instWidth, 42, 2, 2, 'FD');

  doc.setTextColor(49, 46, 129);
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(9);
  doc.text('STORE OWNER MANAGEMENT & SHARING:', 18, y + 6);

  doc.setFont('helvetica', 'normal');
  doc.setFontSize(8);
  doc.setTextColor(30, 41, 59);
  doc.text('1. Your store is now active and accessible 24/7 at your unique store link.', 18, y + 13);
  doc.text('2. Share your store link or the QR code with customers via WhatsApp & flyers.', 18, y + 19);
  doc.text('3. Click "Add Product" in your store header to add custom bundles & retail prices.', 18, y + 25);
  doc.text('4. Customers who scan your QR code are directed straight to your storefront.', 18, y + 31);
  doc.setFont('helvetica', 'bold');
  doc.setTextColor(10, 159, 53);
  doc.text(`Official URL: ${data.storeUrl}`, 18, y + 37);

  if (data.qrCodeDataUrl) {
    const qrX = 14 + instWidth + 4;
    doc.setFillColor(255, 255, 255);
    doc.setDrawColor(167, 243, 208); // green border
    doc.roundedRect(qrX, y, qrBoxWidth, 42, 2, 2, 'FD');

    // QR Image
    doc.addImage(data.qrCodeDataUrl, 'PNG', qrX + (qrBoxWidth - 30) / 2, y + 2, 30, 30);

    doc.setFontSize(7.5);
    doc.setFont('helvetica', 'bold');
    doc.setTextColor(10, 159, 53);
    doc.text('SCAN TO VISIT STORE', qrX + qrBoxWidth / 2, y + 34.5, { align: 'center' });

    doc.setFontSize(6);
    doc.setFont('helvetica', 'normal');
    doc.setTextColor(100, 116, 139);
    doc.text('Mobile Camera / QR Scanner', qrX + qrBoxWidth / 2, y + 38.5, { align: 'center' });
  }

  // Verification Seal
  y += 48;
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(8.5);
  doc.setTextColor(10, 159, 53);
  doc.text('OFFICIALLY LICENSED AND PROVISIONED BY VIDZIKO DATA SOLUTIONS', pageWidth / 2, y, { align: 'center' });

  return doc;
}

/**
 * Async wrapper that ensures QR code data URL is created and embedded into the payment receipt PDF
 */
export async function generatePaymentReceiptPdfWithQr(data: PaymentReceiptData): Promise<jsPDF> {
  let qrCodeDataUrl = data.qrCodeDataUrl;
  if (!qrCodeDataUrl && data.storeUrl) {
    qrCodeDataUrl = await generateQrCodeDataUrl(data.storeUrl);
  }
  return generatePaymentReceiptPdf({ ...data, qrCodeDataUrl });
}

/**
 * Async wrapper that ensures QR code data URL is created and embedded into the store details PDF
 */
export async function generateStoreDetailsPdfWithQr(data: StoreDetailsData): Promise<jsPDF> {
  let qrCodeDataUrl = data.qrCodeDataUrl;
  if (!qrCodeDataUrl && data.storeUrl) {
    qrCodeDataUrl = await generateQrCodeDataUrl(data.storeUrl);
  }
  return generateStoreDetailsPdf({ ...data, qrCodeDataUrl });
}

export function getMainStoreDetailsData(
  origin?: string,
  overrides?: {
    storeName?: string;
    contactPhone?: string;
    contactEmail?: string;
    ownerEmail?: string;
    ownerName?: string;
    qrCodeDataUrl?: string;
  }
): StoreDetailsData {
  const host = origin || (typeof window !== 'undefined' ? window.location.origin : 'https://vidziko.co.ke');
  const email = overrides?.contactEmail || 'bingwadatasolutions@gmail.com';
  return {
    storeNumber: 'MAIN-HUB-001',
    storeName: overrides?.storeName || 'Bingwa Data Solutions (Main Store)',
    ownerName: overrides?.ownerName || 'Super Administrator',
    storeUrl: `${host}/`,
    storeEmail: overrides?.ownerEmail || email,
    contactPhone: overrides?.contactPhone || '0114429864',
    contactEmail: email,
    activationDate: 'Permanent / Core Store',
    expiryDate: 'Lifetime Active (Main Central Store)',
    planName: 'Enterprise Platform Hub',
    qrCodeDataUrl: overrides?.qrCodeDataUrl,
  };
}

export interface SalesReportOrderRow {
  date: string;
  storeName: string;
  phone: string;
  bundleName: string;
  amount: number;
  status: string;
  receipt: string;
}

export interface SalesReportData {
  reportTitle?: string;
  storeScope: string;
  dateRange: string;
  generatedAt: string;
  totalOrders: number;
  completedOrders: number;
  totalRevenue: number;
  orders: SalesReportOrderRow[];
}

/**
 * Generates an official Sales & Revenue Audit Report PDF across dates & stores
 */
export function generateSalesReportPdf(data: SalesReportData): jsPDF {
  const doc = new jsPDF({
    orientation: 'portrait',
    unit: 'mm',
    format: 'a4',
  });

  const pageWidth = doc.internal.pageSize.getWidth();

  // Top header banner (Navy / Slate #0f172a with emerald accent)
  doc.setFillColor(15, 23, 42);
  doc.rect(0, 0, pageWidth, 28, 'F');

  // Emerald accent strip
  doc.setFillColor(10, 159, 53);
  doc.rect(0, 27, pageWidth, 1.5, 'F');

  doc.setTextColor(255, 255, 255);
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(14);
  doc.text('VIDZIKO DATA HUB', 14, 11);

  doc.setFontSize(8);
  doc.setFont('helvetica', 'normal');
  doc.setTextColor(203, 213, 225);
  doc.text('Official Telecom Marketplace & Vendor Network • Sales Audit', 14, 17);
  doc.text(`Generated: ${data.generatedAt}`, 14, 22);

  doc.setFontSize(11);
  doc.setFont('helvetica', 'bold');
  doc.setTextColor(255, 255, 255);
  doc.text('SALES AUDIT REPORT', pageWidth - 14, 12, { align: 'right' });
  doc.setFontSize(8);
  doc.setFont('helvetica', 'bold');
  doc.setTextColor(167, 243, 208);
  doc.text(data.storeScope, pageWidth - 14, 17, { align: 'right' });
  doc.setFontSize(7.5);
  doc.setFont('helvetica', 'normal');
  doc.setTextColor(203, 213, 225);
  doc.text(data.dateRange, pageWidth - 14, 22, { align: 'right' });

  // Summary Metrics Cards
  let y = 35;
  const cardW = (pageWidth - 28 - 9) / 4;

  // Card 1: Gross Sales
  doc.setFillColor(240, 253, 244);
  doc.setDrawColor(187, 247, 208);
  doc.roundedRect(14, y, cardW, 18, 2, 2, 'FD');
  doc.setFontSize(6.5);
  doc.setFont('helvetica', 'bold');
  doc.setTextColor(22, 101, 52);
  doc.text('GROSS SALES (KES)', 17, y + 5.5);
  doc.setFontSize(10.5);
  doc.text(`KES ${data.totalRevenue.toLocaleString()}`, 17, y + 13);

  // Card 2: Total Orders
  doc.setFillColor(248, 250, 252);
  doc.setDrawColor(226, 232, 240);
  doc.roundedRect(14 + cardW + 3, y, cardW, 18, 2, 2, 'FD');
  doc.setFontSize(6.5);
  doc.setTextColor(71, 85, 105);
  doc.text('TRANSACTIONS', 14 + cardW + 6, y + 5.5);
  doc.setFontSize(10.5);
  doc.setTextColor(15, 23, 42);
  doc.text(String(data.totalOrders), 14 + cardW + 6, y + 13);

  // Card 3: Completed Orders
  doc.setFillColor(238, 242, 255);
  doc.setDrawColor(199, 210, 254);
  doc.roundedRect(14 + (cardW + 3) * 2, y, cardW, 18, 2, 2, 'FD');
  doc.setFontSize(6.5);
  doc.setTextColor(49, 46, 129);
  doc.text('COMPLETED PAID', 14 + (cardW + 3) * 2 + 5, y + 5.5);
  doc.setFontSize(10.5);
  doc.setTextColor(30, 27, 75);
  doc.text(String(data.completedOrders), 14 + (cardW + 3) * 2 + 5, y + 13);

  // Card 4: Success Rate
  const successRate = data.totalOrders > 0 ? Math.round((data.completedOrders / data.totalOrders) * 100) : 0;
  doc.setFillColor(254, 243, 199);
  doc.setDrawColor(253, 230, 138);
  doc.roundedRect(14 + (cardW + 3) * 3, y, cardW, 18, 2, 2, 'FD');
  doc.setFontSize(6.5);
  doc.setTextColor(146, 64, 14);
  doc.text('SUCCESS RATE', 14 + (cardW + 3) * 3 + 5, y + 5.5);
  doc.setFontSize(10.5);
  doc.setTextColor(120, 53, 15);
  doc.text(`${successRate}%`, 14 + (cardW + 3) * 3 + 5, y + 13);

  // Table Header
  y = 59;
  const drawTableHeader = (curY: number) => {
    doc.setFillColor(15, 23, 42);
    doc.rect(14, curY, pageWidth - 28, 7, 'F');
    doc.setFont('helvetica', 'bold');
    doc.setFontSize(7);
    doc.setTextColor(255, 255, 255);
    doc.text('DATE / TIME', 16, curY + 4.8);
    doc.text('STORE', 45, curY + 4.8);
    doc.text('CUSTOMER PHONE', 78, curY + 4.8);
    doc.text('BUNDLE / ITEM', 108, curY + 4.8);
    doc.text('RECEIPT / REF', 150, curY + 4.8);
    doc.text('STATUS', 176, curY + 4.8);
    doc.text('KES', pageWidth - 16, curY + 4.8, { align: 'right' });
  };

  drawTableHeader(y);
  y += 7;

  // Table Rows
  doc.setFont('helvetica', 'normal');
  doc.setFontSize(7);

  if (data.orders.length === 0) {
    doc.setFillColor(248, 250, 252);
    doc.rect(14, y, pageWidth - 28, 12, 'F');
    doc.setTextColor(100, 116, 139);
    doc.text('No sales records found for this period and filter.', pageWidth / 2, y + 7.5, { align: 'center' });
    y += 12;
  } else {
    data.orders.forEach((row, idx) => {
      // Check page break
      if (y > 275) {
        doc.addPage();
        y = 15;
        drawTableHeader(y);
        y += 7;
        doc.setFont('helvetica', 'normal');
        doc.setFontSize(7);
      }

      const isEven = idx % 2 === 0;
      doc.setFillColor(isEven ? 255 : 248, isEven ? 255 : 250, isEven ? 255 : 252);
      doc.rect(14, y, pageWidth - 28, 6, 'F');

      doc.setTextColor(51, 65, 85);
      doc.text(row.date.slice(0, 16), 16, y + 4.2);

      const truncatedStore = row.storeName.length > 18 ? row.storeName.slice(0, 17) + '…' : row.storeName;
      doc.text(truncatedStore, 45, y + 4.2);

      doc.text(row.phone ? maskPhoneNumber(row.phone) : 'N/A', 78, y + 4.2);

      const truncatedBundle = row.bundleName.length > 22 ? row.bundleName.slice(0, 21) + '…' : row.bundleName;
      doc.text(truncatedBundle, 108, y + 4.2);

      const truncatedReceipt = (row.receipt || '—').slice(0, 12);
      doc.text(truncatedReceipt, 150, y + 4.2);

      if (row.status === 'completed') {
        doc.setTextColor(10, 159, 53);
        doc.setFont('helvetica', 'bold');
        doc.text('PAID', 176, y + 4.2);
      } else {
        doc.setTextColor(180, 83, 9);
        doc.setFont('helvetica', 'normal');
        doc.text(row.status.toUpperCase(), 176, y + 4.2);
      }

      doc.setFont('helvetica', 'bold');
      doc.setTextColor(15, 23, 42);
      doc.text(row.amount.toLocaleString(), pageWidth - 16, y + 4.2, { align: 'right' });
      doc.setFont('helvetica', 'normal');

      y += 6;
    });
  }

  // Summary footer on last page
  if (y > 260) {
    doc.addPage();
    y = 20;
  }

  y += 5;
  doc.setFillColor(240, 253, 244);
  doc.setDrawColor(187, 247, 208);
  doc.rect(pageWidth - 85, y, 71, 8.5, 'FD');
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(8);
  doc.setTextColor(22, 101, 52);
  doc.text('TOTAL PERIOD SALES:', pageWidth - 80, y + 5.5);
  doc.text(`KES ${data.totalRevenue.toLocaleString()}`, pageWidth - 16, y + 5.5, { align: 'right' });

  // Official Audit Seal / Footer Note
  y += 14;
  doc.setFontSize(7);
  doc.setTextColor(148, 163, 184);
  doc.setFont('helvetica', 'normal');
  doc.text(
    'This is a verified computer-generated sales report issued by Vidziko Data Hub auditing system. All transactions are logged with immutable records.',
    14,
    y
  );

  return doc;
}

export interface StoreLicenseData {
  licenseNumber: string;
  storeNumber: string;
  storeName: string;
  storeUrl: string;
  licenseVerifyUrl: string;
  issuedDate: string;
  expiryDate: string;
  status: string;
  isActive?: boolean;
  planName?: string;
  contactPhone?: string;
  maskedOwnerName?: string;
  maskedOwnerEmail?: string;
  maskedContactEmail?: string;
  maskedContactPhone?: string;
  maskedPaymentId?: string;
  maskedReference?: string;
  issuingAuthority?: string;
  qrCodeDataUrl?: string;
}

/**
 * Generates an official Store Operating License PDF verifying that a store is licensed to operate.
 * Displays store & license details plus masked sensitive credentials (first 3 + ******** + last 3/2 chars)
 * and embeds a scannable License Verification QR code.
 */
export function generateStoreLicensePdf(data: StoreLicenseData): jsPDF {
  const doc = new jsPDF({
    orientation: 'portrait',
    unit: 'mm',
    format: 'a4',
  });

  const pageWidth = doc.internal.pageSize.getWidth();
  const pageHeight = doc.internal.pageSize.getHeight();
  const licensed = data.isActive !== false;

  // Outer authoritative double frame
  doc.setDrawColor(15, 23, 42); // #0f172a
  doc.setLineWidth(1.2);
  doc.rect(7, 7, pageWidth - 14, pageHeight - 14);

  doc.setDrawColor(licensed ? 10 : 180, licensed ? 159 : 83, licensed ? 53 : 9);
  doc.setLineWidth(0.4);
  doc.rect(10, 10, pageWidth - 20, pageHeight - 20);
  doc.setLineWidth(0.2);

  // Header Banner
  doc.setFillColor(15, 23, 42); // #0f172a
  doc.rect(13, 13, pageWidth - 26, 26, 'F');

  // Emerald / Gold accent strip
  doc.setFillColor(licensed ? 10 : 217, licensed ? 159 : 119, licensed ? 53 : 6);
  doc.rect(13, 37.5, pageWidth - 26, 1.5, 'F');

  doc.setTextColor(255, 255, 255);
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(16);
  doc.text('OFFICIAL STORE OPERATING LICENSE', pageWidth / 2, 24, { align: 'center' });

  doc.setFontSize(8.5);
  doc.setFont('helvetica', 'normal');
  doc.setTextColor(203, 213, 225);
  doc.text(
    `${(data.issuingAuthority || 'VIDZIKO DATA SOLUTIONS').toUpperCase()} • STORE LICENSING & VERIFICATION AUTHORITY`,
    pageWidth / 2,
    31.5,
    { align: 'center' }
  );

  // Prominent Licensed Seal Card
  let y = 44;
  if (licensed) {
    doc.setFillColor(240, 253, 244); // #f0fdf4
    doc.setDrawColor(22, 163, 74); // #16a34a
  } else {
    doc.setFillColor(254, 243, 199); // #fef3c7
    doc.setDrawColor(217, 119, 6); // #d97706
  }
  doc.roundedRect(16, y, pageWidth - 32, 23, 3, 3, 'FD');

  doc.setFont('helvetica', 'bold');
  doc.setFontSize(8.5);
  doc.setTextColor(licensed ? 21 : 146, licensed ? 128 : 64, licensed ? 61 : 14);
  doc.text(
    licensed ? 'VERIFIED MERCHANT CREDENTIAL' : 'LICENSE NOTICE',
    pageWidth / 2,
    y + 6,
    { align: 'center' }
  );

  doc.setFontSize(14);
  doc.setTextColor(licensed ? 6 : 120, licensed ? 95 : 53, licensed ? 70 : 15);
  doc.text(
    licensed ? 'THIS STORE IS OFFICIALLY LICENSED' : `STORE LICENSE: ${data.status}`,
    pageWidth / 2,
    y + 13.5,
    { align: 'center' }
  );

  doc.setFontSize(9);
  doc.setTextColor(51, 65, 85);
  doc.text(`License No: ${data.licenseNumber}   •   Store No: ${data.storeNumber}`, pageWidth / 2, y + 19.5, {
    align: 'center',
  });

  // Licensed Entity Details
  y = 74;
  doc.setTextColor(15, 23, 42);
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(11);
  doc.text('Store & License Particulars', 16, y);

  y += 5;
  const rows: [string, string][] = [
    ['License Number', data.licenseNumber],
    ['Licensed Store Name', data.storeName],
    ['Store Reference No.', data.storeNumber],
    ['Authorization Tier', data.planName || 'Authorized Digital Storefront'],
    ['Official Store URL', data.storeUrl],
    ['License Issue Date', data.issuedDate],
    ['License Valid Until', data.expiryDate],
    ['Licensing Status', data.status],
  ];

  doc.setFontSize(9);
  rows.forEach(([label, value], idx) => {
    const rowY = y + idx * 8.2;
    if (idx % 2 === 0) {
      doc.setFillColor(248, 250, 252);
      doc.rect(16, rowY - 4.5, pageWidth - 32, 8.2, 'F');
    }

    doc.setFont('helvetica', 'bold');
    doc.setTextColor(71, 85, 105);
    doc.text(label, 20, rowY + 1.2);

    doc.setFont('helvetica', 'normal');
    if (label === 'License Number' || label === 'Licensing Status') {
      doc.setFont('helvetica', 'bold');
      doc.setTextColor(licensed ? 10 : 180, licensed ? 159 : 83, licensed ? 53 : 9);
    } else if (label === 'Official Store URL') {
      doc.setTextColor(0, 102, 204);
    } else if (label === 'Licensed Store Name') {
      doc.setFont('helvetica', 'bold');
      doc.setTextColor(15, 23, 42);
    } else {
      doc.setTextColor(15, 23, 42);
    }
    doc.text(value, 78, rowY + 1.2);
  });

  // Protected / Masked Sensitive Store Details Section
  y += rows.length * 8.2 + 6;
  doc.setTextColor(15, 23, 42);
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(11);
  doc.text('Protected Store Credentials (Masked)', 16, y);

  y += 4.5;
  const maskedRows: [string, string][] = [
    ['Registered Owner', data.maskedOwnerName || 'Not Set'],
    ['Owner Account Email', data.maskedOwnerEmail || 'Not Set'],
    ['Store Contact Email', data.maskedContactEmail || 'Not Set'],
    ['Store Contact Phone', data.maskedContactPhone || 'Not Set'],
    ['Payment / Settlement ID', data.maskedPaymentId || 'Not Set'],
    ['Credential Reference', data.maskedReference || 'Not Set'],
  ];

  doc.setFontSize(8.8);
  maskedRows.forEach(([label, value], idx) => {
    const rowY = y + idx * 7.8;
    if (idx % 2 === 0) {
      doc.setFillColor(248, 250, 252);
      doc.rect(16, rowY - 4.3, pageWidth - 32, 7.8, 'F');
    }
    doc.setFont('helvetica', 'bold');
    doc.setTextColor(71, 85, 105);
    doc.text(label, 20, rowY + 1.1);

    doc.setFont('courier', 'bold');
    doc.setTextColor(15, 23, 42);
    doc.text(value, 78, rowY + 1.1);
  });

  // Authorization Declaration + QR Verification Card
  y += maskedRows.length * 7.8 + 7;
  const qrBoxWidth = 52;
  const declWidth = data.qrCodeDataUrl ? pageWidth - 32 - qrBoxWidth - 5 : pageWidth - 32;

  doc.setFillColor(241, 245, 249);
  doc.setDrawColor(203, 213, 225);
  doc.roundedRect(16, y, declWidth, 48, 2.5, 2.5, 'FD');

  doc.setTextColor(15, 23, 42);
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(9.2);
  doc.text('CERTIFICATE OF LICENSING & QR VERIFICATION', 20, y + 7);

  doc.setFont('helvetica', 'normal');
  doc.setFontSize(7.8);
  doc.setTextColor(51, 65, 85);
  const statementLines = doc.splitTextToSize(
    `This document certifies that "${data.storeName}" (${data.storeNumber}) holds a valid Store Operating License (${data.licenseNumber}) issued by ${
      data.issuingAuthority || 'Vidziko Data Solutions'
    }.`,
    declWidth - 8
  );
  doc.text(statementLines, 20, y + 13.5);

  const verifyLines = doc.splitTextToSize(
    'Scan the License Verification QR code on the right with any camera to open the live Store & License Verification Card with protected details.',
    declWidth - 8
  );
  doc.text(verifyLines, 20, y + 27);

  doc.setFont('helvetica', 'bold');
  doc.setFontSize(7.2);
  doc.setTextColor(10, 159, 53);
  const qrLinkLines = doc.splitTextToSize(`Verify URL: ${data.licenseVerifyUrl || data.storeUrl}`, declWidth - 8);
  doc.text(qrLinkLines, 20, y + 39);

  if (data.qrCodeDataUrl) {
    const qrX = 16 + declWidth + 5;
    doc.setFillColor(255, 255, 255);
    doc.setDrawColor(16, 185, 129);
    doc.roundedRect(qrX, y, qrBoxWidth, 48, 2.5, 2.5, 'FD');

    doc.addImage(data.qrCodeDataUrl, 'PNG', qrX + (qrBoxWidth - 33) / 2, y + 3, 33, 33);

    doc.setFontSize(7.2);
    doc.setFont('helvetica', 'bold');
    doc.setTextColor(10, 159, 53);
    doc.text('SCAN LICENSE QR', qrX + qrBoxWidth / 2, y + 39.5, { align: 'center' });

    doc.setFontSize(5.8);
    doc.setFont('helvetica', 'normal');
    doc.setTextColor(100, 116, 139);
    doc.text('Shows Store & License Card', qrX + qrBoxWidth / 2, y + 44, { align: 'center' });
  }

  // Bottom Seal & Issue Stamp
  y += 55;
  doc.setDrawColor(226, 232, 240);
  doc.line(16, y - 3, pageWidth - 16, y - 3);

  doc.setFont('helvetica', 'bold');
  doc.setFontSize(8.2);
  doc.setTextColor(licensed ? 10 : 180, licensed ? 159 : 83, licensed ? 53 : 9);
  doc.text(
    `OFFICIALLY LICENSED BY VIDZIKO DATA SOLUTIONS • LICENSE ID: ${data.licenseNumber}`,
    pageWidth / 2,
    y + 2.5,
    { align: 'center' }
  );

  doc.setFont('helvetica', 'normal');
  doc.setFontSize(7);
  doc.setTextColor(148, 163, 184);
  doc.text(
    `Generated on ${new Date().toLocaleDateString('en-KE')} • Public Customer Verification Document`,
    pageWidth / 2,
    y + 7,
    { align: 'center' }
  );

  return doc;
}

/**
 * Async wrapper that embeds the License Verification QR code into the Official Store Operating License PDF
 */
export async function generateStoreLicensePdfWithQr(data: StoreLicenseData): Promise<jsPDF> {
  let qrCodeDataUrl = data.qrCodeDataUrl;
  const targetQrUrl = data.licenseVerifyUrl || data.storeUrl;
  if (!qrCodeDataUrl && targetQrUrl) {
    qrCodeDataUrl = await generateQrCodeDataUrl(targetQrUrl);
  }
  return generateStoreLicensePdf({ ...data, qrCodeDataUrl });
}

export function getMainStoreLicenseData(
  origin?: string,
  overrides?: {
    storeName?: string;
    contactPhone?: string;
    contactEmail?: string;
    ownerName?: string;
    ownerEmail?: string;
    paybillNumber?: string;
    accountName?: string;
    qrCodeDataUrl?: string;
  }
): StoreLicenseData {
  const host = origin || (typeof window !== 'undefined' ? window.location.origin : 'https://vidziko.co.ke');
  const rawPhone = overrides?.contactPhone || '0114429864';
  const rawEmail = overrides?.contactEmail || 'bingwadatasolutions@gmail.com';
  const rawOwnerEmail = overrides?.ownerEmail || 'omulanyaedward@gmail.com';
  const rawOwnerName = overrides?.ownerName || 'Super Administrator';
  const rawPayment = overrides?.paybillNumber || '1446558';

  return {
    licenseNumber: 'LIC-MAIN-HUB-001',
    storeNumber: 'MAIN-HUB-001',
    storeName: overrides?.storeName || 'Bingwa Data Solutions (Main Store)',
    storeUrl: `${host}/`,
    licenseVerifyUrl: `${host}/?license=main`,
    issuedDate: 'Core Platform Launch (Active)',
    expiryDate: 'Permanent / Unlimited Validity',
    status: 'OFFICIALLY LICENSED & ACTIVE',
    isActive: true,
    planName: 'Enterprise Platform Hub',
    contactPhone: rawPhone,
    maskedOwnerName: maskSensitiveValue(rawOwnerName),
    maskedOwnerEmail: maskSensitiveValue(rawOwnerEmail),
    maskedContactEmail: maskSensitiveValue(rawEmail),
    maskedContactPhone: maskSensitiveValue(rawPhone),
    maskedPaymentId: maskSensitiveValue(rawPayment),
    maskedReference: maskSensitiveValue('MAIN-HUB-001'),
    issuingAuthority: 'Vidziko Data Solutions',
    qrCodeDataUrl: overrides?.qrCodeDataUrl,
  };
}

export function getStoreLicenseData(
  store: {
    id: string;
    name: string;
    slug: string;
    storeNumber?: string;
    contactPhone?: string;
    contactEmail?: string;
    ownerEmail?: string;
    ownerUid?: string;
    active?: boolean;
    paymentConfig?: {
      type?: string;
      paybillNumber?: string;
      accountNumber?: string;
      tillNumber?: string;
    };
    subscription?: {
      status?: string;
      planName?: string;
      plan?: string;
      paidAt?: string;
      activatedAt?: string;
      expiresAt?: string;
      mpesaReceipt?: string;
      mpesaRef?: string;
    };
  },
  origin?: string,
  qrCodeDataUrl?: string
): StoreLicenseData {
  const host = origin || (typeof window !== 'undefined' ? window.location.origin : 'https://vidziko.co.ke');
  const storeNum = store.storeNumber || `STORE-${store.id.slice(0, 6).toUpperCase()}`;
  const isExpiredOrSuspended =
    store.active === false ||
    store.subscription?.status === 'expired' ||
    store.subscription?.status === 'suspended' ||
    Boolean(store.subscription?.expiresAt && new Date(store.subscription.expiresAt).getTime() < Date.now());

  const issuedRaw = store.subscription?.activatedAt || store.subscription?.paidAt;
  const issuedDate = issuedRaw
    ? (() => {
        const d = new Date(issuedRaw);
        return isNaN(d.getTime()) ? String(issuedRaw) : d.toLocaleDateString('en-KE');
      })()
    : new Date().toLocaleDateString('en-KE');

  const expiryDate = store.subscription?.expiresAt
    ? new Date(store.subscription.expiresAt).toLocaleDateString('en-KE')
    : 'Active (30 Days)';

  const rawPaymentId =
    store.paymentConfig?.tillNumber ||
    store.paymentConfig?.paybillNumber ||
    store.paymentConfig?.accountNumber ||
    store.id;

  const rawRef =
    store.subscription?.mpesaReceipt ||
    store.subscription?.mpesaRef ||
    store.ownerUid ||
    store.id;

  return {
    licenseNumber: `LIC-${storeNum}`,
    storeNumber: storeNum,
    storeName: store.name,
    storeUrl: `${host}/?store=${store.slug}`,
    licenseVerifyUrl: `${host}/?license=${encodeURIComponent(store.slug)}`,
    issuedDate,
    expiryDate,
    status: isExpiredOrSuspended
      ? store.subscription?.status === 'suspended'
        ? 'SUSPENDED (RENEWAL REQUIRED)'
        : 'EXPIRED (RENEWAL REQUIRED)'
      : 'OFFICIALLY LICENSED & ACTIVE',
    isActive: !isExpiredOrSuspended,
    planName: store.subscription?.planName || store.subscription?.plan || 'Authorized Store Plan',
    contactPhone: store.contactPhone || undefined,
    maskedOwnerName: maskSensitiveValue(store.ownerEmail?.split('@')[0] || store.name),
    maskedOwnerEmail: maskSensitiveValue(store.ownerEmail || store.contactEmail),
    maskedContactEmail: maskSensitiveValue(store.contactEmail || store.ownerEmail),
    maskedContactPhone: maskSensitiveValue(store.contactPhone),
    maskedPaymentId: maskSensitiveValue(rawPaymentId),
    maskedReference: maskSensitiveValue(rawRef),
    issuingAuthority: 'Vidziko Data Solutions',
    qrCodeDataUrl,
  };
}

export interface AccountDetailsPdfData {
  uid: string;
  fullName: string;
  email: string;
  phone?: string;
  role: string;
  status: string;
  accountIntent?: string;
  referralCode?: string;
  referralUsageCount?: number;
  referralCommissionPercent?: number;
  referralEarnings?: number;
  totalOrders?: number;
  walletBalance?: number;
  walletAvailable?: number;
  walletCredited?: number;
  walletWithdrawn?: number;
  ownedStore?: {
    storeNumber: string;
    storeName: string;
    storeUrl: string;
    planName: string;
    status: string;
    expiresAt: string;
  } | null;
  portalUrl?: string;
  qrCodeDataUrl?: string;
}

export function generateAccountDetailsPdf(data: AccountDetailsPdfData): jsPDF {
  const doc = new jsPDF({
    orientation: 'portrait',
    unit: 'mm',
    format: 'a4',
  });

  const pageWidth = doc.internal.pageSize.getWidth();

  // Header Banner
  doc.setFillColor(15, 23, 42); // Slate 900
  doc.rect(0, 0, pageWidth, 30, 'F');
  doc.setFillColor(10, 159, 53); // Emerald Accent Bar
  doc.rect(0, 28, pageWidth, 2.5, 'F');

  doc.setTextColor(255, 255, 255);
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(16);
  doc.text('BINGWA DATA SOLUTIONS', 14, 13);

  doc.setFontSize(8.5);
  doc.setFont('helvetica', 'normal');
  doc.setTextColor(203, 213, 225);
  doc.text('Official Account Summary & Profile Statement', 14, 20);

  doc.setTextColor(74, 222, 128);
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(10.5);
  doc.text('ACCOUNT RECORD', pageWidth - 14, 13, { align: 'right' });
  doc.setFont('helvetica', 'normal');
  doc.setFontSize(8);
  doc.setTextColor(226, 232, 240);
  doc.text(`Issued: ${new Date().toLocaleDateString('en-KE')}`, pageWidth - 14, 20, { align: 'right' });

  // Account Identity Summary Card
  let y = 38;
  doc.setFillColor(248, 250, 252);
  doc.setDrawColor(203, 213, 225);
  doc.roundedRect(14, y, pageWidth - 28, 46, 3, 3, 'FD');

  doc.setTextColor(10, 159, 53);
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(9.5);
  doc.text('MEMBER ACCOUNT DETAILS', 20, y + 8);

  const infoRows: Array<[string, string]> = [
    ['Account Holder:', data.fullName || 'Member'],
    ['Registered Email:', data.email || 'N/A'],
    ['Phone Number:', data.phone || 'Not set'],
    ['Account ID (UID):', data.uid || 'N/A'],
    ['Assigned Role & Status:', `${String(data.role || 'user').toUpperCase()} • ${String(data.status || 'approved').toUpperCase()}`],
  ];

  let ry = y + 15;
  for (const [label, value] of infoRows) {
    doc.setFont('helvetica', 'bold');
    doc.setFontSize(8.5);
    doc.setTextColor(100, 116, 139);
    doc.text(label, 20, ry);

    doc.setFont('helvetica', 'bold');
    doc.setTextColor(15, 23, 42);
    doc.text(String(value).slice(0, 62), 68, ry);
    ry += 6;
  }

  // Referral & Wallet Financial Metrics
  y += 53;
  doc.setFillColor(240, 253, 244);
  doc.setDrawColor(167, 243, 208);
  doc.roundedRect(14, y, pageWidth - 28, 44, 3, 3, 'FD');

  doc.setTextColor(6, 95, 70);
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(9.5);
  doc.text('REFERRAL CODE, WALLET & ACTIVITY SUMMARY', 20, y + 8);

  const finRows: Array<[string, string]> = [
    ['Referral Code:', data.referralCode || 'Not assigned yet'],
    [
      'Referral Performance:',
      `${data.referralUsageCount || 0} uses • ${data.referralCommissionPercent || 3}% rate • KSh ${(
        data.referralEarnings || 0
      ).toLocaleString()} earned`,
    ],
    ['Completed Orders:', `${data.totalOrders || 0} order(s)`],
    [
      'Store Wallet Balance:',
      `Available: KSh ${(data.walletAvailable || 0).toLocaleString()} (Credited: KSh ${(
        data.walletCredited || 0
      ).toLocaleString()}, Withdrawn: KSh ${(data.walletWithdrawn || 0).toLocaleString()})`,
    ],
  ];

  ry = y + 16;
  for (const [label, value] of finRows) {
    doc.setFont('helvetica', 'bold');
    doc.setFontSize(8.5);
    doc.setTextColor(5, 150, 105);
    doc.text(label, 20, ry);

    doc.setFont('helvetica', 'bold');
    doc.setTextColor(15, 23, 42);
    doc.text(String(value).slice(0, 70), 68, ry);
    ry += 6.5;
  }

  // Owned Store Section (if applicable)
  y += 51;
  if (data.ownedStore) {
    doc.setFillColor(239, 246, 255);
    doc.setDrawColor(191, 219, 254);
    doc.roundedRect(14, y, pageWidth - 28, 48, 3, 3, 'FD');

    doc.setTextColor(30, 64, 175);
    doc.setFont('helvetica', 'bold');
    doc.setFontSize(9.5);
    doc.text('LINKED STOREFRONT SUMMARY', 20, y + 8);

    const storeRows: Array<[string, string]> = [
      ['Store Name & ID:', `${data.ownedStore.storeName} (${data.ownedStore.storeNumber})`],
      ['Subscription Plan:', `${data.ownedStore.planName} • Status: ${data.ownedStore.status}`],
      ['Subscription Expiry:', data.ownedStore.expiresAt || 'Active'],
      ['Storefront Link:', data.ownedStore.storeUrl],
    ];
    ry = y + 16;
    for (const [label, value] of storeRows) {
      doc.setFont('helvetica', 'bold');
      doc.setFontSize(8.5);
      doc.setTextColor(71, 85, 105);
      doc.text(label, 20, ry);

      doc.setFont('helvetica', 'bold');
      doc.setTextColor(15, 23, 42);
      doc.text(String(value).slice(0, 68), 68, ry);
      ry += 7;
    }
    y += 55;
  }

  // QR Verification Box + Footer
  if (data.qrCodeDataUrl) {
    doc.setFillColor(255, 255, 255);
    doc.setDrawColor(203, 213, 225);
    doc.roundedRect(14, y, pageWidth - 28, 46, 3, 3, 'FD');
    doc.addImage(data.qrCodeDataUrl, 'PNG', 20, y + 5, 36, 36);

    doc.setFont('helvetica', 'bold');
    doc.setFontSize(9.5);
    doc.setTextColor(15, 23, 42);
    doc.text('QUICK ACCESS QR CODE', 64, y + 14);

    doc.setFont('helvetica', 'normal');
    doc.setFontSize(8.2);
    doc.setTextColor(71, 85, 105);
    const desc = doc.splitTextToSize(
      `Scan this QR code to open ${data.ownedStore ? 'your linked storefront' : 'Bingwa Data Solutions portal'} directly. Official copy sent from bingwadatasolutions@gmail.com.`,
      pageWidth - 82
    );
    doc.text(desc, 64, y + 21);
    y += 54;
  }

  doc.setDrawColor(226, 232, 240);
  doc.line(14, y, pageWidth - 14, y);
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(8);
  doc.setTextColor(10, 159, 53);
  doc.text('BINGWA DATA SOLUTIONS • OFFICIAL ACCOUNT STATEMENT', pageWidth / 2, y + 6, {
    align: 'center',
  });
  doc.setFont('helvetica', 'normal');
  doc.setFontSize(7);
  doc.setTextColor(100, 116, 139);
  doc.text('Dispatched via bingwadatasolutions@gmail.com', pageWidth / 2, y + 11, {
    align: 'center',
  });

  return doc;
}

export async function generateAccountDetailsPdfWithQr(data: AccountDetailsPdfData): Promise<jsPDF> {
  let qrCodeDataUrl = data.qrCodeDataUrl;
  const qrTarget = data.ownedStore?.storeUrl || data.portalUrl;
  if (!qrCodeDataUrl && qrTarget) {
    qrCodeDataUrl = await generateQrCodeDataUrl(qrTarget).catch(() => '');
  }
  return generateAccountDetailsPdf({ ...data, qrCodeDataUrl: qrCodeDataUrl || undefined });
}



