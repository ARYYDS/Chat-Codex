'use strict';
const readline = require('readline');
const util = require('util');
const { TOOLS, handleToolCall } = require('./tools');
const { RESOURCES, handleResourceRead } = require('./resources');

class McpServer {
    constructor() {
        this.rl = null;
    }

    start() {
        // Redirect all console output to stderr so stdout carries strictly JSON-RPC 2.0 frames
        const logToStderr = (...args) => {
            process.stderr.write(util.format(...args) + '\n');
        };
        console.log = logToStderr;
        console.info = logToStderr;
        console.warn = logToStderr;
        console.debug = logToStderr;

        // Never pass output: process.stdout to readline on stdio MCP transports
        this.rl = readline.createInterface({
            input: process.stdin,
            terminal: false
        });

        this.rl.on('line', async (line) => {
            if (!line.trim()) return;
            let request;
            try {
                request = JSON.parse(line);
            } catch (err) {
                const errorResp = {
                    jsonrpc: '2.0',
                    id: null,
                    error: {
                        code: -32700,
                        message: `Parse error: ${err.message}`
                    }
                };
                process.stdout.write(JSON.stringify(errorResp) + '\n');
                return;
            }

            try {
                const response = await this.handleMessage(request);
                if (response) {
                    process.stdout.write(JSON.stringify(response) + '\n');
                }
            } catch (err) {
                if (request && Object.prototype.hasOwnProperty.call(request, 'id') && request.id !== undefined) {
                    const internalResp = {
                        jsonrpc: '2.0',
                        id: request.id,
                        error: {
                            code: -32603,
                            message: `Internal error: ${err.message}`
                        }
                    };
                    process.stdout.write(JSON.stringify(internalResp) + '\n');
                } else {
                    process.stderr.write(`[MCP Server] Unhandled notification error: ${err.message}\n`);
                }
            }
        });

        process.stderr.write('[MCP Server] WebChat-Assistant MCP running via stdio JSON-RPC 2.0\n');
    }

    async handleMessage(req) {
        if (!req || typeof req !== 'object') {
            return {
                jsonrpc: '2.0',
                id: null,
                error: { code: -32600, message: 'Invalid Request' }
            };
        }

        const { id, method, params } = req;

        // Notifications without `id` MUST be ignored silently (no response / no -32601)
        if (!Object.prototype.hasOwnProperty.call(req, 'id') || id === undefined) {
            return null;
        }

        try {
            switch (method) {
                case 'initialize':
                    return {
                        jsonrpc: '2.0',
                        id,
                        result: {
                            protocolVersion: '2024-11-05',
                            capabilities: {
                                tools: {},
                                resources: {}
                            },
                            serverInfo: {
                                name: 'webchat-assistant',
                                version: '1.0.0'
                            }
                        }
                    };

                case 'ping':
                    return { jsonrpc: '2.0', id, result: {} };

                case 'tools/list':
                    return {
                        jsonrpc: '2.0',
                        id,
                        result: { tools: TOOLS }
                    };

                case 'tools/call': {
                    const { name, arguments: args } = params || {};
                    const result = await handleToolCall(name, args || {});
                    return {
                        jsonrpc: '2.0',
                        id,
                        result: {
                            content: [
                                {
                                    type: 'text',
                                    text: typeof result === 'string' ? result : JSON.stringify(result, null, 2)
                                }
                            ]
                        }
                    };
                }

                case 'resources/list':
                    return {
                        jsonrpc: '2.0',
                        id,
                        result: { resources: RESOURCES }
                    };

                case 'resources/read': {
                    const { uri } = params || {};
                    const resource = await handleResourceRead(uri);
                    return {
                        jsonrpc: '2.0',
                        id,
                        result: {
                            contents: [
                                {
                                    uri: resource.uri,
                                    mimeType: resource.mimeType,
                                    text: resource.text
                                }
                            ]
                        }
                    };
                }

                default:
                    return {
                        jsonrpc: '2.0',
                        id,
                        error: {
                            code: -32601,
                            message: `Method not found: ${method}`
                        }
                    };
            }
        } catch (err) {
            return {
                jsonrpc: '2.0',
                id,
                error: {
                    code: -32603,
                    message: err.message
                }
            };
        }
    }
}

function startServer() {
    const server = new McpServer();
    server.start();
}

module.exports = { McpServer, startServer };
