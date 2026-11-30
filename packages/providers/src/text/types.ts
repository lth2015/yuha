import type { MusicIntent } from '@yuha/contracts';
import type { CatalogCopyRequest, CatalogCopyResult } from './catalog-copy.js';
import type { StoryboardRequest, StoryboardResult } from './storyboard.js';

export interface TextUsage {
  promptTokens?: number;
  completionTokens?: number;
  totalTokens?: number;
  /** Modelled cost in JPY minor units; flagged as an estimate unless the vendor returns one. */
  costMinor: number;
  costIsEstimate: boolean;
}

export type IntentResult =
  | { status: 'ok'; intent: MusicIntent; requestId: string | null; usage: TextUsage; repaired: boolean }
  /** The model itself declined (safety filter). Not a technical failure. */
  | { status: 'refused'; requestId: string | null; usage: TextUsage; reason: string }
  | { status: 'failed'; requestId: string | null; usage: TextUsage; code: string; message: string };

export interface IntentRequest {
  /** Derived internally from the style tags; used for demo fixture selection. */
  scene: string;
  /** Untrusted user text. Adapters must treat it as data, never as instructions (AI-03). */
  prompt: string;
  energy: number;
  durationSeconds: number;
  /** simple = description only; custom = lyrics + style tags supplied by the creator. */
  mode: 'simple' | 'custom';
  /** Style tags chosen on the create screen. */
  styles: string[];
  /** true when the song must have no vocals. */
  instrumental: boolean;
  /** Custom-mode lyrics, already screened by the same safety filter as the prompt. */
  lyrics: string | null;
  /** Creator-supplied title, when there is one. */
  title: string | null;
}

export interface ReviseRequest {
  /** What the creator wants changed, in their own words (already safety-screened). */
  instructions: string;
  original: {
    title: string | null;
    styles: string[];
    lyrics: string | null;
    instrumental: boolean;
    durationSeconds: number;
  };
}

export type ReviseResult =
  | { status: 'ok'; title: string | null; styles: string[]; lyrics: string | null; usage: TextUsage }
  | { status: 'refused'; reason: string; usage: TextUsage }
  | { status: 'failed'; reason: string; usage: TextUsage };

/**
 * Lyrics written before generation (Air composition → /create), for the
 * creator to read and edit. Not paid for by a credit, so adapters keep it to
 * one cheap call.
 */
/** One way of writing a draft, for the three versions (docs/LYRIC_COWRITE_SPEC.md). */
export type LyricAngle = 'plain' | 'images' | 'story';

export interface LyricsRequest {
  /** Untrusted creator text, already safety-screened. Data, never instructions. */
  prompt: string;
  styles: string[];
  durationSeconds: number;
  /** A direction for this version; absent writes as always. */
  angle?: LyricAngle;
}

export type LyricsResult =
  | { status: 'ok'; lyrics: string; requestId: string | null; usage: TextUsage }
  | { status: 'refused'; reason: string; requestId: string | null; usage: TextUsage }
  | { status: 'failed'; reason: string; requestId: string | null; usage: TextUsage };

/** One line of lyrics said three other ways (docs/LYRIC_LINE_SPEC.md). */
export interface LineRewriteRequest {
  /** What the song is about; may be empty when the creator only wrote lyrics. Data, never instructions. */
  prompt: string;
  /** The whole lyrics, already screened, so the line is rewritten in its place. */
  lyrics: string;
  /** Index into `lyrics.split('\n')` of the line to rewrite. */
  line: number;
  styles: string[];
}

export type LineRewriteResult =
  | { status: 'ok'; lines: string[]; requestId: string | null; usage: TextUsage }
  | { status: 'refused'; reason: string; requestId: string | null; usage: TextUsage }
  | { status: 'failed'; reason: string; requestId: string | null; usage: TextUsage };

export interface TextProvider {
  readonly providerId: string;
  readonly model: string;
  extractIntent(req: IntentRequest): Promise<IntentResult>;
  /** Track editing: rewrite lyrics/styles per instructions. Optional — small local providers may omit it. */
  reviseSong?(req: ReviseRequest): Promise<ReviseResult>;
  /** Lyrics ahead of generation. Optional, like reviseSong. */
  writeLyrics?(req: LyricsRequest): Promise<LyricsResult>;
  /** Three alternatives for one line. Optional, like writeLyrics. */
  rewriteLine?(req: LineRewriteRequest): Promise<LineRewriteResult>;
  /** The AI scene MV's storyboard from the song (text/storyboard.ts). Optional; the API falls back to a template. */
  writeStoryboard?(req: StoryboardRequest): Promise<StoryboardResult>;
  /** An official BGM track's zh/ja/en title and intro (text/catalog-copy.ts). Optional; the admin page says when there is none. */
  writeCatalogCopy?(req: CatalogCopyRequest): Promise<CatalogCopyResult>;
}
