/**
 * Consolidated style schemas.
 *
 * Single source of truth for styling properties used across:
 * - Column definitions (column-types.ts)
 * - Widget options (widget-options.ts)
 * - Conditional formatting rules (conditional-rules.ts)
 */

import { z } from 'zod'
import { HexColorSchema } from './common.js'

// =============================================================================
// Base Style Properties (shared across all style schemas)
// =============================================================================

/**
 * Cell text and fill styling properties.
 * Used by: column styles, rule styles, widget options.
 * Uses strictObject to reject unknown properties.
 */
const CellStyleBaseSchema = z.strictObject({
  textColor: HexColorSchema,
  fillColor: HexColorSchema,
  fontBold: z.boolean(),
  fontItalic: z.boolean(),
  fontUnderline: z.boolean(),
  fontStrikethrough: z.boolean()
})

/**
 * Header-specific styling properties.
 * Only applicable to column headers, not rules.
 * Exported for use in widget-options.ts.
 * Uses strictObject to reject unknown properties.
 */
const HeaderStyleBaseSchema = z.strictObject({
  headerTextColor: HexColorSchema,
  headerFillColor: HexColorSchema,
  headerFontBold: z.boolean(),
  headerFontItalic: z.boolean(),
  headerFontUnderline: z.boolean(),
  headerFontStrikethrough: z.boolean()
})

// =============================================================================
// Exported Style Schemas
// =============================================================================

/**
 * Widget options style properties.
 * Used within widgetOptions for text/choice columns.
 */
export const WidgetStyleSchema = CellStyleBaseSchema.partial()

/**
 * Header styling schema (partial).
 * Used by widget options that need header styling.
 */
export const HeaderStyleSchema = HeaderStyleBaseSchema.partial()

// Note: Registration happens in registry.ts to avoid duplicates
// column-types.ts extends ColumnStyleSchema with rulesOptions, so that version gets registered
