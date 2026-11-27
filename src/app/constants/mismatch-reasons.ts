export interface MismatchReasonOption {
  id: string;
  label: string;
}

export const REASON_LABEL_MAP: Record<string, string> = {
  STOCK_OUT: 'สินค้าล็อตตามแผนหมดสต็อก',
  DAMAGED: 'สินค้าล็อตตามแผนชำรุด / เสียหาย',
  FEFO_PRIORITY: 'จัดจ่ายตามหลักล็อตหมดอายุก่อน',
  SHELF_LIFE_MISMATCH: 'อายุของสินค้าไม่ตรงเกณฑ์',
  QTY_MISMATCH: 'ตรงตามแนะนำแต่จำนวนไม่ตรง',
};

export function cleanReasonLabel(label: string, reasonId?: string): string {
  if (reasonId && REASON_LABEL_MAP[reasonId]) {
    return REASON_LABEL_MAP[reasonId];
  }
  if (!label) return '';
  return label
    .replace(/\s*\([A-Za-z\s/_-]+\)/g, '')
    .replace(/\bFEFO\b\s*/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

export const MISMATCH_REASON_OPTIONS: MismatchReasonOption[] = [
  { id: 'STOCK_OUT', label: 'สินค้าล็อตตามแผนหมดสต็อก' },
  { id: 'DAMAGED', label: 'สินค้าล็อตตามแผนชำรุด / เสียหาย' },
  { id: 'FEFO_PRIORITY', label: 'จัดจ่ายตามหลักล็อตหมดอายุก่อน' },
  { id: 'SHELF_LIFE_MISMATCH', label: 'อายุของสินค้าไม่ตรงเกณฑ์' },
];
