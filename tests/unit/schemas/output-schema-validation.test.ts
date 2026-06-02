/**
 * Output Schema Validation Tests
 *
 * Validates that the shared tool output schemas match the structure returned by
 * their tools. Pure unit tests with mock fixtures (no Docker).
 */

import { describe, expect, it } from 'vitest'
import {
  CreateDocumentOutputSchema,
  GetWorkspacesOutputSchema
} from '../../../src/schemas/output-schemas.js'
import {
  CreateDocumentFixtures,
  GetWorkspacesFixtures
} from '../../fixtures/output-schema-fixtures.js'

describe('Output Schema Validation', () => {
  describe('GetWorkspacesOutputSchema', () => {
    it('should validate minimal response', () => {
      expect(GetWorkspacesOutputSchema.safeParse(GetWorkspacesFixtures.minimal).success).toBe(true)
    })

    it('should validate response with workspaces', () => {
      expect(
        GetWorkspacesOutputSchema.safeParse(GetWorkspacesFixtures.withWorkspaces).success
      ).toBe(true)
    })

    it('should reject missing required fields', () => {
      expect(GetWorkspacesOutputSchema.safeParse({ items: [] }).success).toBe(false)
    })
  })

  describe('CreateDocumentOutputSchema', () => {
    it('should validate basic response', () => {
      expect(CreateDocumentOutputSchema.safeParse(CreateDocumentFixtures.basic).success).toBe(true)
    })

    it('should validate forked document response', () => {
      expect(CreateDocumentOutputSchema.safeParse(CreateDocumentFixtures.forked).success).toBe(true)
    })
  })

  describe('Pagination Fields', () => {
    it('should require all pagination fields in paginated responses', () => {
      const missingPagination = { items: [], total: 0 }
      expect(GetWorkspacesOutputSchema.safeParse(missingPagination).success).toBe(false)
    })

    it('should allow null for nextOffset when hasMore is false', () => {
      const withNullNextOffset = {
        ...GetWorkspacesFixtures.minimal,
        hasMore: false,
        nextOffset: null
      }
      expect(GetWorkspacesOutputSchema.safeParse(withNullNextOffset).success).toBe(true)
    })
  })

  describe('Success Literal', () => {
    it('should require success: true literal for mutation responses', () => {
      const withFalseSuccess = { ...CreateDocumentFixtures.basic, success: false }
      expect(CreateDocumentOutputSchema.safeParse(withFalseSuccess).success).toBe(false)

      const withStringSuccess = { ...CreateDocumentFixtures.basic, success: 'true' }
      expect(CreateDocumentOutputSchema.safeParse(withStringSuccess).success).toBe(false)
    })
  })
})
