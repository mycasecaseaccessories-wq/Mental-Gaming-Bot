export const PRODUCT_SOURCES: string[];
export const PRODUCT_CLASSES: string[];
export class ProductCoreError extends Error { status: number; }
export function resolveProductSource(p: unknown): string;
export function resolveAvailability(product: any, mappings?: any[], suppliersById?: Map<string, any>): Record<string, unknown>;
export function calculatePrice(rule: any, input?: { cost?: unknown; currency?: string; rateToMMK?: unknown }): number;
export function parsePricingRule(body: unknown): Record<string, string>;
export function createSupplier(suppliers: any, body: unknown): Promise<unknown>;
export function updateSupplier(suppliers: any, id: unknown, body: unknown): Promise<unknown>;
export function createMapping(repos: any, body: unknown, toId: (v: string) => unknown): Promise<unknown>;
export function updateMapping(repos: any, id: unknown, body: unknown): Promise<unknown>;
export function supplierView(d: any): unknown;
export function mappingView(d: any): unknown;
