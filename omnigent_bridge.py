"""
OmniAgent/Claude Bridge - Integrates MCP stack with Claude API and OmniAgent
Provides OpenAI-compatible and MCP-native interfaces
"""
import json
import os
import asyncio
from datetime import datetime
from typing import Optional, List, Dict, Any
import httpx
from starlette.applications import Starlette
from starlette.responses import JSONResponse, StreamingResponse
from starlette.routing import Route
from starlette.middleware.cors import CORSMiddleware

MCP_ROUTER_URL = os.getenv("MCP_ROUTER_URL", "http://localhost:8001")
MCP_TOOLS_URL = os.getenv("MCP_TOOLS_URL", "http://localhost:8002")


async def health(request):
    """Health check."""
    return JSONResponse({
        "status": "ok",
        "service": "omnigent-bridge",
        "endpoints": {
            "router": MCP_ROUTER_URL,
            "tools": MCP_TOOLS_URL
        }
    })


async def get_capabilities(request):
    """List all capabilities for OmniAgent/Claude integration."""
    async with httpx.AsyncClient(timeout=10) as client:
        try:
            models_resp = await client.get(f"{MCP_ROUTER_URL}/models")
            tools_resp = await client.get(f"{MCP_TOOLS_URL}/tools")
            
            models = models_resp.json() if models_resp.status_code == 200 else {}
            tools = tools_resp.json() if tools_resp.status_code == 200 else {}
            
            return JSONResponse({
                "service": "omnigent-bridge",
                "models": models.get("models", {}),
                "composition_chains": models.get("compositions", []),
                "available_tools": tools.get("tools", []),
                "integration_type": "MCP-native",
                "compatible_with": ["Claude", "OmniAgent", "LangChain", "Anthropic SDK"]
            })
        except Exception as e:
            return JSONResponse({"error": str(e)}, status_code=500)


async def chat_completions_openai(request):
    """
    OpenAI-compatible chat completions endpoint.
    Routes to MCP router for model composition and tool calling.
    """
    data = await request.json()
    messages = data.get("messages", [])
    model = data.get("model", "general")
    temperature = data.get("temperature", 0.7)
    max_tokens = data.get("max_tokens", 2048)
    tools = data.get("tools", [])
    
    # Build context from messages
    context = "\n".join([
        f"{m['role'].upper()}: {m['content']}"
        for m in messages[:-1]  # All but last message
    ])
    user_input = messages[-1].get("content", "") if messages else ""
    
    async with httpx.AsyncClient(timeout=120) as client:
        # If tools are requested, use tool composition
        if tools:
            # Route through MCP tools server
            resp = await client.post(
                f"{MCP_TOOLS_URL}/tools/execute",
                json={
                    "tool": tools[0].get("function", {}).get("name", "query_knowledge"),
                    "params": {"query": user_input}
                }
            )
            
            if resp.status_code == 200:
                tool_result = resp.json()
                return JSONResponse({
                    "id": "omnigent-1",
                    "object": "chat.completion",
                    "created": int(datetime.utcnow().timestamp()),
                    "model": model,
                    "choices": [{
                        "index": 0,
                        "message": {
                            "role": "assistant",
                            "content": tool_result.get("result", "")
                        },
                        "finish_reason": "tool_calls"
                    }],
                    "usage": {
                        "prompt_tokens": len(user_input.split()),
                        "completion_tokens": len(tool_result.get("result", "").split()),
                        "total_tokens": len(user_input.split()) + len(tool_result.get("result", "").split())
                    }
                })
        
        # Otherwise use router for model selection/composition
        try:
            route_resp = await client.post(
                f"{MCP_ROUTER_URL}/route",
                json={
                    "text": user_input,
                    "intent": "chat",
                    "context": context
                }
            )
            
            routing = route_resp.json() if route_resp.status_code == 200 else {}
            best_model = routing.get("best_model", "general")
            
            # Use the composed pipeline
            compose_resp = await client.post(
                f"{MCP_ROUTER_URL}/compose",
                json={
                    "pipeline": "tool_execution",
                    "input": user_input,
                    "context": context
                }
            )
            
            if compose_resp.status_code == 200:
                composition = compose_resp.json()
                final_output = composition.get("final_output", "")
                
                return JSONResponse({
                    "id": "omnigent-1",
                    "object": "chat.completion",
                    "created": int(datetime.utcnow().timestamp()),
                    "model": best_model,
                    "choices": [{
                        "index": 0,
                        "message": {
                            "role": "assistant",
                            "content": final_output
                        },
                        "finish_reason": "stop"
                    }],
                    "composition_steps": len(composition.get("steps", [])),
                    "usage": {
                        "prompt_tokens": len(user_input.split()),
                        "completion_tokens": len(final_output.split()),
                        "total_tokens": len(user_input.split()) + len(final_output.split())
                    }
                })
            else:
                return JSONResponse(
                    {"error": "Composition failed"},
                    status_code=500
                )
        except Exception as e:
            return JSONResponse(
                {"error": str(e)},
                status_code=500
            )


async def mcp_resources(request):
    """
    MCP-native resources endpoint.
    Lists available MCP resources for Claude/OmniAgent.
    """
    return JSONResponse({
        "resourceTemplates": [
            {
                "uriTemplate": "mcp://models/reasoning",
                "name": "Reasoning Model (Phi3.5)",
                "description": "Fast, precise reasoning model"
            },
            {
                "uriTemplate": "mcp://models/instruction",
                "name": "Instruction Following (Gemma2 2B)",
                "description": "Best for tool invocation and structured output"
            },
            {
                "uriTemplate": "mcp://models/general",
                "name": "General Model (Neural Chat 7B)",
                "description": "Balanced quality and speed"
            },
            {
                "uriTemplate": "mcp://composition/code_generation",
                "name": "Code Generation Pipeline",
                "description": "Multi-step code analysis and generation"
            },
            {
                "uriTemplate": "mcp://composition/reasoning",
                "name": "Reasoning Pipeline",
                "description": "Structured problem decomposition and solving"
            }
        ],
        "tools": [
            {
                "name": "analyze_code",
                "description": "Analyze code for issues and improvements",
                "inputSchema": {
                    "type": "object",
                    "properties": {
                        "code": {"type": "string"},
                        "language": {"type": "string"},
                        "focus": {"type": "string"}
                    }
                }
            },
            {
                "name": "generate_code",
                "description": "Generate code from specifications",
                "inputSchema": {
                    "type": "object",
                    "properties": {
                        "spec": {"type": "string"},
                        "language": {"type": "string"},
                        "framework": {"type": "string"}
                    }
                }
            },
            {
                "name": "reason_through",
                "description": "Structured reasoning through problems",
                "inputSchema": {
                    "type": "object",
                    "properties": {
                        "problem": {"type": "string"},
                        "constraints": {"type": "string"},
                        "format": {"type": "string", "enum": ["steps", "tree", "summary"]}
                    }
                }
            }
        ]
    })


async def mcp_resources_read(request):
    """Read a specific MCP resource."""
    uri = request.query_params.get("uri")
    
    if uri and uri.startswith("mcp://models/"):
        model_type = uri.split("/")[-1]
        return JSONResponse({
            "type": "text",
            "text": f"Resource: {model_type}\nFull MCP-compatible model endpoint available"
        })
    elif uri and uri.startswith("mcp://composition/"):
        composition_type = uri.split("/")[-1]
        return JSONResponse({
            "type": "text",
            "text": f"Composition: {composition_type}\nMulti-step pipeline for {composition_type}"
        })
    
    return JSONResponse({"error": "Unknown resource"}, status_code=404)


async def claude_config(request):
    """Configuration for Claude desktop/API integration."""
    return JSONResponse({
        "name": "omnigent-mcp-bridge",
        "description": "Local MCP-native model stack with composition for Claude",
        "version": "1.0",
        "mcpServers": {
            "omnigent": {
                "command": "python",
                "args": ["omnigent_bridge.py"],
                "env": {
                    "MCP_ROUTER_URL": MCP_ROUTER_URL,
                    "MCP_TOOLS_URL": MCP_TOOLS_URL
                }
            }
        },
        "features": [
            "model_composition",
            "tool_calling",
            "structured_reasoning",
            "code_analysis",
            "code_generation",
            "multi_step_pipelines"
        ],
        "models": {
            "phi35": "3.8B reasoning model",
            "gemma2": "2.6B instruction following",
            "neural-chat": "7B general model"
        }
    })


# Routes
routes = [
    Route("/health", health),
    Route("/capabilities", get_capabilities),
    Route("/v1/chat/completions", chat_completions_openai, methods=["POST"]),
    Route("/mcp/resources", mcp_resources),
    Route("/mcp/resources/read", mcp_resources_read),
    Route("/claude/config", claude_config),
]

# Add CORS middleware
app = Starlette(routes=routes)
app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)

if __name__ == "__main__":
    import uvicorn
    port = int(os.getenv("OMNIGENT_PORT", 8003))
    host = os.getenv("OMNIGENT_HOST", "0.0.0.0")
    uvicorn.run(app, host=host, port=port, log_level="info")
