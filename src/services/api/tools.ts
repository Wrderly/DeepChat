import type { AnthropicTool } from './types.js'

const webSearchTool: AnthropicTool = {
  name: 'web_search',
  description:
    'Search the public web for current information. Use it when the answer depends on recent events, prices, versions, releases, or facts you are not sure about. Returns a ranked list of web pages with titles, URLs and summaries.',
  input_schema: {
    type: 'object',
    properties: {
      query: {
        type: 'string',
        description: 'Search query in natural language, at most 128 characters.',
      },
      count: {
        type: 'integer',
        description: 'Number of results to return, from 1 to 10. Defaults to 5.',
        minimum: 1,
        maximum: 10,
      },
    },
    required: ['query'],
  },
}

const readUrlTool: AnthropicTool = {
  name: 'read_url',
  description:
    'Fetch a public web page and read its full content as Markdown. Use it after a search when a specific page needs to be read in detail.',
  input_schema: {
    type: 'object',
    properties: {
      url: {
        type: 'string',
        description: 'Absolute HTTP or HTTPS URL of the page to read.',
      },
    },
    required: ['url'],
  },
}

const CLIENT_TOOLS: AnthropicTool[] = [webSearchTool, readUrlTool]

/** Anthropic Messages 协议的工具声明 */
export const toAnthropicTools = (): AnthropicTool[] => CLIENT_TOOLS

/** OpenAI Chat Completions 协议的工具声明 */
export const toOpenAITools = () =>
  CLIENT_TOOLS.map((tool) => ({
    type: 'function' as const,
    function: {
      name: tool.name,
      description: tool.description,
      parameters: tool.input_schema,
    },
  }))
