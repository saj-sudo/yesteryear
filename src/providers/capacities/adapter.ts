import {
  CapacitiesApiError,
  CapacitiesClient,
  CapacitiesErrorCode,
  type ApiBlock,
  type ApiToken,
  type GetObjectResponse,
  type SearchObjectsBody,
} from '@capacities/api';
import type {
  FullObject,
  ObjectSummary,
  PropertyValue,
  Provider,
  SearchOptions,
  SimpleBlock,
  SpaceInfo,
  StructureDef,
  TagDef,
} from '../../engine/provider';
import type { LocalDate } from '../../engine/types';
import { APP_BASE, DAILY_NOTE_STRUCTURE_ID, TAG_STRUCTURE_ID } from './constants';
import { withBackoff } from './rateLimit';

/**
 * The one place the engine's Provider interface meets the Capacities SDK.
 * Everything is read-only except appendToDailyNote (and the state store,
 * which lives in stateStore.ts). All calls go through rate-limit backoff.
 */
export class CapacitiesAdapter implements Provider {
  readonly dailyNoteStructureId = DAILY_NOTE_STRUCTURE_ID;

  private readonly client: CapacitiesClient;
  private cachedSpaceId: string | null = null;

  constructor(client: CapacitiesClient) {
    this.client = client;
  }

  async spaceInfo(): Promise<SpaceInfo> {
    const space = await withBackoff(() => this.client.space.get());
    this.cachedSpaceId = space.id;
    return { spaceId: space.id, title: space.title };
  }

  async listStructures(): Promise<StructureDef[]> {
    const res = await withBackoff(() => this.client.space.structures());
    return res.structures.map((s) => ({
      id: s.id,
      title: s.title,
      pluralName: s.pluralName,
      properties: s.propertyDefinitions.map((p) => ({
        id: p.id,
        name: p.name,
        type: p.type,
        writable: p.writable,
        labelNames: (p.labelSet ?? []).map((l) => l.name),
      })),
    }));
  }

  async listTags(): Promise<TagDef[]> {
    const tags: TagDef[] = [];
    for await (const summary of this.listObjectsByStructure(TAG_STRUCTURE_ID)) {
      tags.push({ id: summary.id, name: summary.title });
    }
    return tags;
  }

  async *listObjectsByStructure(structureId: string): AsyncIterable<ObjectSummary> {
    let cursor: string | undefined;
    do {
      const page = await withBackoff(() =>
        this.client.objects.structure({
          structureId,
          pageSize: 100,
          ...(cursor ? { cursor } : {}),
        }),
      );
      yield* page.results;
      cursor = page.hasMore && page.nextCursor ? page.nextCursor : undefined;
    } while (cursor);
  }

  async *listObjectsByTag(tagId: string): AsyncIterable<ObjectSummary> {
    let cursor: string | undefined;
    do {
      const page = await withBackoff(() =>
        this.client.objects.tag({
          tagId,
          pageSize: 100,
          ...(cursor ? { cursor } : {}),
        }),
      );
      yield* page.results;
      cursor = page.hasMore && page.nextCursor ? page.nextCursor : undefined;
    } while (cursor);
  }

  async searchObjects(query: string, options: SearchOptions = {}): Promise<ObjectSummary[]> {
    const text = query.trim();
    if (text.length === 0) return [];
    const res = await withBackoff(() =>
      this.client.objects.search({
        query: text,
        limit: options.limit ?? 30,
        ...(options.structureId
          ? { structureIds: [options.structureId] as NonNullable<SearchObjectsBody['structureIds']> }
          : {}),
      }),
    );
    return res.results.map((r) => ({ id: r.id, structureId: r.structureId, title: r.title }));
  }

  async getObject(id: string): Promise<FullObject | null> {
    let res: GetObjectResponse;
    try {
      res = await withBackoff(() => this.client.object.get({ id }));
    } catch (err) {
      if (err instanceof CapacitiesApiError && err.code === CapacitiesErrorCode.NotFound) {
        return null; // deleted objects are pruned, never an error (§11)
      }
      throw err;
    }
    return {
      id: res.id,
      structureId: res.structureId,
      title: titleOf(res),
      properties: simplifyProperties(res.properties),
      blocks: flattenBlocks(res.blocks ?? {}),
    };
  }

  async getObjectMarkdown(id: string): Promise<string | null> {
    try {
      const res = await withBackoff(() => this.client.object.markdown.get({ id }));
      return res.markdown;
    } catch (err) {
      if (err instanceof CapacitiesApiError && err.code === CapacitiesErrorCode.NotFound) {
        return null;
      }
      throw err;
    }
  }

  async appendToDailyNote(date: LocalDate, markdown: string): Promise<void> {
    // Creates the note when absent (V6); no timestamp prefix: the section
    // heading is the marker. The endpoint returns when the append is
    // queued, not when the note is saved, so never read the note back to
    // confirm: it can still show the pre-append body.
    await withBackoff(() =>
      this.client.blocks.dailyNote.append({ date, markdown, noTimeStamp: true }),
    );
  }

  deepLink(objectId: string): string {
    return this.cachedSpaceId
      ? `${APP_BASE}/${this.cachedSpaceId}/${objectId}`
      : `${APP_BASE}`;
  }
}

/* ------------------------------------------------------------------ */

function titleOf(res: GetObjectResponse): string {
  for (const value of Object.values(res.properties)) {
    if (value.type === 'title') return value.title.value ?? '';
  }
  return '';
}

const toLocalDate = (value: string | null | undefined): string | null =>
  value ? value.slice(0, 10) : null;

function simplifyProperties(
  properties: GetObjectResponse['properties'],
): Record<string, PropertyValue> {
  const out: Record<string, PropertyValue> = {};
  for (const [propId, value] of Object.entries(properties)) {
    switch (value.type) {
      case 'date':
        out[propId] = {
          type: 'date',
          // The API returns dates as full ISO strings (day-resolution ones
          // at UTC midnight); the engine compares plain YYYY-MM-DD, so the
          // conversion belongs here rather than at every comparison.
          start: toLocalDate(value.date.start),
          end: toLocalDate(value.date.end),
        };
        break;
      case 'label':
        out[propId] = { type: 'label', names: value.label.map((l) => l.name) };
        break;
      case 'text':
        out[propId] = { type: 'text', value: value.text.value };
        break;
      case 'title':
        out[propId] = { type: 'text', value: value.title.value };
        break;
      case 'number':
        out[propId] = { type: 'number', value: value.number.value };
        break;
      default:
        out[propId] = { type: 'other' };
    }
  }
  return out;
}

/**
 * A text block is a heading when its hierarchy key names one. The API
 * documents the key only as a string ("Base" for body text), so this
 * matches the obvious spellings and nothing else.
 */
function isHeading(key: string | undefined): boolean {
  return key !== undefined && /head|title|^h[1-6]$/i.test(key);
}

function tokensToText(tokens: ApiToken[]): string {
  return tokens.map((t) => t.text).join('');
}

/**
 * Flatten the API's recursive block trees into schedulable units. Quote
 * layout and headings are surfaced as distinct display types so the
 * granularity filter can target them; these names come from the API's
 * block model, not user schema.
 */
export function flattenBlocks(blocks: Record<string, ApiBlock[]>): SimpleBlock[] {
  const out: SimpleBlock[] = [];
  // The heading the walk is currently under. Blocks are visited in
  // document order, so it is always the nearest one above.
  let section: string | undefined;
  const visit = (block: ApiBlock): void => {
    switch (block.type) {
      case 'TextBlock': {
        const text = tokensToText(block.tokens).trim();
        const heading = isHeading(block.hierarchy?.key);
        if (heading && text.length > 0) section = text;
        if (text.length > 0) {
          out.push({
            id: block.id,
            type: block.quote ? 'QuoteBlock' : 'TextBlock',
            text,
            ...(section !== undefined && !heading ? { section } : {}),
          });
        }
        for (const child of block.blocks) visit(child);
        break;
      }
      case 'GroupBlock':
        for (const child of block.blocks) visit(child);
        break;
      case 'GridBlock':
        for (const column of block.columns) for (const child of column) visit(child);
        break;
      case 'CodeBlock':
        if (block.text.trim()) {
          out.push({ id: block.id, type: 'CodeBlock', text: block.text, ...(section ? { section } : {}) });
        }
        break;
      case 'MathBlock':
        if (block.text.trim()) {
          out.push({ id: block.id, type: 'MathBlock', text: block.text, ...(section ? { section } : {}) });
        }
        break;
      default:
        break; // entity embeds, dividers, media: not resurfaceable text
    }
  };
  for (const tree of Object.values(blocks)) for (const block of tree) visit(block);
  return out;
}
