import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { gunzipSync } from 'zlib';
import { GcsService } from '../gcs/gcs.service';
import { CategoryVocabulary, CategoryVocabularyData } from './category-vocabulary';
import { CATEGORY_VOCABULARY_SNAPSHOT } from './category-vocabulary.data';
import { PROVIDER_CATEGORY_ALIASES } from './category-aliases';

export const CATEGORY_VOCABULARY_OBJECT =
  process.env.CATEGORY_VOCABULARY_OBJECT || 'vocabulary/categories-v1.json.gz';
export const CATEGORY_ALIASES_OBJECT =
  process.env.CATEGORY_ALIASES_OBJECT || 'vocabulary/category-aliases.json';

// The vocabulary is rebuilt monthly with the country mirror; a daily check
// picks a new build up within a day, like the brands enrichment artifact.
const REFRESH_INTERVAL_MS = 24 * 60 * 60 * 1000;

/**
 * Serves the category vocabulary from memory. Starts from the snapshot built
 * into the image, so checks work from the first request, then swaps in the
 * monthly GCS build and any extra aliases kept there. Every failure keeps the
 * copy already loaded.
 */
@Injectable()
export class CategoryVocabularyService implements OnModuleInit, OnModuleDestroy {
  logger = new Logger('CategoryVocabularyService');

  private vocabulary: CategoryVocabulary;
  private data: CategoryVocabularyData = CATEGORY_VOCABULARY_SNAPSHOT;
  private extraAliases: Record<string, string[]> = {};
  private loadedGenerations = '';
  private loading = false;
  private refreshTimer?: NodeJS.Timeout;

  constructor(private readonly gcsService: GcsService) {
    this.rebuild();
  }

  onModuleInit() {
    if (process.env.NODE_ENV === 'test' || process.env.CATEGORY_VOCABULARY_REFRESH === 'false') return;
    void this.refresh();
    this.refreshTimer = setInterval(() => void this.refresh(), REFRESH_INTERVAL_MS);
    this.refreshTimer.unref?.();
  }

  onModuleDestroy() {
    if (this.refreshTimer) clearInterval(this.refreshTimer);
  }

  get(): CategoryVocabulary {
    return this.vocabulary;
  }

  /** Exposed for tests. */
  load(data: CategoryVocabularyData, extraAliases: Record<string, string[]> = {}): void {
    this.data = data;
    this.extraAliases = extraAliases;
    this.rebuild();
  }

  private rebuild(): void {
    this.vocabulary = new CategoryVocabulary(this.data, { ...PROVIDER_CATEGORY_ALIASES, ...this.extraAliases });
  }

  async refresh(): Promise<void> {
    if (this.loading) return;
    this.loading = true;
    try {
      const [vocabGen, aliasGen] = await Promise.all([
        this.gcsService.getObjectGeneration(CATEGORY_VOCABULARY_OBJECT),
        this.gcsService.getObjectGeneration(CATEGORY_ALIASES_OBJECT),
      ]);
      const generations = `${vocabGen}|${aliasGen}`;
      if (generations === this.loadedGenerations) return;

      if (vocabGen) {
        const compressed = await this.gcsService.downloadObject(CATEGORY_VOCABULARY_OBJECT);
        const data = compressed ? (JSON.parse(gunzipSync(compressed).toString('utf8')) as CategoryVocabularyData) : null;
        if (data && Object.keys(data.names ?? {}).length > 1000) this.data = data;
      }
      if (aliasGen) {
        const raw = await this.gcsService.downloadObject(CATEGORY_ALIASES_OBJECT);
        const aliases = raw ? JSON.parse(raw.toString('utf8')) : null;
        if (aliases && typeof aliases === 'object') this.extraAliases = aliases;
      }
      this.rebuild();
      this.loadedGenerations = generations;
      this.logger.log(
        `Category vocabulary: ${this.vocabulary.size} names built ${this.vocabulary.builtAt}, ${Object.keys(this.extraAliases).length} extra aliases`,
      );
    } catch (error) {
      this.logger.error(`Failed to refresh category vocabulary: ${error.message}`);
    } finally {
      this.loading = false;
    }
  }
}
