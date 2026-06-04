import { GristError } from './GristError.js'

export type HttpMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'

export class ApiError extends GristError {
  public readonly retryAfter?: number

  constructor(
    public readonly statusCode: number,
    public readonly method: HttpMethod,
    public readonly path: string,
    message: string,
    context?: Record<string, unknown>
  ) {
    super(message, `API_ERROR_${statusCode}`, { ...context, statusCode, method, path })
    this.retryAfter = typeof context?.retryAfter === 'number' ? context.retryAfter : undefined
  }

  getRetryDelay(): number {
    return (this.retryAfter ?? 60) * 1000
  }

  toUserMessage(): string {
    const baseUrl = this.context?.baseUrl as string | undefined

    switch (this.statusCode) {
      case 400:
        return (
          `Bad request to ${this.method} ${this.path}\n\n` +
          `The request was malformed or contained invalid parameters.\n` +
          `Error: ${this.message}\n\n` +
          `Please check your input parameters and try again.`
        )

      case 401:
        return (
          `Authentication failed for ${this.method} ${this.path}\n\n` +
          `Your API key is invalid, expired, or missing.\n\n` +
          `Next steps:\n` +
          `1. Check that GRIST_API_KEY environment variable is set\n` +
          `2. Verify the API key is valid and not expired\n` +
          `3. Get a new API key from: ${baseUrl || 'your Grist instance'}/settings/keys`
        )

      case 403:
        return (
          `Permission denied for ${this.method} ${this.path}\n\n` +
          `Your API key lacks the required permissions for this operation.\n\n` +
          `Possible causes:\n` +
          `- API key doesn't have write permissions (for POST/PUT/DELETE)\n` +
          `- No access to the requested resource\n` +
          `- Resource belongs to a different organization\n\n` +
          `Try listing accessible documents first with grist_get_workspaces.`
        )

      case 404:
        return (
          `Resource not found: ${this.method} ${this.path}\n\n` +
          `The requested endpoint or resource doesn't exist.\n\n` +
          `This may indicate:\n` +
          `- Invalid resource ID\n` +
          `- Resource was deleted\n` +
          `- Incorrect API path\n\n` +
          `Use discovery tools to find available resources.`
        )

      case 429:
        return (
          `Rate limit exceeded for ${this.method} ${this.path}\n\n` +
          `The Grist server is limiting your requests.\n\n` +
          `Next steps:\n` +
          `1. Wait 60 seconds before retrying\n` +
          `2. Reduce request frequency\n` +
          `3. Consider batching operations if possible`
        )

      case 500:
      case 502:
      case 503:
      case 504:
        return (
          `Grist server error (${this.statusCode})\n\n` +
          `The server encountered an internal error: ${this.message}\n\n` +
          `This is a temporary server issue. Try again in a few moments.\n` +
          `If the problem persists, contact the Grist instance administrator.`
        )

      default:
        return (
          `Request failed: ${this.method} ${this.path}\n\n` +
          `Status: ${this.statusCode}\n` +
          `Error: ${this.message}\n\n` +
          `Please check your request and try again.`
        )
    }
  }

  isRetryable(): boolean {
    return [429, 502, 503, 504].includes(this.statusCode)
  }

  getSuggestions(): string[] {
    const suggestions: string[] = []

    switch (this.statusCode) {
      case 400:
        suggestions.push('Check parameter format matches the schema')
        if (this.path.includes('/records')) {
          suggestions.push('Verify record data matches column types')
        }
        break

      case 401:
        suggestions.push('Verify GRIST_API_KEY environment variable is set')
        suggestions.push('Check if API key has expired')
        suggestions.push('Generate a new API key from your Grist profile settings')
        break

      case 403:
        suggestions.push('Use grist_get_workspaces to verify access to the document')
        suggestions.push('Check that API key has write permissions for this operation')
        if (this.method !== 'GET') {
          suggestions.push('Request editor or owner access from the document owner')
        }
        break

      case 404:
        if (this.path.includes('/docs/')) {
          suggestions.push('Use grist_get_workspaces to find valid document IDs')
        }
        if (this.path.includes('/tables/')) {
          suggestions.push('Use grist_get_schema to list available tables')
        }
        if (this.path.includes('/records')) {
          suggestions.push(
            'Inspect the document with grist_get_schema to verify the table and its columns exist'
          )
        }
        suggestions.push('Resource may have been deleted - check with list operations')
        break

      case 429:
        suggestions.push('Wait 60 seconds before retrying')
        suggestions.push('Reduce request frequency')
        suggestions.push(
          'Use grist_apply_spec op:"update_where" to compose a server-side conditional update instead of many single-record calls'
        )
        break

      case 500:
      case 502:
      case 503:
      case 504:
        suggestions.push('Retry the request in a few seconds')
        suggestions.push('If persistent, check Grist server status')
        break

      default:
        suggestions.push('Review error message for details')
        suggestions.push('Review the request path and parameters against the tool input schema')
    }

    return suggestions
  }

  isClientError(): boolean {
    return this.statusCode >= 400 && this.statusCode < 500
  }

  isServerError(): boolean {
    return this.statusCode >= 500 && this.statusCode < 600
  }
}
