import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { SSEServerTransport } from "@modelcontextprotocol/sdk/server/sse.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import express from "express";
import { PaperlessAPI } from "./api/PaperlessAPI";
import { registerCorrespondentTools } from "./tools/correspondents";
import { registerDocumentTools } from "./tools/documents";
import { registerDocumentTypeTools } from "./tools/documentTypes";
import { registerTagTools } from "./tools/tags";

// Simple CLI argument parsing
const args = process.argv.slice(2);
const useHttp = args.includes("--http");
let port = 3000;
const portIndex = args.indexOf("--port");
if (portIndex !== -1 && args[portIndex + 1]) {
  const parsed = parseInt(args[portIndex + 1], 10);
  if (!isNaN(parsed)) port = parsed;
}

async function main() {
  let baseUrl: string | undefined;
  let token: string | undefined;

  if (useHttp) {
    baseUrl = process.env.PAPERLESS_URL;
    if (!baseUrl) {
      console.error(
        "When using --http, PAPERLESS_URL environment variable must be set."
      );
      console.error(
        "Note: API tokens are provided per-request via Authorization header."
      );
      process.exit(1);
    }
    // Token will be provided per-request via Authorization header
  } else {
    baseUrl = args[0];
    token = args[1];
    if (!baseUrl || !token) {
      console.error(
        "Usage: paperless-mcp <baseUrl> <token> [--http] [--port <port>]"
      );
      console.error(
        "Example: paperless-mcp http://localhost:8000 your-api-token --http --port 3000"
      );
      console.error(
        "When using --http, PAPERLESS_URL and API_KEY environment variables must be set."
      );
      process.exit(1);
    }
  }

  // Initialize server once
  const server = new McpServer({ name: "paperless-ngx", version: "1.0.0" });

  // In stdio mode, create API instance with token from command line
  // In HTTP mode, API instances are created per-request with client's token
  let api: PaperlessAPI | undefined;
  let currentApiInstance: PaperlessAPI | undefined;

  if (!useHttp) {
    api = new PaperlessAPI(baseUrl!, token!);
  } else {
    // In HTTP mode, create a Proxy that dynamically resolves to current request's API
    api = new Proxy({} as PaperlessAPI, {
      get(target, prop) {
        if (!currentApiInstance) {
          throw new Error(
            "Authorization required. Please provide Paperless API token via Authorization header."
          );
        }
        const value = (currentApiInstance as any)[prop];
        if (typeof value === "function") {
          return value.bind(currentApiInstance);
        }
        return value;
      },
    });
  }

  registerDocumentTools(server, api);
  registerTagTools(server, api);
  registerCorrespondentTools(server, api);
  registerDocumentTypeTools(server, api);

  if (useHttp) {
    const app = express();
    app.use(express.json());

    // Store transports for SSE sessions
    const sseTransports: Record<string, SSEServerTransport> = {};

    app.post("/mcp", async (req, res) => {
      try {
        // Extract Authorization header for per-request authentication
        const authHeader = req.headers["authorization"];

        if (!authHeader) {
          res.status(401).json({
            jsonrpc: "2.0",
            error: {
              code: -32001,
              message:
                "Authorization header required. Please provide your Paperless API token via 'Authorization: Bearer <token>' or 'Authorization: Token <token>'.",
            },
            id: null,
          });
          return;
        }

        // Parse token from header (support "Bearer <token>", "Token <token>", or raw token)
        let token: string;
        if (authHeader.startsWith("Bearer ")) {
          token = authHeader.substring(7);
        } else if (authHeader.startsWith("Token ")) {
          token = authHeader.substring(6);
        } else {
          token = authHeader;
        }

        // Create per-request API instance with client's token
        currentApiInstance = new PaperlessAPI(baseUrl!, token);

        const transport = new StreamableHTTPServerTransport({
          sessionIdGenerator: undefined,
        });

        res.on("close", () => {
          currentApiInstance = undefined;
          transport.close();
        });

        await server.connect(transport);
        await transport.handleRequest(req, res, req.body);
      } catch (error) {
        console.error("Error handling MCP request:", error);
        if (!res.headersSent) {
          res.status(500).json({
            jsonrpc: "2.0",
            error: {
              code: -32603,
              message: "Internal server error",
            },
            id: null,
          });
        }
      }
    });

    app.get("/mcp", async (req, res) => {
      res.writeHead(405).end(
        JSON.stringify({
          jsonrpc: "2.0",
          error: {
            code: -32000,
            message: "Method not allowed.",
          },
          id: null,
        })
      );
    });

    app.delete("/mcp", async (req, res) => {
      res.writeHead(405).end(
        JSON.stringify({
          jsonrpc: "2.0",
          error: {
            code: -32000,
            message: "Method not allowed.",
          },
          id: null,
        })
      );
    });

    app.get("/sse", async (req, res) => {
      console.log("SSE request received");
      try {
        const transport = new SSEServerTransport("/messages", res);
        sseTransports[transport.sessionId] = transport;
        res.on("close", () => {
          delete sseTransports[transport.sessionId];
          transport.close();
        });
        await server.connect(transport);
      } catch (error) {
        console.error("Error handling SSE request:", error);
        if (!res.headersSent) {
          res.status(500).json({
            jsonrpc: "2.0",
            error: {
              code: -32603,
              message: "Internal server error",
            },
            id: null,
          });
        }
      }
    });

    app.post("/messages", async (req, res) => {
      const sessionId = req.query.sessionId as string;
      const transport = sseTransports[sessionId];
      if (transport) {
        await transport.handlePostMessage(req, res, req.body);
      } else {
        res.status(400).send("No transport found for sessionId");
      }
    });

    app.listen(port, () => {
      console.log(
        `MCP Stateless Streamable HTTP Server listening on port ${port}`
      );
    });
  } else {
    // stdio mode: use command-line provided token
    const transport = new StdioServerTransport();
    await server.connect(transport);
  }
}

main().catch((e) => console.error(e.message));
