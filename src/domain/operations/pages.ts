/**
 * Domain Page and Widget Operations
 *
 * High-level page and widget operations. Writes trust the schema-validated
 * Grist response (see api-responses.ts); they read back only when the caller
 * needs the resulting entity.
 */

import type { ToolContext } from '../../registry/types.js'
import { ApplyResponseSchema } from '../../schemas/api-responses.js'
import {
  executeCreatePage as executeCreatePageService,
  executeGetLayout as executeGetLayoutService,
  executeSetLayout as executeSetLayoutService,
  type LayoutNode
} from '../../services/declarative-layout/index.js'
import type { SectionInfo } from '../../services/schema-cache.js'
import type { DocId } from '../../types/advanced.js'
import { toDocId } from '../../types/advanced.js'
import type { ApplyResponse, SQLQueryResponse } from '../../types.js'
import { first } from '../../utils/array-helpers.js'
import { extractFields } from '../../utils/grist-field-extractor.js'
// =============================================================================
// Domain Types (inlined from deleted domain/schemas/page.ts)
// =============================================================================

export interface DomainWidget {
  sectionId: number
  viewId: number
  tableId: string
  tableRef?: number
  widgetType: string
  title?: string
  linkSrcSectionRef?: number
  linkSrcColRef?: number
  linkTargetColRef?: number
  summarySourceTable?: number
}

export interface DomainPage {
  viewId: number
  docId: string
  name: string
  pagePos?: number | null
  pageId?: number | null
  widgets?: DomainWidget[]
}

export interface ConfigureWidgetInput {
  title?: string
  sortColRefs?: string
}

export interface LinkWidgetInput {
  linkSrcSectionRef?: number
  linkSrcColRef?: number
  linkTargetColRef?: number
}

export interface CreatePageWithLayoutInput {
  name: string
  layout: unknown
}

export interface LayoutWidgetInfo {
  section: number
  table: string
  widget: string
  title?: string
}

export interface ConfigureWidgetResult {
  entity: DomainWidget
  verified: true
}

export interface LinkWidgetResult {
  entity: DomainWidget
  verified: true
  sourceWidget?: DomainWidget
}

export interface RemoveWidgetResult {
  sectionId: number
  deleted: true
  verified: true
}

export interface RenamePageResult {
  entity: DomainPage
  verified: true
  oldName: string
}

export interface DeletePageResult {
  viewId: number
  name: string
  deleted: true
  verified: true
}

export interface GetLayoutResult {
  entity: DomainPage
  layout: unknown
  widgets: LayoutWidgetInfo[]
}

export interface SetLayoutResult {
  entity: DomainPage
  verified: true
  widgetsAdded: number
  widgetsRemoved: number
}

export interface CreatePageResult {
  entity: DomainPage
  verified: true
  sectionIds: number[]
}

export interface ReorderPagesResult {
  entities: DomainPage[]
  count: number
  verified: true
  newOrder: string[]
}

// =============================================================================
// Link Widget Helpers
// =============================================================================

const LINK_FIELDS = ['linkSrcSectionRef', 'linkSrcColRef', 'linkTargetColRef'] as const

function buildLinkUpdates(link: LinkWidgetInput): Record<string, unknown> {
  const updates: Record<string, unknown> = {}
  for (const field of LINK_FIELDS) {
    if (link[field] !== undefined) {
      updates[field] = link[field]
    }
  }
  return updates
}

// =============================================================================
// Page Read Operations
// =============================================================================

/**
 * Get all pages in a document.
 * Returns pages in DomainPage shape with optional widgets.
 */
export async function getPages(
  ctx: ToolContext,
  docId: DocId | string,
  options: { includeWidgets?: boolean } = {}
): Promise<DomainPage[]> {
  const { includeWidgets = false } = options
  const docIdStr = typeof docId === 'string' ? docId : String(docId)

  const response = await ctx.client.post<SQLQueryResponse>(`/docs/${docIdStr}/sql`, {
    sql: `
      SELECT
        v.id as viewId,
        v.name,
        p.id as pageId,
        p.pagePos
      FROM _grist_Views v
      LEFT JOIN _grist_Pages p ON p.viewRef = v.id
      ORDER BY p.pagePos, v.id
    `,
    args: []
  })

  const pages: DomainPage[] = []

  for (const record of response.records) {
    const fields = extractFields(record)
    const page: DomainPage = {
      viewId: fields.viewId as number,
      docId: docIdStr,
      name: fields.name as string,
      pagePos: fields.pagePos as number | undefined,
      pageId: fields.pageId as number | undefined
    }

    if (includeWidgets) {
      page.widgets = await getWidgets(ctx, docIdStr, page.viewId)
    }

    pages.push(page)
  }

  return pages
}

/**
 * Get a single page by view ID or name.
 * Returns null if not found.
 */
export async function getPage(
  ctx: ToolContext,
  docId: DocId | string,
  pageRef: number | string,
  options: { includeWidgets?: boolean } = {}
): Promise<DomainPage | null> {
  const { includeWidgets = false } = options
  const docIdStr = typeof docId === 'string' ? docId : String(docId)

  const whereClause = typeof pageRef === 'number' ? 'v.id = ?' : 'v.name = ?'

  const response = await ctx.client.post<SQLQueryResponse>(`/docs/${docIdStr}/sql`, {
    sql: `
      SELECT
        v.id as viewId,
        v.name,
        p.id as pageId,
        p.pagePos
      FROM _grist_Views v
      LEFT JOIN _grist_Pages p ON p.viewRef = v.id
      WHERE ${whereClause}
      LIMIT 1
    `,
    args: [pageRef]
  })

  if (response.records.length === 0) {
    return null
  }

  const fields = extractFields(first(response.records, 'Page'))
  const page: DomainPage = {
    viewId: fields.viewId as number,
    docId: docIdStr,
    name: fields.name as string,
    pagePos: fields.pagePos as number | undefined,
    pageId: fields.pageId as number | undefined
  }

  if (includeWidgets) {
    page.widgets = await getWidgets(ctx, docIdStr, page.viewId)
  }

  return page
}

// =============================================================================
// Widget Read Operations
// =============================================================================

/**
 * Get all widgets on a page.
 * Returns widgets in DomainWidget shape.
 */
export async function getWidgets(
  ctx: ToolContext,
  docId: DocId | string,
  viewId: number
): Promise<DomainWidget[]> {
  const docIdStr = typeof docId === 'string' ? docId : String(docId)
  const docIdBranded = toDocId(docIdStr)

  // Use schema cache for widget data
  const sections = await ctx.schemaCache.getPageSections(docIdBranded, viewId)

  return sections.map((s) => sectionInfoToDomainWidget(viewId, s))
}

/**
 * Get a single widget by section ID.
 * Returns null if not found.
 */
export async function getWidget(
  ctx: ToolContext,
  docId: DocId | string,
  viewId: number,
  sectionId: number
): Promise<DomainWidget | null> {
  const docIdStr = typeof docId === 'string' ? docId : String(docId)
  const docIdBranded = toDocId(docIdStr)

  const section = await ctx.schemaCache.getSection(docIdBranded, viewId, sectionId)
  if (!section) {
    return null
  }

  return sectionInfoToDomainWidget(viewId, section)
}

// =============================================================================
// Page Write Operations with Verification
// =============================================================================

/** Rename a page. Returns the renamed page plus old name. */
export async function renamePage(
  ctx: ToolContext,
  docId: DocId | string,
  pageRef: number | string,
  newName: string
): Promise<RenamePageResult> {
  const docIdStr = typeof docId === 'string' ? docId : String(docId)

  const existingPage = await getPage(ctx, docIdStr, pageRef)
  if (!existingPage) {
    throw new Error(`Page "${pageRef}" not found`)
  }
  const oldName = existingPage.name

  await ctx.client.post<ApplyResponse>(
    `/docs/${docIdStr}/apply`,
    [['UpdateRecord', '_grist_Views', existingPage.viewId, { name: newName }]],
    {
      schema: ApplyResponseSchema,
      context: `Renaming page "${oldName}" to "${newName}"`
    }
  )

  const readPage = await getPage(ctx, docIdStr, existingPage.viewId)
  if (!readPage) {
    throw new Error(`Page not found after renamePage operation`)
  }
  return { entity: readPage, verified: true, oldName }
}

/** Delete a page. Optionally also drops the underlying tables. */
export async function deletePage(
  ctx: ToolContext,
  docId: DocId | string,
  pageRef: number | string,
  options: { deleteData?: boolean } = {}
): Promise<DeletePageResult> {
  const { deleteData = false } = options
  const docIdStr = typeof docId === 'string' ? docId : String(docId)

  const existingPage = await getPage(ctx, docIdStr, pageRef, { includeWidgets: deleteData })
  if (!existingPage) {
    throw new Error(`Page "${pageRef}" not found`)
  }

  const actions: Array<['BulkRemoveRecord', string, number[]] | ['RemoveTable', string]> = []
  if (existingPage.pageId) {
    actions.push(['BulkRemoveRecord', '_grist_Pages', [existingPage.pageId]])
  }
  if (deleteData && existingPage.widgets) {
    const tableIds = new Set(existingPage.widgets.map((w) => w.tableId))
    for (const tableId of tableIds) {
      actions.push(['RemoveTable', tableId])
    }
  }

  await ctx.client.post<ApplyResponse>(`/docs/${docIdStr}/apply`, actions, {
    schema: ApplyResponseSchema,
    context: `Deleting page "${existingPage.name}"`
  })

  return { viewId: existingPage.viewId, name: existingPage.name, deleted: true, verified: true }
}

// =============================================================================
// Widget Write Operations with Verification
// =============================================================================

/** Configure a widget's title and/or sort columns. */
export async function configureWidget(
  ctx: ToolContext,
  docId: DocId | string,
  viewId: number,
  sectionId: number,
  config: ConfigureWidgetInput
): Promise<ConfigureWidgetResult> {
  const docIdStr = typeof docId === 'string' ? docId : String(docId)

  const existingWidget = await getWidget(ctx, docIdStr, viewId, sectionId)
  if (!existingWidget) {
    throw new Error(`Widget ${sectionId} not found on page ${viewId}`)
  }

  const updates: Record<string, unknown> = {}
  if (config.title !== undefined) updates.title = config.title
  if (config.sortColRefs !== undefined) updates.sortColRefs = config.sortColRefs

  if (Object.keys(updates).length === 0) {
    return { entity: existingWidget, verified: true }
  }

  await ctx.client.post<ApplyResponse>(
    `/docs/${docIdStr}/apply`,
    [['UpdateRecord', '_grist_Views_section', sectionId, updates]],
    {
      schema: ApplyResponseSchema,
      context: `Configuring widget ${sectionId}`
    }
  )

  const readWidget = await getWidget(ctx, docIdStr, viewId, sectionId)
  if (!readWidget) {
    throw new Error(`Widget ${sectionId} not found after configureWidget operation`)
  }
  return { entity: readWidget, verified: true }
}

/** Link a widget to another widget. Returns the linked widget and its source. */
export async function linkWidget(
  ctx: ToolContext,
  docId: DocId | string,
  viewId: number,
  sectionId: number,
  link: LinkWidgetInput
): Promise<LinkWidgetResult> {
  const docIdStr = typeof docId === 'string' ? docId : String(docId)

  const existingWidget = await getWidget(ctx, docIdStr, viewId, sectionId)
  if (!existingWidget) {
    throw new Error(`Widget ${sectionId} not found on page ${viewId}`)
  }

  await ctx.client.post<ApplyResponse>(
    `/docs/${docIdStr}/apply`,
    [['UpdateRecord', '_grist_Views_section', sectionId, buildLinkUpdates(link)]],
    {
      schema: ApplyResponseSchema,
      context: `Linking widget ${sectionId}`
    }
  )

  const readWidget = await getWidget(ctx, docIdStr, viewId, sectionId)
  if (!readWidget) {
    throw new Error(`Widget ${sectionId} not found after linkWidget operation`)
  }

  let sourceWidget: DomainWidget | undefined
  if (link.linkSrcSectionRef) {
    sourceWidget = (await getWidget(ctx, docIdStr, viewId, link.linkSrcSectionRef)) ?? undefined
  }

  return { entity: readWidget, verified: true, sourceWidget }
}

/** Remove a widget from a page. */
export async function removeWidget(
  ctx: ToolContext,
  docId: DocId | string,
  viewId: number,
  sectionId: number
): Promise<RemoveWidgetResult> {
  const docIdStr = typeof docId === 'string' ? docId : String(docId)

  const existingWidget = await getWidget(ctx, docIdStr, viewId, sectionId)
  if (!existingWidget) {
    throw new Error(`Widget ${sectionId} not found on page ${viewId}`)
  }

  await ctx.client.post<ApplyResponse>(
    `/docs/${docIdStr}/apply`,
    [['BulkRemoveRecord', '_grist_Views_section', [sectionId]]],
    {
      schema: ApplyResponseSchema,
      context: `Removing widget ${sectionId}`
    }
  )

  return { sectionId, deleted: true, verified: true }
}

// =============================================================================
// Layout Operations with Verification
// =============================================================================

/** Create a page from a declarative layout. Returns the created page and section IDs. */
export async function createPage(
  ctx: ToolContext,
  docId: DocId | string,
  input: CreatePageWithLayoutInput
): Promise<CreatePageResult> {
  const docIdStr = typeof docId === 'string' ? docId : String(docId)

  const getTableRef = async (tableId: string): Promise<number> => {
    const tableResp = await ctx.client.post<SQLQueryResponse>(`/docs/${docIdStr}/sql`, {
      sql: 'SELECT id FROM _grist_Tables WHERE tableId = ?',
      args: [tableId]
    })
    if (tableResp.records.length === 0) {
      throw new Error(`Table "${tableId}" not found`)
    }
    const fields = extractFields(first(tableResp.records, `Table ${tableId}`))
    return fields.id as number
  }

  const result = await executeCreatePageService(
    ctx.client,
    docIdStr,
    input.name,
    input.layout as LayoutNode,
    getTableRef
  )

  const page = await getPage(ctx, docIdStr, result.viewId, { includeWidgets: true })
  if (!page) {
    throw new Error(`Page not found after createPage operation`)
  }
  return { entity: page, verified: true, sectionIds: result.sectionIds }
}

/** Update page layout. Returns the updated page with widget add/remove counts. */
export async function setLayout(
  ctx: ToolContext,
  docId: DocId | string,
  viewId: number,
  layout: unknown,
  removeWidgets: number[] = []
): Promise<SetLayoutResult> {
  const docIdStr = typeof docId === 'string' ? docId : String(docId)

  const getTableRef = async (tableId: string): Promise<number> => {
    const tableResp = await ctx.client.post<SQLQueryResponse>(`/docs/${docIdStr}/sql`, {
      sql: 'SELECT id FROM _grist_Tables WHERE tableId = ?',
      args: [tableId]
    })
    if (tableResp.records.length === 0) {
      throw new Error(`Table "${tableId}" not found`)
    }
    const fields = extractFields(first(tableResp.records, `Table ${tableId}`))
    return fields.id as number
  }

  const getExistingWidgets = async (): Promise<
    Map<number, { tableId: string; tableRef: number }>
  > => {
    const widgetsResp = await ctx.client.post<SQLQueryResponse>(`/docs/${docIdStr}/sql`, {
      sql: `
        SELECT vs.id, t.tableId, vs.tableRef
        FROM _grist_Views_section vs
        JOIN _grist_Tables t ON vs.tableRef = t.id
        WHERE vs.parentId = ?
      `,
      args: [viewId]
    })

    const widgets = new Map<number, { tableId: string; tableRef: number }>()
    for (const record of widgetsResp.records) {
      const fields = extractFields(record)
      widgets.set(fields.id as number, {
        tableId: fields.tableId as string,
        tableRef: fields.tableRef as number
      })
    }
    return widgets
  }

  const result = await executeSetLayoutService(
    ctx.client,
    docIdStr,
    viewId,
    layout as LayoutNode,
    removeWidgets,
    getTableRef,
    getExistingWidgets
  )

  const page = await getPage(ctx, docIdStr, viewId, { includeWidgets: true })
  if (!page) {
    throw new Error(`Page not found after setLayout operation`)
  }
  return {
    entity: page,
    verified: true,
    widgetsAdded: result.widgetsAdded,
    widgetsRemoved: result.widgetsRemoved
  }
}

/**
 * Get page layout in declarative format.
 *
 * @returns Layout and widget info
 */
export async function getLayout(
  ctx: ToolContext,
  docId: DocId | string,
  viewId: number
): Promise<GetLayoutResult> {
  const docIdStr = typeof docId === 'string' ? docId : String(docId)

  // Delegate to service
  const result = await executeGetLayoutService(ctx.client, docIdStr, viewId)

  // Get page info
  const page = await getPage(ctx, docIdStr, viewId, { includeWidgets: true })

  if (!page) {
    throw new Error(`Page ${viewId} not found`)
  }

  // Convert widget info to domain format
  const widgets: LayoutWidgetInfo[] = result.widgets.map((w) => ({
    section: w.section,
    table: w.table,
    widget: w.widget,
    title: w.title
  }))

  return { entity: page, layout: result.layout, widgets }
}

/** Reorder pages in navigation. Returns all pages sorted by their new position. */
export async function reorderPages(
  ctx: ToolContext,
  docId: DocId | string,
  pageNames: string[]
): Promise<ReorderPagesResult> {
  const docIdStr = typeof docId === 'string' ? docId : String(docId)

  const pageInfos: Array<{ name: string; pageId: number; viewId: number }> = []
  for (const name of pageNames) {
    const page = await getPage(ctx, docIdStr, name)
    if (!page) {
      throw new Error(`Page "${name}" not found`)
    }
    if (!page.pageId) {
      throw new Error(`Page "${name}" has no pageId`)
    }
    pageInfos.push({ name, pageId: page.pageId, viewId: page.viewId })
  }

  const actions: Array<['UpdateRecord', string, number, Record<string, unknown>]> = []
  for (let i = 0; i < pageInfos.length; i++) {
    const info = pageInfos[i]
    if (info) {
      actions.push(['UpdateRecord', '_grist_Pages', info.pageId, { pagePos: i + 1 }])
    }
  }

  await ctx.client.post<ApplyResponse>(`/docs/${docIdStr}/apply`, actions, {
    schema: ApplyResponseSchema,
    context: `Reordering ${pageNames.length} pages`
  })

  const pages = await getPages(ctx, docIdStr)
  const sortedPages = [...pages].sort((a, b) => (a.pagePos ?? 0) - (b.pagePos ?? 0))
  return { entities: sortedPages, count: sortedPages.length, verified: true, newOrder: pageNames }
}

// =============================================================================
// Helper Functions
// =============================================================================

/**
 * Convert SectionInfo from schema cache to DomainWidget shape.
 */
function sectionInfoToDomainWidget(viewId: number, section: SectionInfo): DomainWidget {
  return {
    sectionId: section.sectionId,
    viewId,
    tableId: section.tableId,
    widgetType: section.widgetType,
    title: section.title || undefined,
    linkSrcSectionRef: section.linkSrcSectionRef || undefined,
    linkSrcColRef: section.linkSrcColRef || undefined,
    linkTargetColRef: section.linkTargetColRef || undefined,
    summarySourceTable: section.summarySourceTable || undefined
  } satisfies DomainWidget
}
