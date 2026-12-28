/** The exchange's headline indices, and what one session of one is. */

export type IndexKey = "top20" | "mseA" | "mseB";

export const INDEX_KEYS: { key: IndexKey; label: string }[] = [
  { key: "top20", label: "TOP-20" },
  { key: "mseA", label: "MSE-A" },
  { key: "mseB", label: "MSE-B" },
];

export interface IndexPoint {
  date: string; // YYYY-MM-DD
  value: number;
  high: number;
  low: number;
}
