import React from 'react';
import { StoreThemeId } from '../types';

export interface StoreThemeConfig {
  id: StoreThemeId;
  name: string;
  badge: string;
  tagline: string;
  description: string;
  // Colors
  primaryColor: string;
  primaryHover: string;
  accentColor: string;
  // Swatches for theme preview cards
  gradientPreview: string;
  // Store Banner
  bannerGradient: string;
  bannerBorder: string;
  bannerBadgeBg: string;
  bannerBadgeText: string;
  bannerBadgeBorder: string;
  // Buy Now Button
  buttonBgClass: string;
  buttonHoverClass: string;
  buttonHex: string;
  buttonHoverHex: string;
  buttonTextHex: string;
  // Secondary Button (Gift / Action)
  secondaryHoverBorder: string;
  secondaryHoverText: string;
  // Active Offer Category Pill
  activePillClass: string;
  // Card Hover Accent
  cardHoverBorder: string;
  // Footer Custom Container
  footerBoxBg: string;
  footerBoxBorder: string;
  // Store Icon Box
  iconBoxBg: string;
  iconBoxBorder: string;
  iconBoxColor: string;
}

export const STORE_THEMES: Record<StoreThemeId, StoreThemeConfig> = {
  white: {
    id: 'white',
    name: 'Clean White',
    badge: 'Default Clean',
    tagline: 'Clean minimalist white styling',
    description: 'Clean minimalist white and light gray styling by default, fully customizable.',
    primaryColor: '#0f172a',
    primaryHover: '#000000',
    accentColor: '#0a9f35',
    gradientPreview: 'linear-gradient(135deg, #ffffff 0%, #f8fafc 100%)',
    bannerGradient: 'bg-white',
    bannerBorder: 'border-gray-200 shadow-sm',
    bannerBadgeBg: 'bg-gray-100',
    bannerBadgeText: 'text-gray-800',
    bannerBadgeBorder: 'border-gray-300',
    buttonBgClass: 'bg-[#0a9f35]',
    buttonHoverClass: 'hover:bg-[#087e2a]',
    buttonHex: '#0a9f35',
    buttonHoverHex: '#087e2a',
    buttonTextHex: '#ffffff',
    secondaryHoverBorder: 'hover:border-gray-400',
    secondaryHoverText: 'hover:text-gray-900',
    activePillClass: 'bg-[#0a9f35] text-white shadow-xs',
    cardHoverBorder: 'hover:border-gray-300',
    footerBoxBg: 'bg-gray-50/80',
    footerBoxBorder: 'border-gray-200',
    iconBoxBg: 'bg-gray-100',
    iconBoxBorder: 'border-gray-200',
    iconBoxColor: 'text-gray-900',
  },
  emerald: {
    id: 'emerald',
    name: 'Emerald Forest',
    badge: 'Safaricom Standard',
    tagline: 'Fresh vibrant telecom green',
    description: 'The standard Kenyan mobile telecom theme with rich emerald greens and crisp forest accents.',
    primaryColor: '#0a9f35',
    primaryHover: '#087e2a',
    accentColor: '#10b981',
    gradientPreview: 'linear-gradient(135deg, #0b1d12 0%, #0a9f35 100%)',
    bannerGradient: 'bg-gradient-to-r from-[#0b1d12] via-[#0f2d1c] to-[#0b1d12]',
    bannerBorder: 'border-emerald-900/60',
    bannerBadgeBg: 'bg-emerald-500/20',
    bannerBadgeText: 'text-emerald-300',
    bannerBadgeBorder: 'border-emerald-400/20',
    buttonBgClass: 'bg-[#0a9f35]',
    buttonHoverClass: 'hover:bg-[#087e2a]',
    buttonHex: '#0a9f35',
    buttonHoverHex: '#087e2a',
    buttonTextHex: '#ffffff',
    secondaryHoverBorder: 'hover:border-emerald-300',
    secondaryHoverText: 'hover:text-emerald-700',
    activePillClass: 'bg-[#0a9f35] text-white shadow-xs',
    cardHoverBorder: 'hover:border-emerald-300',
    footerBoxBg: 'bg-emerald-50/70',
    footerBoxBorder: 'border-emerald-200/80',
    iconBoxBg: 'bg-[#0a9f35]/20',
    iconBoxBorder: 'border-[#0a9f35]/40',
    iconBoxColor: 'text-[#0a9f35]',
  },
  sapphire: {
    id: 'sapphire',
    name: 'Royal Sapphire',
    badge: 'Ocean Blue',
    tagline: 'Modern high-tech sapphire blue',
    description: 'Clean, trustworthy deep sapphire and oceanic blue accents for digital tech stores.',
    primaryColor: '#0284c7',
    primaryHover: '#0369a1',
    accentColor: '#38bdf8',
    gradientPreview: 'linear-gradient(135deg, #081a36 0%, #0284c7 100%)',
    bannerGradient: 'bg-gradient-to-r from-[#07192f] via-[#0c2a52] to-[#07192f]',
    bannerBorder: 'border-sky-900/60',
    bannerBadgeBg: 'bg-sky-500/20',
    bannerBadgeText: 'text-sky-300',
    bannerBadgeBorder: 'border-sky-400/20',
    buttonBgClass: 'bg-[#0284c7]',
    buttonHoverClass: 'hover:bg-[#0369a1]',
    buttonHex: '#0284c7',
    buttonHoverHex: '#0369a1',
    buttonTextHex: '#ffffff',
    secondaryHoverBorder: 'hover:border-sky-300',
    secondaryHoverText: 'hover:text-sky-700',
    activePillClass: 'bg-[#0284c7] text-white shadow-xs',
    cardHoverBorder: 'hover:border-sky-300',
    footerBoxBg: 'bg-sky-50/70',
    footerBoxBorder: 'border-sky-200/80',
    iconBoxBg: 'bg-[#0284c7]/20',
    iconBoxBorder: 'border-[#0284c7]/40',
    iconBoxColor: 'text-[#0284c7]',
  },
  crimson: {
    id: 'crimson',
    name: 'Sunset Crimson',
    badge: 'Airtel Edition',
    tagline: 'Bold energetic crimson ruby',
    description: 'High-impact ruby red and crimson tones inspired by vibrant telecom speed and energy.',
    primaryColor: '#e11d48',
    primaryHover: '#be123c',
    accentColor: '#fb7185',
    gradientPreview: 'linear-gradient(135deg, #26050b 0%, #e11d48 100%)',
    bannerGradient: 'bg-gradient-to-r from-[#24060c] via-[#450a17] to-[#24060c]',
    bannerBorder: 'border-rose-900/60',
    bannerBadgeBg: 'bg-rose-500/20',
    bannerBadgeText: 'text-rose-300',
    bannerBadgeBorder: 'border-rose-400/20',
    buttonBgClass: 'bg-[#e11d48]',
    buttonHoverClass: 'hover:bg-[#be123c]',
    buttonHex: '#e11d48',
    buttonHoverHex: '#be123c',
    buttonTextHex: '#ffffff',
    secondaryHoverBorder: 'hover:border-rose-300',
    secondaryHoverText: 'hover:text-rose-700',
    activePillClass: 'bg-[#e11d48] text-white shadow-xs',
    cardHoverBorder: 'hover:border-rose-300',
    footerBoxBg: 'bg-rose-50/70',
    footerBoxBorder: 'border-rose-200/80',
    iconBoxBg: 'bg-[#e11d48]/20',
    iconBoxBorder: 'border-[#e11d48]/40',
    iconBoxColor: 'text-[#e11d48]',
  },
  obsidian: {
    id: 'obsidian',
    name: 'Midnight Obsidian',
    badge: 'Cyber Indigo',
    tagline: 'Ultra-sleek modern dark style',
    description: 'Futuristic midnight obsidian with glowing indigo and violet neon accents for boutique digital brands.',
    primaryColor: '#6366f1',
    primaryHover: '#4f46e5',
    accentColor: '#818cf8',
    gradientPreview: 'linear-gradient(135deg, #090a10 0%, #6366f1 100%)',
    bannerGradient: 'bg-gradient-to-r from-[#090a12] via-[#141628] to-[#090a12]',
    bannerBorder: 'border-indigo-950/80',
    bannerBadgeBg: 'bg-indigo-500/20',
    bannerBadgeText: 'text-indigo-300',
    bannerBadgeBorder: 'border-indigo-400/25',
    buttonBgClass: 'bg-[#6366f1]',
    buttonHoverClass: 'hover:bg-[#4f46e5]',
    buttonHex: '#6366f1',
    buttonHoverHex: '#4f46e5',
    buttonTextHex: '#ffffff',
    secondaryHoverBorder: 'hover:border-indigo-300',
    secondaryHoverText: 'hover:text-indigo-700',
    activePillClass: 'bg-[#6366f1] text-white shadow-xs',
    cardHoverBorder: 'hover:border-indigo-300',
    footerBoxBg: 'bg-indigo-50/70',
    footerBoxBorder: 'border-indigo-200/80',
    iconBoxBg: 'bg-[#6366f1]/20',
    iconBoxBorder: 'border-[#6366f1]/40',
    iconBoxColor: 'text-[#6366f1]',
  },
  amber: {
    id: 'amber',
    name: 'Sunset Gold',
    badge: 'Warm Merchant',
    tagline: 'Prestigious golden amber warmth',
    description: 'Warm golden amber and bronze hues with an elite merchant feel for top vendors.',
    primaryColor: '#d97706',
    primaryHover: '#b45309',
    accentColor: '#f59e0b',
    gradientPreview: 'linear-gradient(135deg, #1f1304 0%, #d97706 100%)',
    bannerGradient: 'bg-gradient-to-r from-[#1c1204] via-[#382207] to-[#1c1204]',
    bannerBorder: 'border-amber-900/60',
    bannerBadgeBg: 'bg-amber-500/20',
    bannerBadgeText: 'text-amber-300',
    bannerBadgeBorder: 'border-amber-400/20',
    buttonBgClass: 'bg-[#d97706]',
    buttonHoverClass: 'hover:bg-[#b45309]',
    buttonHex: '#d97706',
    buttonHoverHex: '#b45309',
    buttonTextHex: '#ffffff',
    secondaryHoverBorder: 'hover:border-amber-300',
    secondaryHoverText: 'hover:text-amber-700',
    activePillClass: 'bg-[#d97706] text-white shadow-xs',
    cardHoverBorder: 'hover:border-amber-300',
    footerBoxBg: 'bg-amber-50/70',
    footerBoxBorder: 'border-amber-200/80',
    iconBoxBg: 'bg-[#d97706]/20',
    iconBoxBorder: 'border-[#d97706]/40',
    iconBoxColor: 'text-[#d97706]',
  },
  amethyst: {
    id: 'amethyst',
    name: 'Royal Amethyst',
    badge: 'Telkom Violet',
    tagline: 'Creative royal amethyst purple',
    description: 'Creative and luxurious royal purple and violet tones inspired by dynamic carrier innovations.',
    primaryColor: '#7c3aed',
    primaryHover: '#6d28d9',
    accentColor: '#a78bfa',
    gradientPreview: 'linear-gradient(135deg, #180a29 0%, #7c3aed 100%)',
    bannerGradient: 'bg-gradient-to-r from-[#160a26] via-[#2d144e] to-[#160a26]',
    bannerBorder: 'border-purple-900/60',
    bannerBadgeBg: 'bg-purple-500/20',
    bannerBadgeText: 'text-purple-300',
    bannerBadgeBorder: 'border-purple-400/20',
    buttonBgClass: 'bg-[#7c3aed]',
    buttonHoverClass: 'hover:bg-[#6d28d9]',
    buttonHex: '#7c3aed',
    buttonHoverHex: '#6d28d9',
    buttonTextHex: '#ffffff',
    secondaryHoverBorder: 'hover:border-purple-300',
    secondaryHoverText: 'hover:text-purple-700',
    activePillClass: 'bg-[#7c3aed] text-white shadow-xs',
    cardHoverBorder: 'hover:border-purple-300',
    footerBoxBg: 'bg-purple-50/70',
    footerBoxBorder: 'border-purple-200/80',
    iconBoxBg: 'bg-[#7c3aed]/20',
    iconBoxBorder: 'border-[#7c3aed]/40',
    iconBoxColor: 'text-[#7c3aed]',
  },
  slate: {
    id: 'slate',
    name: 'Titanium Slate',
    badge: 'Executive Mono',
    tagline: 'Minimalist sleek dark charcoal',
    description: 'Sophisticated monochromatic slate and titanium styling for elite corporate distributors.',
    primaryColor: '#0f172a',
    primaryHover: '#000000',
    accentColor: '#64748b',
    gradientPreview: 'linear-gradient(135deg, #0f172a 0%, #334155 100%)',
    bannerGradient: 'bg-gradient-to-r from-[#0f172a] via-[#1e293b] to-[#0f172a]',
    bannerBorder: 'border-slate-800',
    bannerBadgeBg: 'bg-slate-700/40',
    bannerBadgeText: 'text-slate-300',
    bannerBadgeBorder: 'border-slate-600/30',
    buttonBgClass: 'bg-[#0f172a]',
    buttonHoverClass: 'hover:bg-black',
    buttonHex: '#0f172a',
    buttonHoverHex: '#000000',
    buttonTextHex: '#ffffff',
    secondaryHoverBorder: 'hover:border-slate-400',
    secondaryHoverText: 'hover:text-slate-900',
    activePillClass: 'bg-[#0f172a] text-white shadow-xs',
    cardHoverBorder: 'hover:border-slate-400',
    footerBoxBg: 'bg-slate-50/80',
    footerBoxBorder: 'border-slate-200',
    iconBoxBg: 'bg-slate-800',
    iconBoxBorder: 'border-slate-700',
    iconBoxColor: 'text-white',
  },
};

export const STORE_THEME_LIST: StoreThemeConfig[] = Object.values(STORE_THEMES);

export function getStoreTheme(themeId?: string | null): StoreThemeConfig {
  if (!themeId) return STORE_THEMES.white;
  const key = themeId.toLowerCase() as StoreThemeId;
  return STORE_THEMES[key] || STORE_THEMES.white;
}
