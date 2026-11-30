// Shared shapes for the lot pipeline (ported from the n8n "HiBid Scraper v2").

export type RiskLevel = 'none' | 'low' | 'medium' | 'high';
export type MatchType = 'exact' | 'category' | 'none';
export type CriticVerdict = 'A' | 'B' | 'C' | 'D';

export interface LotJobInput {
  itemId: string;
  adminId: string;
  adminEmail?: string;
  urlMain: string;
}

export interface ScrapedLot {
  title?: string;
  item_name?: string;
  lot_number?: string;
  auction_name?: string;
  images?: unknown;
  main_image_url?: string;
}

export interface NormalizedLot {
  title: string;
  lotNumber: string;
  description: string;
  category: string;
  auctionName: string;
  images: string[];
  mainImageUrl: string;
}

export interface ExclusionSettings {
  exclude_furniture?: boolean;
  exclude_appliances?: boolean;
  exclude_coins?: boolean;
  exclude_firearms?: boolean;
  exclude_vehicles?: boolean;
}

export interface ExclusionResult {
  excluded: boolean;
  exclusionReason: string;
}

export interface ForgeryInfo {
  forgeryRiskLevel: string;
  forgeryNotes: string | null;
  authenticValueNotes: string | null;
  replicaValueNotes: string | null;
}

export interface SearchQuery {
  searchQuery: string;
  isExactMatchable: boolean;
  fakeRisk: RiskLevel;
}

export interface SearchSnippet {
  url: string;
  title: string;
  snippet: string;
}

export interface MatchResult {
  matchType: MatchType;
  confidenceScore: number;
  matchNotes: string;
  brand: string | null;
  manufacturer: string | null;
  makersMarks: string | null;
  isExactMatchable: boolean;
  fakeRiskLevel: RiskLevel;
  fakeRiskNotes: string | null;
}

export interface EbayItemSummary {
  title?: string;
  itemWebUrl?: string;
  condition?: string;
  price?: { value?: string };
  image?: { imageUrl?: string };
  additionalImages?: Array<{ imageUrl?: string }>;
}

export interface EbaySearchResponse {
  itemSummaries?: EbayItemSummary[];
}

export interface ReferenceUrl {
  url: string;
  platform: string;
  title: string;
  soldPrice: number;
  condition: string;
}

export interface PriceRange {
  rawPrices: number[];
  trimmedPrices: number[];
  trimmedMin: number;
  trimmedMax: number;
  trimmedMedian: number;
  removedPrices: number[];
  removalReason: string;
  activePrices: number[];
  priceRangeLabel: string;
  activeRangeLabel: string;
  referenceUrls: ReferenceUrl[];
}

export interface ImageMatchOutcome {
  imageMatchAvailable: boolean;
  /** Average image score of the comparables that passed the gate. */
  imageScore: number;
  survivingCount: number;
  confidenceNotes: string | null;
}

export interface FinalConfidence {
  confidenceScore: number;
  confidenceLabel: string;
  textMatchScore: number;
  textMatchNotes: string;
}

export interface Appraisal {
  estimateMin?: number;
  estimateMax?: number;
  description?: string;
  fakeRisk?: string;
  fakeNotes?: string | null;
  confidenceLevel?: string;
  confidenceReason?: string;
  changesFromPrevious?: string;
}

export interface CriticResult {
  verdict?: string;
  verdictNotes?: string;
  passed?: boolean;
  score?: number;
  failureReason?: string | null;
  suggestions?: string | null;
}

/** Everything the appraiser and critic prompts read about a lot. */
export interface AppraisalContext
  extends NormalizedLot,
    ForgeryInfo,
    MatchResult,
    PriceRange {
  confidenceLabel: string;
  survivingListingsCount: number;
  imageMatchAvailable: boolean;
  imageAnalysis: string;
}

export interface TopComp {
  title: string;
  price: number;
  url: string;
}

export interface LotResult {
  estimateMin: number;
  estimateMax: number;
  description: string;
  fakeRisk: string;
  criticVerdict: string;
  criticNotes: string;
  topComps: TopComp[];
  warnings: string[];
  confidenceScore: number;
  matchType: MatchType;
  /** True when both critic rounds failed and a person must research the lot. */
  needsHumanReview: boolean;
  aiResponse: string;
}

export type LotOutcome =
  | { kind: 'excluded'; reason: string }
  | { kind: 'completed'; needsHumanReview: boolean; verdict: string };
