/**
 * Tests for the pure steps of the local lot pipeline (services/pipeline).
 * These lock in the behaviour ported from the n8n "HiBid Scraper v2" workflow.
 */
import {
  ASKING_PRICE_WARNING,
  buildHumanReviewResult,
  buildPassedResult,
  closestReferences,
  computePriceRange,
  deriveConfidence,
  deriveMatchResult,
  formatEstimate,
  HUMAN_REVIEW_WARNING,
  mergeListings,
  parseJsonReply,
} from '@/services/pipeline/lotMath';
import {
  appraiserPrompt,
  appraiserRetryPrompt,
  criticPrompt,
  finalCriticPrompt,
} from '@/services/pipeline/prompts';
import {
  applyExclusionFilter,
  buildSearchQuery,
  cleanLotTitle,
  deriveCategory,
  ebayQueryCandidates,
  normalizeScrapedLot,
  parsePhotoAnalysis,
  parseSerperResults,
} from '@/services/pipeline/lotText';
import { compsHtml } from '@/services/auctionSummary';
import { cleanLotImageUrl, sniffImageType } from '@/services/pipeline/images';
import type { AppraisalContext, EbaySearchResponse, SearchQuery } from '@/services/pipeline/types';

jest.mock('@/services/itemDb', () => ({ itemDbService: {} }));
jest.mock('@/services/database', () => ({ databaseService: {} }));

const listings = (prices: number[]): EbaySearchResponse => ({
  itemSummaries: prices.map((value, i) => ({
    title: `Listing ${i}`,
    itemWebUrl: `https://ebay.test/${i}`,
    condition: 'Used',
    price: { value: String(value) },
  })),
});

const baseContext = (overrides: Partial<AppraisalContext> = {}): AppraisalContext => ({
  title: 'Braided Utility Rope',
  lotNumber: '5',
  description: 'Braided Utility Rope',
  category: 'Collectibles',
  auctionName: 'Test Auction',
  images: [],
  mainImageUrl: '',
  forgeryRiskLevel: 'none',
  forgeryNotes: null,
  authenticValueNotes: null,
  replicaValueNotes: null,
  matchType: 'category',
  confidenceScore: 0.7,
  matchNotes: '',
  brand: null,
  manufacturer: null,
  makersMarks: null,
  isExactMatchable: true,
  fakeRiskLevel: 'none',
  fakeRiskNotes: null,
  ...computePriceRange(listings([10, 12, 14, 16])),
  confidenceLabel: 'listing match',
  imageAnalysis: 'Good condition',
  ...overrides,
});

describe('cleanLotTitle', () => {
  test('strips a "Lot # : 49901d -" prefix', () => {
    expect(cleanLotTitle('Lot # : 49901d - 1921 Morgan Silver Dollar')).toBe('1921 Morgan Silver Dollar');
  });

  test('leaves a title with no lot prefix unchanged', () => {
    expect(cleanLotTitle('NEW 50FT 3/8" BRAIDED UTITLITY ROPE BLUE')).toBe('NEW 50FT 3/8" BRAIDED UTITLITY ROPE BLUE');
  });
});

describe('deriveCategory', () => {
  test('picks the first matching category in priority order', () => {
    expect(deriveCategory('1921 Morgan Silver Dollar')).toBe('Coins & Currency');
    expect(deriveCategory('Rolex wristwatch')).toBe('Watches');
    expect(deriveCategory('Diamond ring')).toBe('Jewelry');
  });

  test('falls back to Collectibles when nothing matches', () => {
    expect(deriveCategory('Braided utility rope')).toBe('Collectibles');
  });
});

describe('normalizeScrapedLot', () => {
  test('uses the first image as main image when none is given', () => {
    const lot = normalizeScrapedLot({ title: 'Lot 7 - Old Book', lot_number: '7', images: ['a.jpg', 'b.jpg'] });

    expect(lot).toMatchObject({ title: 'Old Book', lotNumber: '7', category: 'Paper & Ephemera', mainImageUrl: 'a.jpg' });
  });

  test('tolerates a scrape with no images or title', () => {
    const lot = normalizeScrapedLot({ images: 'not-an-array' });

    expect(lot.title).toBe('');
    expect(lot.images).toEqual([]);
  });
});

describe('applyExclusionFilter', () => {
  test('always excludes real estate, even with no settings', () => {
    const result = applyExclusionFilter({ title: '40 acres vacant land', description: '' }, {});

    expect(result.excluded).toBe(true);
    expect(result.exclusionReason).toBe('real estate (matched: "acres")');
  });

  test('excludes furniture only when the org switched that filter on', () => {
    const lot = { title: 'Oak dresser', description: '' };

    expect(applyExclusionFilter(lot, {}).excluded).toBe(false);
    expect(applyExclusionFilter(lot, { exclude_furniture: true }).exclusionReason).toBe(
      'furniture (matched: "dresser")'
    );
  });
});

describe('buildSearchQuery', () => {
  test('removes filler words and flags high fake-risk brands', () => {
    const query = buildSearchQuery({ title: 'Vintage Rolex Submariner', description: '' });

    expect(query.searchQuery).toBe('Rolex Submariner');
    expect(query.fakeRisk).toBe('high');
  });

  test('marks signed or one-of-a-kind items as not exactly matchable', () => {
    expect(buildSearchQuery({ title: 'Signed oil painting', description: '' }).isExactMatchable).toBe(false);
    expect(buildSearchQuery({ title: 'Stanley thermos', description: '' }).isExactMatchable).toBe(true);
  });
});

describe('buildSearchQuery leading numbers', () => {
  test.each([
    ['39" VIZIO flat screen tv', '39" VIZIO flat screen tv'],
    ['32x20x78" tall - Lighted cabinet', '32x20x78" tall - Lighted cabinet'],
    ['1939 Worlds Fair Cane', '1939 Worlds Fair Cane'],
    ['1950s Danish teak chair', '1950s Danish teak chair'],
    ['20th Century Fox poster', '20th Century Fox poster'],
    ['5 German beer Steins', 'German beer Steins'],
    ['49901d - Brass lamp', 'Brass lamp'],
  ])('%s is searched as %s', (title, expected) => {
    expect(buildSearchQuery({ title, description: '' }).searchQuery).toBe(expected);
  });
});

describe('parsePhotoAnalysis', () => {
  test('separates the description from the search phrases', () => {
    const reply = 'Good condition, gilt frame.\n\nSEARCH 1: vintage Venice gondola oil painting\n**SEARCH 2:** "Venice painting"';

    expect(parsePhotoAnalysis(reply)).toEqual({
      description: 'Good condition, gilt frame.',
      queries: ['vintage Venice gondola oil painting', 'Venice painting'],
    });
  });

  test('skips an empty phrase without swallowing the next one', () => {
    expect(parsePhotoAnalysis('Fair.\nSEARCH 1:\nSEARCH 2: Venice painting')).toEqual({
      description: 'Fair.',
      queries: ['Venice painting'],
    });
  });

  test('returns no phrases when the reply has none', () => {
    expect(parsePhotoAnalysis('No image analysis available')).toEqual({
      description: 'No image analysis available',
      queries: [],
    });
  });
});

describe('mergeListings', () => {
  test('alternates between lists, drops repeats by item id and respects the limit', () => {
    const photo = [{ itemId: 'a', itemWebUrl: 'x?_skw=photo' }, { itemId: 'b' }];
    const title = [{ itemId: 'c' }, { itemId: 'a', itemWebUrl: 'x?_skw=title' }, { itemId: 'd' }];

    expect(mergeListings([photo, title], 10).map((i) => i.itemId)).toEqual(['a', 'c', 'b', 'd']);
    expect(mergeListings([photo, title], 2).map((i) => i.itemId)).toEqual(['a', 'c']);
    expect(mergeListings([[], []], 5)).toEqual([]);
  });
});

describe('ebayQueryCandidates', () => {
  test('offers shorter phrases without filler words, numbers or punctuation', () => {
    expect(ebayQueryCandidates('NEW 50FT 3/8" BRAIDED UTITLITY ROPE BLUE')).toEqual([
      'NEW 50FT 3/8" BRAIDED UTITLITY ROPE BLUE',
      '50ft braided utitlity rope blue',
      '50ft braided utitlity',
      '50ft braided',
    ]);
  });

  test('does not repeat the original phrase or pad a short one', () => {
    expect(ebayQueryCandidates('kids drum')).toEqual(['kids drum']);
    expect(ebayQueryCandidates('LARGE GLASS BOTTLE HAS CHIP AT TOP')).toEqual([
      'LARGE GLASS BOTTLE HAS CHIP AT TOP',
      'glass bottle',
    ]);
  });
});

describe('parseSerperResults', () => {
  test('flattens organic, shopping and people-also-ask hits', () => {
    const { results, googleResultsText } = parseSerperResults({
      organic: [{ link: 'https://a.test', title: 'A', snippet: 'sold for $20' }],
      shopping: [{ link: 'https://b.test', title: 'B', price: '$25' }],
      peopleAlsoAsk: [{ link: 'https://c.test', question: 'Worth?', snippet: 'About $22' }],
    });

    expect(results).toHaveLength(3);
    expect(googleResultsText).toContain('B: Price: $25 (https://b.test)');
  });

  test('returns nothing when the search failed', () => {
    expect(parseSerperResults(null)).toEqual({ results: [], googleResultsText: '' });
  });
});

describe('parseJsonReply', () => {
  test('reads JSON wrapped in a markdown fence', () => {
    expect(parseJsonReply('```json\n{"a": 1}\n```')).toEqual({ a: 1 });
  });

  test('repairs an inch mark left unescaped inside a string', () => {
    const reply = '{"textMatchScore": 0.72, "textMatchNotes": "Vase 12" AS IS matches, 8\\" does not"}';

    expect(parseJsonReply(reply)).toEqual({
      textMatchScore: 0.72,
      textMatchNotes: 'Vase 12" AS IS matches, 8" does not',
    });
  });

  test('returns null for text that is not JSON', () => {
    expect(parseJsonReply('I could not decide.')).toBeNull();
    expect(parseJsonReply('')).toBeNull();
  });
});

describe('deriveMatchResult', () => {
  const query: SearchQuery = { searchQuery: 'rope', isExactMatchable: true, fakeRisk: 'none' };

  test('is exact only when found and confidence is at least 0.9', () => {
    expect(deriveMatchResult({ exactMatchFound: true, confidenceScore: 0.95 }, query).matchType).toBe('exact');
    expect(deriveMatchResult({ exactMatchFound: true, confidenceScore: 0.8 }, query).matchType).toBe('category');
    expect(deriveMatchResult({ exactMatchFound: false, confidenceScore: 0.4 }, query).matchType).toBe('none');
  });

  test('falls back to low confidence when the reply could not be parsed', () => {
    const result = deriveMatchResult(null, { ...query, fakeRisk: 'high' });

    expect(result).toMatchObject({ matchType: 'none', confidenceScore: 0.3, matchNotes: 'parse error', fakeRiskLevel: 'high' });
  });
});

describe('deriveConfidence', () => {
  test('uses the listing match score and caps it at 0.75', () => {
    expect(deriveConfidence({ textMatchScore: 0.6 }, 5).confidenceScore).toBe(0.6);
    expect(deriveConfidence({ textMatchScore: 1 }, 5).confidenceScore).toBe(0.75);
  });

  test('is zero when eBay returned no listings, whatever the reply says', () => {
    expect(deriveConfidence({ textMatchScore: 0.8 }, 0).confidenceScore).toBe(0);
  });

  test('is low when the reply could not be parsed', () => {
    expect(deriveConfidence(null, 5)).toMatchObject({ confidenceScore: 0.3, textMatchNotes: 'parse error' });
  });
});

describe('computePriceRange', () => {
  test('drops only prices under a tenth of the median or above four times it', () => {
    const range = computePriceRange(listings([100, 2, 110, 120, 90, 2000]));

    expect(range.removedPrices).toEqual([2, 2000]);
    expect(range.trimmedPrices).toEqual([90, 100, 110, 120]);
    expect(range.trimmedMedian).toBe(105);
    expect(range.priceRangeLabel).toBe('$90 – $120');
    expect(range.removalReason).toBe('Removed 2 prices outside the cluster of $10.50 to $420.00');
  });

  test('keeps cheap but genuine listings (marble-top table, lot 8 of auction 801275)', () => {
    const asking = [1450, 295, 595, 795, 675, 1600, 1000, 1800, 300, 2975, 1200, 1475, 1499, 200, 275, 255, 1877.77, 1500, 1250, 450];

    const range = computePriceRange(listings(asking));

    expect(range.removedPrices).toEqual([]);
    expect(range.priceRangeLabel).toBe('$200 – $2975');
  });

  test('lists each kept listing with its price, title and condition', () => {
    expect(computePriceRange(listings([10, 12])).listingsText).toBe(
      '1. $10.00 — Listing 0 (Used)\n2. $12.00 — Listing 1 (Used)'
    );
  });

  test('handles no eBay results at all', () => {
    const range = computePriceRange({});

    expect(range).toMatchObject({
      rawPrices: [],
      trimmedMin: 0,
      trimmedMax: 0,
      trimmedMedian: 0,
      priceRangeLabel: 'No eBay listings found',
      listingsText: 'None found',
      removalReason: 'No outliers removed',
      referenceUrls: [],
    });
  });

  test('strips search tracking from listing links', () => {
    const range = computePriceRange({
      itemSummaries: [{ itemWebUrl: 'https://www.ebay.com/itm/123?_skw=table&hash=x', price: { value: '10' } }],
    });

    expect(range.referenceUrls[0].url).toBe('https://www.ebay.com/itm/123');
  });

  test('keeps the variation that was priced in the listing link', () => {
    const range = computePriceRange({
      itemSummaries: [{ itemWebUrl: 'https://www.ebay.com/itm/123?_skw=cap&var=456&hash=x', price: { value: '10' } }],
    });

    expect(range.referenceUrls[0].url).toBe('https://www.ebay.com/itm/123?var=456');
  });
});

describe('closestReferences', () => {
  const { referenceUrls } = computePriceRange(listings([10, 11, 12, 13, 14, 15, 16, 17]));

  test('puts the picked listings first, ignores bad numbers and keeps six', () => {
    const kept = closestReferences(referenceUrls, { closestListings: [7, 99, 2] });

    expect(kept.map((r) => r.soldPrice)).toEqual([16, 11, 10, 12, 13, 14]);
  });

  test('keeps eBay order when there is no usable reply', () => {
    expect(closestReferences(referenceUrls, null).map((r) => r.soldPrice)).toEqual([10, 11, 12, 13, 14, 15]);
  });
});

describe('compsHtml', () => {
  const comp = { title: 'Oak table', price: 200, url: 'https://www.ebay.com/itm/1' };
  const html = (extra: object) => compsHtml({ final_data: { topComps: [{ ...comp, ...extra }] } });

  test('marks every price as asking or sold and links the listing', () => {
    expect(html({ priceType: 'asking' })).toContain('ASKING $200');
    expect(html({ priceType: 'sold' })).toContain('SOLD $200');
    expect(html({})).toContain('ASKING $200');
    expect(html({})).toContain('href="https://www.ebay.com/itm/1"');
  });
});

describe('final results', () => {
  test('a passed appraisal carries the estimate, verdict and top three comps', () => {
    const result = buildPassedResult(
      baseContext(),
      { estimateMin: 10, estimateMax: 18, description: 'A rope.', fakeRisk: 'none' },
      { verdict: 'A', verdictNotes: 'Well grounded', passed: true },
      1
    );

    expect(result.needsHumanReview).toBe(false);
    expect(result.criticVerdict).toBe('A');
    expect(result.topComps).toHaveLength(3);
    expect(result.warnings).toEqual([ASKING_PRICE_WARNING]);
    expect(formatEstimate(result)).toBe('$10 – $18');
    expect(result.aiResponse).toBe('A rope. | Estimate: $10 – $18 | Match: category (0.7)');
  });

  test('no prompt presents an asking price as a sale', () => {
    const ctx = baseContext();
    const critic = { verdict: 'D', passed: false, failureReason: 'Too high' };

    const prompts = [
      appraiserPrompt(ctx),
      appraiserRetryPrompt(ctx, {}, critic),
      criticPrompt(ctx, {}),
      finalCriticPrompt(ctx, {}, critic),
    ];

    for (const prompt of prompts) {
      expect(prompt).toMatch(/asking prices/i);
      expect(prompt).not.toMatch(/ground truth|sold (price|listings|comps)/i);
    }
  });

  test('warns about forgery risk, low confidence and asking prices', () => {
    const ctx = baseContext({
      forgeryRiskLevel: 'high',
      forgeryNotes: 'Often replicated',
      fakeRiskLevel: 'high',
      confidenceScore: 0.2,
    });

    const result = buildPassedResult(ctx, { estimateMin: 5, estimateMax: 50 }, { verdict: 'C', passed: true }, 2);

    expect(result.warnings).toHaveLength(4);
    expect(result.warnings[0]).toBe('Forgery risk (high): Often replicated');
    expect(result.warnings[2]).toContain('Low match confidence (20%)');
  });

  test('a twice-rejected appraisal is verdict D and flagged for a person', () => {
    const result = buildHumanReviewResult(
      baseContext(),
      { estimateMin: 1, estimateMax: 2, description: 'Unsure.' },
      { verdict: 'D', passed: false, failureReason: 'No usable comparables' }
    );

    expect(result).toMatchObject({
      needsHumanReview: true,
      criticVerdict: 'D',
      criticNotes: 'No usable comparables',
      warnings: [HUMAN_REVIEW_WARNING],
      aiResponse: 'Unsure. | FAILED CRITIC REVIEW: No usable comparables',
    });
  });
});

describe('image helpers', () => {
  test('recognises supported formats by their leading bytes', () => {
    const jpeg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(12)]);
    const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47]), Buffer.alloc(12)]);
    const webp = Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WEBP'), Buffer.alloc(4)]);

    expect(sniffImageType(jpeg)).toBe('image/jpeg');
    expect(sniffImageType(png)).toBe('image/png');
    expect(sniffImageType(webp)).toBe('image/webp');
  });

  test('rejects an HTML error page served in place of an image', () => {
    expect(sniffImageType(Buffer.from('<html><body>Access denied</body></html>'))).toBeNull();
  });

  test('strips HiBid thumbnail sizing from an image URL', () => {
    expect(cleanLotImageUrl('https://cdn.hibid.test/img.jpg?h=150&w=150')).toBe('https://cdn.hibid.test/img.jpg');
    expect(cleanLotImageUrl('https://cdn.hibid.test/img.jpg?v=2&w=150&h=150')).toBe('https://cdn.hibid.test/img.jpg?v=2');
  });
});
