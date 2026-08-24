# AI MCP — MongoDB & FileSystem

A **LangGraph + LangChain** agent that orchestrates multiple MCP (Model Context Protocol) servers and internal tools to process data files, store results in MongoDB, and write analysis reports to disk — fully driven by natural language.

This is a reference project for connecting MCPs as LangChain tools inside a LangGraph pipeline.

---

## What It Does

When you send a question like:

> *"Here is a CSV file called sales.csv. What's the total revenue from this sales data?"*

The agent automatically:

1. **Extracts the intent** — separates the question from the raw file content
2. **Converts CSV → JSON** — using the internal `csv_to_json` tool
3. **Clears old MongoDB data** — drops existing user collections
4. **Inserts records into MongoDB** — via the MongoDB MCP server
5. **Runs an analytical query** — answers the original question
6. **Saves a report to disk** — writes a `.txt` file into `./reports/` via the Filesystem MCP server

---

## Architecture

### Graph Pipeline

```
START → intentParser → agent → END
                  ↓ (error)
                 END
```

| Node | File | Role |
|------|------|------|
| `intentParser` | [`src/graph/nodes/intentNode.ts`](src/graph/nodes/intentNode.ts) | Extracts intent, fileContent, fileName, and fileType from the raw question using a structured schema |
| `agent` | [`src/graph/nodes/agentNode.ts`](src/graph/nodes/agentNode.ts) | Receives extracted intent + file data, calls tools in sequence to process and persist the data |

The graph is defined in [`src/graph/graph.ts`](src/graph/graph.ts) and wired via [`src/graph/factory.ts`](src/graph/factory.ts).

### Graph State

Defined in [`src/graph/state.ts`](src/graph/state.ts):

```ts
{
  messages:    BaseMessage[]   // conversation history
  intent:      string          // what the user wants to do
  fileContent: string          // raw CSV / JSON content
  fileName:    string          // inferred file name
  error:       string          // set if intentParser fails
}
```

---

## Tools

To allow the LLM to access MCPs, they must be exposed as **LangChain tools**.

### 1. Tool Files (`src/tools/`)

Each tool lives in its own file and exports a config function:

#### MCP — MongoDB ([`src/tools/mongodbTool.ts`](src/tools/mongodbTool.ts))

Connects to the [MongoDB MCP Server](https://github.com/mongodb-js/mongodb-mcp-server) via `stdio`.  
Exposes database operations (insert, query, delete collections, etc.) directly to the LLM.

```ts
export const getMongoDBTool = () => ({
    "MongoDB": {
        transport: 'stdio',
        command: "npx",
        args: ["-y", "mongodb-mcp-server@latest"],
        env: {
            "MDB_MCP_CONNECTION_STRING": "mongodb://localhost:27017/dataprocessing"
        }
    }
})
```

#### MCP — Filesystem ([`src/tools/fsTool.ts`](src/tools/fsTool.ts))

Connects to `@modelcontextprotocol/server-filesystem` via `stdio`.  
Gives the LLM read/write access to the current working directory.

```ts
export const getFSTool = () => ({
    "filesystem": {
        transport: 'stdio',
        command: "npx",
        args: ["-y", "@modelcontextprotocol/server-filesystem", `${process.cwd()}`]
    }
})
```

#### Internal Tool — CSV to JSON ([`src/tools/csvToJSONTool.ts`](src/tools/csvToJSONTool.ts))

A native LangChain tool (not an MCP) built with `@langchain/core/tools`.
Converts a raw CSV string to a JSON array — runs in-process, no external server needed.

```ts
export function getCSVTOJSONTool() {
    return tool(
        async ({ csvText }) => {
            const result = await csvtojson().fromString(csvText)
            return JSON.stringify(result)
        },
        {
            name: 'csv_to_json',
            description: 'Convert CSV to JSON format',
            schema: z.object({ csvText: z.string() })
        }
    )
}
```

#### Internal Tool — Exchange Rate ([`src/tools/exchangeRateTool.ts`](src/tools/exchangeRateTool.ts))

Another native LangChain tool that **calls an external REST API** inside its handler.
This is the pattern to follow when you want the LLM to trigger an API call but don't have (or don't need) an MCP server for it.

Uses the free [Open Exchange Rates API](https://open.er-api.com) — no API key required.

```ts
export function getExchangeRateTool() {
    return tool(
        async ({ baseCurrency, targetCurrency }) => {
            const response = await fetch(`https://open.er-api.com/v6/latest/${baseCurrency}`)
            const data = await response.json()
            const rate = data.rates[targetCurrency.toUpperCase()]
            return JSON.stringify({ baseCurrency, targetCurrency, rate })
        },
        {
            name: 'get_exchange_rate',
            description: 'Fetches the current exchange rate between two currencies.',
            schema: z.object({
                baseCurrency: z.string().describe('Source currency code, e.g. "USD"'),
                targetCurrency: z.string().describe('Target currency code, e.g. "BRL"'),
            })
        }
    )
}
```

The LLM can call this whenever the user asks something like:
- *"What is the exchange rate from USD to BRL?"*
- *"Convert 150 EUR to JPY"*

> **When to use this pattern vs an MCP:**
> Use an **MCP server** when the external service already has one (MongoDB, Filesystem, etc.) or when you need a large set of operations from the same service.
> Use an **internal tool** (`@langchain/core/tools`) when you just need one or two specific API calls and setting up a full MCP server would be overkill.

### 2. MCP Service ([`src/services/mcpService.ts`](src/services/mcpService.ts))

Aggregates all tools/MCPs into a single list using `MultiServerMCPClient` from `@langchain/mcp-adapters`:

```ts
export const getMCPTools = async () => {
    const client = new MultiServerMCPClient({
        mcpServers: {
            ...getMongoDBTool(),
            ...getFSTool(),
        }
    })

    const mcpTools = await client.getTools()

    return [
          ...mcpTools,              // MongoDB + Filesystem MCP tools
          getCSVTOJSONTool(),       // internal tool — in-process library
          getExchangeRateTool(),    // internal tool — calls external REST API
      ]
  }
  ```

### 3. OpenRouter Service ([`src/services/openRouterService.ts`](src/services/openRouterService.ts))

Wraps `ChatOpenAI` pointed at [OpenRouter](https://openrouter.ai) and lazily loads tools on first use.

- When `schema` is provided → uses `providerStrategy` for structured output (no tools)
- When no schema → binds all MCP tools so the LLM can call them freely

Callbacks log each step:

```
🧠 LLM thinking...
🎯 Decided to call: csv_to_json
🔧 Tool called: csv_to_json → { csvText: "..." }
✅ Tool done:   csv_to_json → [{ ... }]
```

---

## Prompts

### Intent Node ([`src/prompts/v1/identifyIntent.ts`](src/prompts/v1/identifyIntent.ts))

Extracts structured data from the raw user message using a Zod schema:

| Field | Description |
|-------|-------------|
| `intent` | Clean description of what the user wants |
| `fileContent` | Raw CSV/JSON block from the message |
| `fileName` | Inferred file name (e.g. `sales`) |
| `fileType` | `csv`, `json`, or `unknown` |

### Agent Node ([`src/prompts/v1/agentNode.ts`](src/prompts/v1/agentNode.ts))

Instructs the agent to execute a fixed sequence of steps:

```
Step 0 → Delete all user collections in MongoDB
Step 1 → Convert CSV to JSON (if applicable)
Step 2 → Write JSON to disk (if export is requested)
Step 3 → Insert records into MongoDB
Step 4 → Query MongoDB to answer the intent
Step 5 → Save final report as .txt into ./reports/
```

---

## Infrastructure

### Docker ([`docker-compose.yaml`](docker-compose.yaml))

Spins up MongoDB and Mongo Express for local development:

```bash
npm run docker:infra:up     # start MongoDB + Mongo Express
npm run docker:infra:down   # stop containers
npm run docker:infra:logs   # tail logs
npm run docker:infra:cleanup # full reset (removes volumes)
```

| Service | URL |
|---------|-----|
| MongoDB | `mongodb://localhost:27017` |
| Mongo Express | `http://localhost:8081` (user: `igorromero` / pass: `abc123`) |

---

## Running the Project

### Prerequisites

- Node.js >= 24.10.0
- Docker (for MongoDB)
- An [OpenRouter](https://openrouter.ai) API key
- A [LangSmith](https://smith.langchain.com) API key (optional, for tracing)

### Setup

```bash
# 1. Install dependencies
npm install

# 2. Copy and fill environment variables
cp .env.example .env

# 3. Start MongoDB
npm run docker:infra:up
```

### Environment Variables (`.env`)

```env
OPENROUTER_API_KEY=your-openrouter-api-key-here

# Optional: LangSmith tracing
LANGSMITH_API_KEY=your-langsmith-api-key-here
LANGCHAIN_TRACING_V2=true
LANGCHAIN_PROJECT=01-multiple-mcp-tools-template
```

### Run

```bash
# Development (with file watcher + inspector)
npm run dev

# Production
npm start
```

The server starts on `http://localhost:3000`.  
On startup, `src/index.ts` automatically sends a test question to `/chat` using `./data/sales-complete.csv`.

### LangGraph Studio

This project also supports [LangGraph Studio](https://github.com/langchain-ai/langgraph-studio) for visual graph inspection:

```bash
npm run langgraph:serve
```

The graph is registered in [`langgraph.json`](langgraph.json) under the key `multiple_mcp_tools`.

---

## Project Structure

```
src/
├── index.ts                    # Entry point — starts server + sends test question
├── server.ts                   # Fastify server with POST /chat route
├── config.ts                   # OpenRouter model configuration
│
├── graph/
│   ├── factory.ts              # Instantiates OpenRouterService + compiles graph
│   ├── graph.ts                # Graph definition (nodes + edges)
│   ├── state.ts                # Zod schema for graph state
│   └── nodes/
│       ├── intentNode.ts       # Node 1: extract intent from user message
│       └── agentNode.ts        # Node 2: execute data pipeline with tools
│
├── prompts/v1/
│   ├── identifyIntent.ts       # System prompt + Zod schema for intent extraction
│   └── agentNode.ts            # System + user prompt for the data agent
│
├── services/
│   ├── mcpService.ts           # Aggregates all MCP + internal tools
│   └── openRouterService.ts    # LLM client with tool binding + callbacks
│
└── tools/
    ├── mongodbTool.ts          # MongoDB MCP server config
    ├── fsTool.ts               # Filesystem MCP server config
    └── csvToJSONTool.ts        # Internal LangChain tool (CSV → JSON)

data/
├── sales.csv                   # Sample sales data (small)
└── sales-complete.csv          # Sample sales data (full)

reports/                        # Agent writes .txt reports here
docker-compose.yaml             # MongoDB + Mongo Express
langgraph.json                  # LangGraph Studio entry point
```

---

## Key Dependencies

| Package | Purpose |
|---------|---------|
| `@langchain/langgraph` | Graph orchestration (nodes, edges, state) |
| `@langchain/core` | Base LangChain primitives (messages, tools) |
| `@langchain/openai` | `ChatOpenAI` client |
| `@langchain/mcp-adapters` | `MultiServerMCPClient` — bridges MCP servers as LangChain tools |
| `langchain` | `createAgent`, `providerStrategy` |
| `fastify` | HTTP server for the `/chat` endpoint |
| `csvtojson` | CSV parsing inside the internal tool |
