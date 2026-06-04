/**
 * Constants for the Grist MCP Server
 * Using const assertions for literal types and type safety
 */

// ============================================================================
// Strict Mode Configuration (for debugging Claude Desktop crashes)
// ============================================================================

/**
 * Enable strict mode for aggressive response size limits.
 * Set GRIST_MCP_STRICT_MODE=true when debugging context overflow issues.
 */
export const STRICT_MODE = process.env.GRIST_MCP_STRICT_MODE === 'true'

// ============================================================================
// Response Size Limits (with const assertions for literal types)
// ============================================================================

/**
 * Maximum response size
 * - Normal mode: ~6,000 tokens at 4 chars/token (25KB)
 * - Strict mode: ~2,500 tokens at 4 chars/token (10KB)
 */
export const CHARACTER_LIMIT = STRICT_MODE ? 10_000 : 25_000

/**
 * Maximum error message size to prevent client crashes
 */
export const MAX_ERROR_LENGTH = 1000

// ============================================================================
// Pagination Defaults
// ============================================================================

export const DEFAULT_LIMIT = 100
export const DEFAULT_OFFSET = 0

// ============================================================================
// API Defaults
// ============================================================================

export const DEFAULT_BASE_URL = 'https://docs.getgrist.com'
export const API_TIMEOUT = 30000 // 30 seconds

/**
 * Client identification header sent with all Grist API requests.
 * Helps with debugging and allows Grist to track MCP usage.
 * Version is manually updated on releases.
 */
export const CLIENT_IDENTIFIER = 'grist-mcp-server/1.0'
