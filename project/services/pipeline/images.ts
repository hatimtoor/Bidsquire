// Image handling for the lot pipeline: download lot photos and re-host them on
// Cloudflare R2 for the item database, and download eBay comparable photos so
// they can be handed straight to Claude.
import { PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { itemDbService } from '@/services/itemDb';
import { LIMITS, TIMEOUTS } from './config';
import { errorMessage, fetchWithTimeout, mapWithConcurrency, pipelineLog } from './http';
import type { EbayItemSummary } from './types';

export type ImageMediaType = 'image/jpeg' | 'image/png' | 'image/gif' | 'image/webp';

export interface InlineImage {
  kind: 'inline';
  bytes: Buffer;
  mediaType: ImageMediaType;
}
export interface UrlImage {
  kind: 'url';
  url: string;
}
export type VisionImage = InlineImage | UrlImage;

export interface ComparableListing {
  listingIndex: number;
  title: string;
  url: string;
  price: number;
  images: InlineImage[];
}

const DOWNLOAD_CONCURRENCY = 4;
const EXTENSIONS: Record<ImageMediaType, string> = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/gif': 'gif',
  'image/webp': 'webp',
};

/** Identify an image by its leading bytes; null when it is not a supported format. */
export function sniffImageType(bytes: Buffer): ImageMediaType | null {
  if (bytes.length < 12) return null;
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  if (bytes[0] === 0x89 && bytes.toString('latin1', 1, 4) === 'PNG') return 'image/png';
  if (bytes.toString('latin1', 0, 3) === 'GIF') return 'image/gif';
  if (bytes.toString('latin1', 0, 4) === 'RIFF' && bytes.toString('latin1', 8, 12) === 'WEBP') return 'image/webp';
  return null;
}

/** Drop HiBid's thumbnail sizing parameters so the full-size photo is fetched. */
export function cleanLotImageUrl(url: string): string {
  return url
    .replace(/([&?])h=\d+&w=\d+(&)?/gi, '$1')
    .replace(/([&?])w=\d+&h=\d+(&)?/gi, '$1')
    .replace(/[&?]$/, '');
}

async function downloadImage(url: string, timeoutMs: number): Promise<InlineImage> {
  const response = await fetchWithTimeout(url, { method: 'GET' }, timeoutMs);
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const bytes = Buffer.from(await response.arrayBuffer());
  const mediaType = sniffImageType(bytes);
  if (!mediaType) throw new Error('not a supported image format');
  return { kind: 'inline', bytes, mediaType };
}

let r2Client: S3Client | null = null;

function getR2(): { client: S3Client; bucket: string; publicUrl: string } {
  const { R2_ACCOUNT_ID, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY, R2_BUCKET_NAME, R2_PUBLIC_URL } = process.env;
  if (!R2_ACCOUNT_ID || !R2_ACCESS_KEY_ID || !R2_SECRET_ACCESS_KEY || !R2_BUCKET_NAME || !R2_PUBLIC_URL) {
    throw new Error('R2_ACCOUNT_ID, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY, R2_BUCKET_NAME and R2_PUBLIC_URL must be set');
  }
  if (!r2Client) {
    r2Client = new S3Client({
      region: 'auto',
      endpoint: `https://${R2_ACCOUNT_ID}.r2.cloudflarestorage.com`,
      credentials: { accessKeyId: R2_ACCESS_KEY_ID, secretAccessKey: R2_SECRET_ACCESS_KEY },
    });
  }
  return { client: r2Client, bucket: R2_BUCKET_NAME, publicUrl: R2_PUBLIC_URL.replace(/\/+$/, '') };
}

/**
 * Copy the lot's photos to R2 and record them in item_db. One photo failing is
 * logged against the item and skipped; it never fails the lot. Returns the
 * downloaded bytes keyed by their R2 URL so later steps need not re-fetch them.
 */
export async function rehostLotImages(itemDbItemId: string, imageUrls: string[]): Promise<Map<string, InlineImage>> {
  const downloaded = new Map<string, InlineImage>();
  const r2 = getR2();
  const batchStamp = Date.now();

  await mapWithConcurrency(imageUrls, DOWNLOAD_CONCURRENCY, async (rawUrl, index) => {
    const sourceUrl = cleanLotImageUrl(rawUrl);
    try {
      const image = await downloadImage(sourceUrl, TIMEOUTS.lotImageMs);
      const r2Key = `item-db/${itemDbItemId}/${batchStamp}-${index}.${EXTENSIONS[image.mediaType]}`;
      const r2Url = `${r2.publicUrl}/${r2Key}`;
      await r2.client.send(
        new PutObjectCommand({ Bucket: r2.bucket, Key: r2Key, Body: image.bytes, ContentType: image.mediaType })
      );
      await itemDbService.saveImage({
        itemDbItemId,
        sourceUrl,
        sourcePlatform: 'hibid',
        r2Key,
        r2Url,
        fileSizeBytes: image.bytes.length,
        mimeType: image.mediaType,
        isPrimary: index === 0,
      });
      downloaded.set(r2Url, image);
    } catch (error) {
      pipelineLog.warn(`lot image ${index} skipped (${sourceUrl})`, errorMessage(error));
      await itemDbService
        .logImageFailure({ itemDbItemId, sourceUrl, error: errorMessage(error) })
        .catch((logError) => pipelineLog.warn('could not record image failure', errorMessage(logError)));
    }
  });
  return downloaded;
}

/**
 * The lot photos Claude will look at: the item's stored R2 images, sent as
 * bytes when this run downloaded them and they are small enough, otherwise by
 * public URL.
 */
export async function loadLotImagesForVision(
  itemDbItemId: string,
  downloaded: Map<string, InlineImage>
): Promise<VisionImage[]> {
  const rows: Array<{ r2_url?: string }> = await itemDbService.getImages(itemDbItemId);
  return rows
    .map((row) => row.r2_url)
    .filter((url): url is string => Boolean(url))
    .slice(0, LIMITS.lotImagesForVision)
    .map((url) => {
      const local = downloaded.get(url);
      return local && local.bytes.length <= LIMITS.maxInlineImageBytes ? local : { kind: 'url' as const, url };
    });
}

function comparableImageUrls(item: EbayItemSummary): string[] {
  const urls = item.image?.imageUrl ? [item.image.imageUrl] : [];
  const extra = (item.additionalImages || []).slice(0, 2).map((img) => img.imageUrl || '');
  return [...urls, ...extra].filter(Boolean).slice(0, LIMITS.imagesPerComparable);
}

/**
 * Download photos for the top comparables. A photo that cannot be fetched is
 * dropped, and a listing left with no photos is left out of image matching.
 */
export async function fetchComparableImages(soldItems: EbayItemSummary[]): Promise<ComparableListing[]> {
  const candidates = soldItems.slice(0, LIMITS.comparableListings);
  const listings = await mapWithConcurrency(candidates, DOWNLOAD_CONCURRENCY, async (item, listingIndex) => {
    const images: InlineImage[] = [];
    for (const url of comparableImageUrls(item)) {
      try {
        const image = await downloadImage(url, TIMEOUTS.comparableImageMs);
        if (image.bytes.length <= LIMITS.maxInlineImageBytes) images.push(image);
      } catch (error) {
        pipelineLog.warn(`comparable image skipped (${url})`, errorMessage(error));
      }
    }
    return {
      listingIndex,
      title: item.title || '',
      url: item.itemWebUrl || '',
      price: parseFloat(item.price?.value || '0'),
      images,
    };
  });
  return listings.filter((listing) => listing.images.length > 0);
}
