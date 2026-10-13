"""
MCP Tools Server - Exposes standardized tool/function calling interface
Implements Model Context Protocol resource patterns
"""
import json
import os
import asyncio
from datetime import datetime
from typing import Optional, List, Dict, Any
import httpx
from starlette.applications import Starlette
from starlette.responses import JSONResponse
from starlette.routing import Route

OLLAMA_BASE_URL = os.getenv("OLLAMA_BASE_URL", "http://localhost:11434")


# Tool registry - standardized MCP-style tools
TOOLS_REGISTRY = {
    "code_analysis": {
        "name": "analyze_code",
        "description": "Analyze code for issues, complexity, and improvements",
        "input_schema": {
            "type": "object",
            "properties": {
                "code": {"type": "string", "description": "Code to analyze"},
                "language": {"type": "string", "description": "Programming language"},
                "focus": {"type": "string", "description": "What to focus on (security, performance, readability)"}
            },
            "required": ["code"]
        }
    },
    "code_generation": {
        "name": "generate_code",
        "description": "Generate code from specifications",
        "input_schema": {
            "type": "object",
            "properties": {
                "spec": {"type": "string", "description": "Code specification"},
                "language": {"type": "string", "description": "Target language"},
                "framework": {"type": "string", "description": "Framework/library"}
            },
            "required": ["spec", "language"]
        }
    },
    "query": {
        "name": "query_knowledge",
        "description": "Query knowledge base and reasoning",
        "input_schema": {
            "type": "object",
            "properties": {
                "query": {"type": "string", "description": "Query to answer"},
                "context": {"type": "string", "description": "Additional context"},
                "depth": {"type": "string", "enum": ["brief", "detailed", "comprehensive"]}
            },
            "required": ["query"]
        }
    },
    "reasoning": {
        "name": "reason_through",
        "description": "Structured reasoning through a problem",
        "input_schema": {
            "type": "object",
            "properties": {
                "problem": {"type": "string", "description": "Problem to solve"},
                "constraints": {"type": "string", "description": "Constraints"},
                "format": {"type": "string", "enum": ["steps", "tree", "summary"]}
            },
            "required": ["problem"]
        }
    }
}


async def health(request):
    """Health check."""
    return JSONResponse({"status": "ok", "service": "mcp-tools"})


async def get_tools(request):
    """List all available tools."""
    return JSONResponse({
        "tools": list(TOOLS_REGISTRY.values()),
        "count": len(TOOLS_REGISTRY),
        "protocol": "MCP-compatible"
    })


async def execute_tool(request):
    """Execute a registered tool."""
    data = await request.json()
    tool_name = data.get("tool")
    params = data.get("params", {})
    
    tool = next(
        (t for t in TOOLS_REGISTRY.values() if t["name"] == tool_name),
        None
    )
    
    if not tool:
        return JSONResponse(
            {"error": f"Tool '{tool_name}' not found"},
            status_code=404
        )
    
    # Execute tool with Ollama backend
    async with httpx.AsyncClient(timeout=120) as client:
        prompt = f"""Execute this tool call:

Tool: {tool_name}
Description: {tool['description']}
Parameters: {json.dumps(params)}

Provide a comprehensive result addressing all parameters."""
        
        try:
            resp = await client.post(
                f"{OLLAMA_BASE_URL}/api/chat",
                json={
                    "model": "gemma2:2b",
                    "messages": [
                        {"role": "system", "content": "You are a precise tool executor. Respond with valid JSON when requested."},
                        {"role": "user", "content": prompt}
                    ],
                    "stream": False,
                    "temperature": 0.3
                }
            )
            
            if resp.status_code == 200:
                result = resp.json().get("message", {}).get("content", "")
                return JSONResponse({
                    "tool": tool_name,
                    "status": "success",
                    "result": result,
                    "timestamp": datetime.utcnow().isoformat()
                })
            else:
                return JSONResponse(
                    {"error": f"Model error: {resp.text}"},
                    status_code=500
                )
        except Exception as e:
            return JSONResponse(
                {"error": str(e)},
                status_code=500
            )


async def batch_execute(request):
    """Execute multiple tools in sequence."""
    data = await request.json()
    tools_batch = data.get("tools", [])
    
    results = []
    for tool_call in tools_batch:
        # Simulate tool execution
        tool_name = tool_call.get("tool")
        params = tool_call.get("params", {})
        
        async with httpx.AsyncClient(timeout=120) as client:
            try:
                resp = await client.post(
                    f"{OLLAMA_BASE_URL}/api/chat",
                    json={
                        "model": "gemma2:2b",
                        "messages": [
                            {"role": "user", "content": f"Execute: {tool_name} with {json.dumps(params)}"}
                        ],
                        "stream": False
                    }
                )
                
                result = resp.json().get("message", {}).get("content", "") if resp.status_code == 200 else "Error"
                results.append({
                    "tool": tool_name,
                    "status": "success" if resp.status_code == 200 else "failed",
                    "result": result
                })
            except Exception as e:
                results.append({
                    "tool": tool_name,
                    "status": "error",
                    "error": str(e)
                })
    
    return JSONResponse({
        "batch_results": results,
        "total": len(tools_batch),
        "successful": sum(1 for r in results if r.get("status") == "success")
    })


# Routes
routes = [
    Route("/health", health),
    Route("/tools", get_tools),
    Route("/tools/execute", execute_tool, methods=["POST"]),
    Route("/tools/batch", batch_execute, methods=["POST"]),
]

app = Starlette(routes=routes)

if __name__ == "__main__":
    import uvicorn
    port = int(os.getenv("MCP_TOOLS_PORT", 8002))
    host = os.getenv("MCP_TOOLS_HOST", "0.0.0.0")
    uvicorn.run(app, host=host, port=port, log_level="info")
