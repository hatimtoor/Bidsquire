/** Tests for whole-auction dispatch (services/pipeline/auctionJob). */
import { runAuctionJob } from '@/services/pipeline/auctionJob';
import { scrapeAuctionPage } from '@/services/pipeline/sources';
import { submitLot } from '@/services/pipeline/submitLot';

jest.mock('@/services/pipeline/sources', () => ({ scrapeAuctionPage: jest.fn() }));
jest.mock('@/services/pipeline/submitLot', () => ({ submitLot: jest.fn() }));

describe('runAuctionJob', () => {
  it('skips "(DO NOT BID)" notices and submits every real lot', async () => {
    (scrapeAuctionPage as jest.Mock)
      .mockResolvedValueOnce({
        next_page: 2,
        lots: [
          { lot_number: '1', title: 'AUCTION INFORMATION (DO NOT BID)', url: 'https://hibid.com/lot/1' },
          { lot_number: '6', title: 'Drop Leaf Side Table', url: 'https://hibid.com/lot/6' },
        ],
      })
      .mockResolvedValueOnce({ next_page: null, lots: [{ lot_number: '7', url: 'https://hibid.com/lot/7' }] });
    (submitLot as jest.Mock).mockResolvedValue({ ok: true, itemId: 'x' });

    const summary = await runAuctionJob({ auctionUrl: 'https://hibid.com/catalog/1', adminId: 'a' });

    expect(summary).toEqual({ submitted: 2, skipped: 1, pages: 2 });
    expect((submitLot as jest.Mock).mock.calls.map(([request]) => request.urlMain)).toEqual([
      'https://hibid.com/lot/6',
      'https://hibid.com/lot/7',
    ]);
  });
});
