import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
function response(id, result) {
    process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id, result })}\n`);
}
function error(id, code, message) {
    process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id, error: { code, message } })}\n`);
}
export function packageVersion() {
    const packagePath = resolve(dirname(fileURLToPath(import.meta.url)), "../../package.json");
    const value = JSON.parse(readFileSync(packagePath, "utf8"));
    const manifest = value && typeof value === "object" && !Array.isArray(value)
        ? value
        : undefined;
    if (!manifest || typeof manifest.version !== "string") {
        throw new Error("package version is unavailable");
    }
    return manifest.version;
}
function matchesSchema(value, schema) {
    if (Array.isArray(schema.anyOf)) {
        return schema.anyOf.some((item) => {
            return item !== null && typeof item === "object" && !Array.isArray(item)
                && matchesSchema(value, item);
        });
    }
    if (schema.type === "null" && value !== null)
        return false;
    if (schema.type === "string" && typeof value !== "string")
        return false;
    if (schema.type === "array" && !Array.isArray(value))
        return false;
    if (schema.type === "integer") {
        if (typeof value === "string")
            return /^-?\d+$/u.test(value);
        if (!Number.isInteger(value))
            return false;
    }
    if (schema.items !== undefined) {
        if (Array.isArray(schema.items) || schema.items === null || typeof schema.items !== "object")
            return false;
        if (schema.type === "array" && Array.isArray(value)
            && !value.every((item) => matchesSchema(item, schema.items)))
            return false;
    }
    if (Array.isArray(schema.enum) && !schema.enum.includes(value))
        return false;
    return true;
}
function normalizeArguments(argumentsValue, schema) {
    const properties = schema.properties;
    if (!properties)
        return argumentsValue;
    return Object.fromEntries(Object.entries(argumentsValue).map(([key, value]) => {
        return [key, properties[key]?.type === "integer" && typeof value === "string" ? Number(value) : value];
    }));
}
function validationMessage(tool, argumentsValue) {
    const schema = tool.inputSchema;
    const required = Array.isArray(schema.required)
        ? schema.required.filter((item) => typeof item === "string")
        : [];
    const properties = schema.properties && typeof schema.properties === "object"
        ? schema.properties
        : {};
    const errors = [];
    for (const key of required)
        if (!(key in argumentsValue))
            errors.push(key);
    for (const [key, property] of Object.entries(properties)) {
        const value = argumentsValue[key];
        if (value === undefined)
            continue;
        if (!matchesSchema(value, property))
            errors.push(key);
    }
    if (!errors.length)
        return undefined;
    return `${errors.length} validation error${errors.length === 1 ? "" : "s"} for ${tool.name}Arguments`;
}
function callTool(tool, argumentsValue) {
    const validation = validationMessage(tool, argumentsValue);
    if (validation)
        return { content: [{ type: "text", text: `Error executing tool ${tool.name}: ${validation}` }],
            isError: true };
    try {
        const value = tool.execute(normalizeArguments(argumentsValue, tool.inputSchema));
        return { content: [{ type: "text", text: JSON.stringify(value, null, 2) }], structuredContent: value,
            isError: false };
    }
    catch (caught) {
        const message = caught instanceof Error ? caught.message : String(caught);
        return { content: [{ type: "text", text: `Error executing tool ${tool.name}: ${message}` }], isError: true };
    }
}
export async function runMcp(server, version) {
    const tools = new Map(server.tools.map((tool) => [tool.name, tool]));
    const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
    for await (const line of input) {
        let message;
        try {
            const parsed = JSON.parse(line);
            if (!parsed || Array.isArray(parsed) || typeof parsed !== "object")
                continue;
            message = parsed;
        }
        catch {
            continue;
        }
        if (!("id" in message))
            continue;
        const id = message.id;
        const params = message.params && typeof message.params === "object" && !Array.isArray(message.params)
            ? message.params
            : {};
        switch (message.method) {
            case "initialize": {
                const requested = params.protocolVersion;
                const protocolVersion = requested === "2024-11-05" || requested === "2025-03-26"
                    || requested === "2025-06-18" || requested === "2025-11-25"
                    ? requested
                    : "2025-11-25";
                response(id, {
                    protocolVersion,
                    capabilities: {
                        experimental: {},
                        prompts: { listChanged: false },
                        resources: { listChanged: false, subscribe: false },
                        tools: { listChanged: false },
                    },
                    serverInfo: { name: server.name, version },
                    instructions: server.instructions,
                });
                break;
            }
            case "ping":
                response(id, {});
                break;
            case "resources/list":
                response(id, { resources: [] });
                break;
            case "resources/templates/list":
                response(id, { resourceTemplates: [] });
                break;
            case "prompts/list":
                response(id, { prompts: [] });
                break;
            case "tools/list":
                response(id, { tools: server.tools.map(({ execute, ...tool }) => tool) });
                break;
            case "tools/call": {
                const name = params.name;
                const tool = typeof name === "string" ? tools.get(name) : undefined;
                if (!tool) {
                    response(id, {
                        content: [{ type: "text", text: `Unknown tool: ${String(name)}` }],
                        isError: true,
                    });
                }
                else {
                    const argumentsValue = params.arguments;
                    const argumentsRecord = argumentsValue
                        && typeof argumentsValue === "object"
                        && !Array.isArray(argumentsValue)
                        ? argumentsValue
                        : {};
                    response(id, callTool(tool, argumentsRecord));
                }
                break;
            }
            default: error(id, -32601, "Method not found");
        }
    }
}
