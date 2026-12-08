import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import type { ToolContext } from './tools-common.js'

/** Message and chat action tools (react, edit, delete, forward, polls, ...) register here. Empty until they land. */
export function registerActionTools(_server: McpServer, _ctx: ToolContext): void {}
