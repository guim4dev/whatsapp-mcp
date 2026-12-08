import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import type { ToolContext } from './tools-common.js'

/** Media tools (get_media, send_media) register here. Empty until those tools land. */
export function registerMediaTools(_server: McpServer, _ctx: ToolContext): void {}
