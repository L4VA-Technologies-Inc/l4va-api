export class ColumnNumericTransformer {
  to(data: number): number {
    return data;
  }

  // Keep SQL NULL as null: parseFloat(null) is NaN, which defeats `??` fallbacks
  // (e.g. dex_price ?? floor_price) and serializes to null in JSON.
  from(data: string | null): number | null {
    return data === null || data === undefined ? null : parseFloat(data);
  }
}
