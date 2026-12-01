// The pipeline's single doorway to Claude: send a prompt (optionally with
// photos) and get the reply text back.
import Anthropic from '@anthropic-ai/sdk';
import { LIMITS, type ClaudeEffort } from './config';
import { pipelineLog, PipelineOutageError } from './http';
import type { VisionImage } from './images';

const CLAUDE_MAX_RETRIES = 4;

let client: Anthropic | null = null;

function getClient(): Anthropic {
  if (!client) {
    if (!process.env.ANTHROPIC_API_KEY) {
      throw new Error('ANTHROPIC_API_KEY must be set for the local pipeline');
    }
    // The SDK retries rate limits, overloads and connection errors itself.
    client = new Anthropic({ maxRetries: CLAUDE_MAX_RETRIES });
  }
  return client;
}

function imageBlock(image: VisionImage): Anthropic.ImageBlockParam {
  if (image.kind === 'url') {
    return { type: 'image', source: { type: 'url', url: image.url } };
  }
  return {
    type: 'image',
    source: { type: 'base64', media_type: image.mediaType, data: image.bytes.toString('base64') },
  };
}

/** A labelled group of photos placed before the prompt text. */
export interface ImageSet {
  label?: string;
  images: VisionImage[];
}

export interface ClaudeRequest {
  model: string;
  prompt: string;
  imageSets?: ImageSet[];
  /** How hard the model should think; leave unset for the model's default. */
  effort?: ClaudeEffort;
}

/** True when Claude rejected the request itself (for example an unreadable photo). */
export function isClaudeBadRequest(error: unknown): boolean {
  return error instanceof Anthropic.BadRequestError;
}

/**
 * Claude is unavailable to us for a reason no lot can fix: the API key is
 * rejected or the account is out of credit. The worker pauses on this instead
 * of failing (and refunding) every lot in the queue.
 */
export class ClaudeOutageError extends PipelineOutageError {
  constructor(message: string) {
    super(message);
    this.name = 'ClaudeOutageError';
  }
}

function asOutage(error: unknown): ClaudeOutageError | null {
  if (error instanceof Anthropic.AuthenticationError || error instanceof Anthropic.PermissionDeniedError) {
    return new ClaudeOutageError(`Anthropic rejected the API key: ${error.message}`);
  }
  // An exhausted balance arrives as a plain 400 with no dedicated error type,
  // so the message is the only way to tell it from a bad request.
  if (error instanceof Anthropic.BadRequestError && /credit balance/i.test(error.message)) {
    return new ClaudeOutageError(`Anthropic account is out of credit: ${error.message}`);
  }
  return null;
}

export async function askClaude(request: ClaudeRequest): Promise<string> {
  const content: Anthropic.ContentBlockParam[] = [];
  for (const set of request.imageSets || []) {
    if (set.label) content.push({ type: 'text', text: set.label });
    for (const image of set.images) content.push(imageBlock(image));
  }
  content.push({ type: 'text', text: request.prompt });

  let response: Anthropic.Message;
  try {
    response = await getClient().messages.create({
      model: request.model,
      max_tokens: LIMITS.claudeMaxTokens,
      messages: [{ role: 'user', content }],
      // Only sent when configured: older models reject the field.
      ...(request.effort ? { output_config: { effort: request.effort } } : {}),
    });
  } catch (error) {
    throw asOutage(error) || error;
  }

  if (response.stop_reason === 'max_tokens') {
    pipelineLog.warn(`Claude reply from ${request.model} was cut off at max_tokens`);
  }
  return response.content
    .filter((block): block is Anthropic.TextBlock => block.type === 'text')
    .map((block) => block.text)
    .join('');
}
