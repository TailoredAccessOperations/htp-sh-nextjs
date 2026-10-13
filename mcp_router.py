"""
MCP Router - Orchestrates model composition, context, and routing
Coordinates multi-model pipelines for complex reasoning tasks
"""
import json
import os
import asyncio
from typing import Optional, List, Dict, Any
import httpx
from starlette.applications import Starlette
from starlette.responses import JSONResponse
from starlette.routing import Route

OLLAMA_BASE_URL = os.getenv("OLLAMA_BASE_URL", "http://localhost:11434")
CONFIG_FILE = "/app/models_config.json"

# Load model configuration
with open(CONFIG_FILE) as f:
    CONFIG = json.load(f)


async def health(request):
    """Health check."""
    return JSONResponse({"status": "ok", "service": "mcp-router"})


async def list_models(request):
    """List all available models and their capabilities."""
    return JSONResponse({
        "models": CONFIG["models"],
        "compositions": CONFIG["composition_chains"],
        "mcp_protocols": CONFIG["mcp_protocols"]
    })


async def call_model(model_name: str, prompt: str, context: Optional[str] = None) -> str:
    """Call a model through Ollama."""
    async with httpx.AsyncClient(timeout=120) as client:
        try:
            messages = [
                {"role": "system", "content": context or "You are a helpful assistant."},
                {"role": "user", "content": prompt}
            ]
            
            resp = await client.post(
                f"{OLLAMA_BASE_URL}/api/chat",
                json={
                    "model": model_name,
                    "messages": messages,
                    "stream": False,
                    **CONFIG["models"].get(model_name, {}).get("parameters", {})
                },
            )
            
            if resp.status_code == 200:
                return resp.json().get("message", {}).get("content", "")
            else:
                return f"Error: {resp.text}"
        except Exception as e:
            return f"Error calling model: {str(e)}"


async def compose_pipeline(request):
    """Execute a composition pipeline (multi-model orchestration)."""
    data = await request.json()
    pipeline_name = data.get("pipeline", "tool_execution")
    input_text = data.get("input")
    context = data.get("context")
    
    chain = next(
        (c for c in CONFIG["composition_chains"] if c["name"] == pipeline_name),
        None
    )
    
    if not chain:
        return JSONResponse(
            {"error": f"Pipeline '{pipeline_name}' not found"},
            status_code=404
        )
    
    results = []
    current_output = input_text
    
    for i, step in enumerate(chain["steps"]):
        model_key = step["model"]
        model_name = CONFIG["models"][model_key]["name"]
        
        output = await call_model(model_name, current_output, context)
        results.append({
            "step": i + 1,
            "model": model_key,
            "model_name": model_name,
            "task": step["task"],
            "output": output
        })
        
        # Pass output to next step
        current_output = output
    
    return JSONResponse({
        "pipeline": pipeline_name,
        "steps": results,
        "final_output": current_output
    })


async def route_context(request):
    """Route incoming context through appropriate models."""
    data = await request.json()
    text = data.get("text")
    intent = data.get("intent", "general")
    
    # Use reasoning model to classify/route
    routing_prompt = f"""Analyze this and respond with a JSON routing decision.
Text: {text}
Intent: {intent}

Respond ONLY with JSON:
{{
  "best_model": "reasoning|instruction_following|general",
  "confidence": 0.0-1.0,
  "reasoning": "explanation"
}}"""
    
    router_output = await call_model(
        CONFIG["models"]["reasoning"]["name"],
        routing_prompt
    )
    
    try:
        routing_decision = json.loads(router_output)
    except:
        routing_decision = {"best_model": "general", "confidence": 0.5}
    
    return JSONResponse(routing_decision)


async def invoke_tools(request):
    """Invoke tools through MCP protocol with structured output."""
    data = await request.json()
    tool_description = data.get("tool")
    params = data.get("params", {})
    context = data.get("context")
    
    # Use gemma2:2b for tool invocation (best instruction follower)
    tool_prompt = f"""You are calling a tool. Respond with ONLY valid JSON.

Tool: {tool_description}
Parameters: {json.dumps(params)}

Generate the proper function call in this format:
{{
  "tool": "tool_name",
  "params": {{}},
  "confidence": 0.0-1.0
}}"""
    
    response = await call_model(
        CONFIG["models"]["instruction_following"]["name"],
        tool_prompt,
        context
    )
    
    try:
        tool_call = json.loads(response)
    except:
        tool_call = {"error": "Failed to parse tool call"}
    
    return JSONResponse(tool_call)


# Routes
routes = [
    Route("/health", health),
    Route("/models", list_models),
    Route("/compose", compose_pipeline, methods=["POST"]),
    Route("/route", route_context, methods=["POST"]),
    Route("/tools/invoke", invoke_tools, methods=["POST"]),
]

app = Starlette(routes=routes)

if __name__ == "__main__":
    import uvicorn
    port = int(os.getenv("MCP_ROUTER_PORT", 8001))
    host = os.getenv("MCP_ROUTER_HOST", "0.0.0.0")
    uvicorn.run(app, host=host, port=port, log_level="info")
