"""
API Gateway for htp.sh/ai - Connects local MCP stack to remote web server
Provides proxy, health monitoring, and capability discovery
"""
import json
import os
import asyncio
import time
from datetime import datetime, timedelta
from typing import Optional, List, Dict, Any, Set
import httpx
from starlette.applications import Starlette
from starlette.responses import JSONResponse, StreamingResponse
from starlette.routing import Route
from starlette.middleware.cors import CORSMiddleware
from starlette.middleware import Middleware

# Configuration
HTP_AI_BASE_URL = os.getenv("HTP_AI_BASE_URL", "https://htp.sh/ai")
HTP_AI_API_KEY = os.getenv("HTP_AI_API_KEY", "")
MCP_ROUTER_URL = os.getenv("MCP_ROUTER_URL", "http://localhost:8001")
MCP_TOOLS_URL = os.getenv("MCP_TOOLS_URL", "http://localhost:8002")
HEALTH_CHECK_INTERVAL = int(os.getenv("HEALTH_CHECK_INTERVAL", "30"))
HEALTH_TIMEOUT = int(os.getenv("HEALTH_TIMEOUT", "10"))

# API endpoints to enable on htp.sh/ai
HTP_AI_ENDPOINTS = {
    "models": {
        "path": "/api/models",
        "methods": ["GET"],
        "description": "List available models and capabilities",
        "local_fallback": "/models"
    },
    "chat": {
        "path": "/api/chat",
        "methods": ["POST"],
        "description": "Chat completions with model routing",
        "local_fallback": "/v1/chat/completions"
    },
    "tools": {
        "path": "/api/tools",
        "methods": ["GET", "POST"],
        "description": "MCP tool discovery and execution",
        "local_fallback": "/tools"
    },
    "tools_execute": {
        "path": "/api/tools/execute",
        "methods": ["POST"],
        "description": "Execute MCP tools",
        "local_fallback": "/tools/execute"
    },
    "compose": {
        "path": "/api/compose",
        "methods": ["POST"],
        "description": "Multi-model composition pipelines",
        "local_fallback": "/compose"
    },
    "route": {
        "path": "/api/route",
        "methods": ["POST"],
        "description": "Intent-based model routing",
        "local_fallback": "/route"
    },
    "capabilities": {
        "path": "/api/capabilities",
        "methods": ["GET"],
        "description": "Full capability discovery for OmniAgent/Claude",
        "local_fallback": "/capabilities"
    },
    "health": {
        "path": "/api/health",
        "methods": ["GET"],
        "description": "Health check endpoint",
        "local_fallback": "/health"
    },
    "mcp_resources": {
        "path": "/api/mcp/resources",
        "methods": ["GET"],
        "description": "MCP resource listing",
        "local_fallback": "/mcp/resources"
    },
    "mcp_read": {
        "path": "/api/mcp/resources/read",
        "methods": ["GET"],
        "description": "MCP resource reading",
        "local_fallback": "/mcp/resources/read"
    },
    "claude_config": {
        "path": "/api/claude/config",
        "methods": ["GET"],
        "description": "Claude desktop configuration",
        "local_fallback": "/claude/config"
    },
    "metrics": {
        "path": "/api/metrics",
        "methods": ["GET"],
        "description": "E8 × Pi metrics and performance data",
        "local_fallback": None
    },
    "osint": {
        "path": "/api/osint",
        "methods": ["POST", "GET"],
        "description": "Visual AI geolocation analysis",
        "local_fallback": None
    },
    "waf": {
        "path": "/api/waf",
        "methods": ["GET", "POST"],
        "description": "WAF control plane",
        "local_fallback": None
    },
    "upload": {
        "path": "/api/upload",
        "methods": ["POST"],
        "description": "File upload endpoint",
        "local_fallback": None
    }
}

# Health status tracking
health_status = {
    "htp_ai": {"status": "unknown", "last_check": None, "latency_ms": None, "error": None},
    "mcp_router": {"status": "unknown", "last_check": None, "latency_ms": None, "error": None},
    "mcp_tools": {"status": "unknown", "last_check": None, "latency_ms": None, "error": None},
    "ollama": {"status": "unknown", "last_check": None, "latency_ms": None, "error": None},
}

# MCP capability cache
capability_cache = {"data": None, "timestamp": None, "ttl": 60}


async def check_service_health(name: str, url: str, timeout: int = HEALTH_TIMEOUT) -> Dict[str, Any]:
    """Check health of a service endpoint."""
    start = time.time()
    try:
        async with httpx.AsyncClient(timeout=timeout) as client:
            resp = await client.get(f"{url}/health")
            latency = (time.time() - start) * 1000
            if resp.status_code == 200:
                return {"status": "healthy", "latency_ms": round(latency, 2), "error": None}
            else:
                return {"status": "degraded", "latency_ms": round(latency, 2), "error": f"HTTP {resp.status_code}"}
    except Exception as e:
        latency = (time.time() - start) * 1000
        return {"status": "unhealthy", "latency_ms": round(latency, 2), "error": str(e)}


async def check_htp_ai_health() -> Dict[str, Any]:
    """Check health of htp.sh/ai endpoint."""
    start = time.time()
    try:
        async with httpx.AsyncClient(timeout=HEALTH_TIMEOUT) as client:
            headers = {"Authorization": f"Bearer {HTP_AI_API_KEY}"} if HTP_AI_API_KEY else {}
            resp = await client.get(f"{HTP_AI_BASE_URL}/api/health", headers=headers)
            latency = (time.time() - start) * 1000
            if resp.status_code == 200:
                return {"status": "healthy", "latency_ms": round(latency, 2), "error": None, "data": resp.json()}
            else:
                return {"status": "degraded", "latency_ms": round(latency, 2), "error": f"HTTP {resp.status_code}"}
    except Exception as e:
        latency = (time.time() - start) * 1000
        return {"status": "unhealthy", "latency_ms": round(latency, 2), "error": str(e)}


async def check_ollama_health(url: str, timeout: int = HEALTH_TIMEOUT) -> Dict[str, Any]:
    """Check health of Ollama service using its /api/tags endpoint."""
    start = time.time()
    try:
        async with httpx.AsyncClient(timeout=timeout) as client:
            resp = await client.get(f"{url}/api/tags")
            latency = (time.time() - start) * 1000
            if resp.status_code == 200:
                return {"status": "healthy", "latency_ms": round(latency, 2), "error": None}
            else:
                return {"status": "degraded", "latency_ms": round(latency, 2), "error": f"HTTP {resp.status_code}"}
    except Exception as e:
        latency = (time.time() - start) * 1000
        return {"status": "unhealthy", "latency_ms": round(latency, 2), "error": str(e)}


async def health_check_loop():
    """Background health check loop (healwatch daemon)."""
    while True:
        try:
            # Check htp.sh/ai
            htp_result = await check_htp_ai_health()
            health_status["htp_ai"] = {
                **htp_result,
                "last_check": datetime.utcnow().isoformat()
            }
            
            # Check local MCP router
            router_result = await check_service_health("mcp_router", MCP_ROUTER_URL)
            health_status["mcp_router"] = {
                **router_result,
                "last_check": datetime.utcnow().isoformat()
            }
            
            # Check local MCP tools
            tools_result = await check_service_health("mcp_tools", MCP_TOOLS_URL)
            health_status["mcp_tools"] = {
                **tools_result,
                "last_check": datetime.utcnow().isoformat()
            }
            
            # Check Ollama (uses /api/tags endpoint)
            ollama_url = os.getenv("OLLAMA_BASE_URL", "http://localhost:11434")
            ollama_result = await check_ollama_health(ollama_url)
            health_status["ollama"] = {
                **ollama_result,
                "last_check": datetime.utcnow().isoformat()
            }
            
            print(f"[HEALWATCH] {datetime.utcnow().isoformat()} - "
                  f"htp.ai: {health_status['htp_ai']['status']} "
                  f"({health_status['htp_ai'].get('latency_ms', 'N/A')}ms), "
                  f"router: {health_status['mcp_router']['status']}, "
                  f"tools: {health_status['mcp_tools']['status']}, "
                  f"ollama: {health_status['ollama']['status']}")
                  
        except Exception as e:
            print(f"[HEALWATCH] Error in health check loop: {e}")
        
        await asyncio.sleep(HEALTH_CHECK_INTERVAL)


async def proxy_to_htp_ai(path: str, method: str, body: Any = None, params: Dict = None, headers: Dict = None) -> Dict:
    """Proxy request to htp.sh/ai with local fallback."""
    url = f"{HTP_AI_BASE_URL}{path}"
    request_headers = {"Content-Type": "application/json"}
    if HTP_AI_API_KEY:
        request_headers["Authorization"] = f"Bearer {HTP_AI_API_KEY}"
    if headers:
        request_headers.update(headers)
    
    try:
        async with httpx.AsyncClient(timeout=120) as client:
            if method == "GET":
                resp = await client.get(url, params=params, headers=request_headers)
            elif method == "POST":
                resp = await client.post(url, json=body, params=params, headers=request_headers)
            else:
                return {"error": f"Method {method} not supported", "status": 405}
            
            return {
                "status": resp.status_code,
                "data": resp.json() if resp.headers.get("content-type", "").startswith("application/json") else resp.text,
                "source": "htp.ai"
            }
    except Exception as e:
        return {"error": str(e), "status": 502, "source": "htp.ai"}


async def proxy_to_local(fallback_path: str, method: str, body: Any = None, params: Dict = None) -> Dict:
    """Proxy request to local MCP service."""
    if not fallback_path:
        return {"error": "No local fallback available", "status": 503}
    
    # Determine target service
    if fallback_path.startswith("/models") or fallback_path.startswith("/compose") or fallback_path.startswith("/route"):
        base_url = MCP_ROUTER_URL
    elif fallback_path.startswith("/tools"):
        base_url = MCP_TOOLS_URL
    elif fallback_path.startswith("/mcp") or fallback_path.startswith("/v1/chat") or fallback_path.startswith("/capabilities") or fallback_path.startswith("/claude"):
        base_url = os.getenv("OMNIGENT_BRIDGE_URL", "http://localhost:8003")
    else:
        base_url = MCP_ROUTER_URL
    
    url = f"{base_url}{fallback_path}"
    
    try:
        async with httpx.AsyncClient(timeout=120) as client:
            if method == "GET":
                resp = await client.get(url, params=params)
            elif method == "POST":
                resp = await client.post(url, json=body, params=params)
            else:
                return {"error": f"Method {method} not supported", "status": 405}
            
            return {
                "status": resp.status_code,
                "data": resp.json() if resp.headers.get("content-type", "").startswith("application/json") else resp.text,
                "source": "local"
            }
    except Exception as e:
        return {"error": str(e), "status": 502, "source": "local"}


async def api_proxy(request):
    """Generic API proxy endpoint."""
    path = request.path_params.get("path", "")
    method = request.method
    body = await request.json() if method in ["POST", "PUT", "PATCH"] and request.headers.get("content-length") else None
    params = dict(request.query_params)
    
    # Find matching endpoint
    endpoint_key = None
    for key, ep in HTP_AI_ENDPOINTS.items():
        if ep["path"] == f"/api/{path}" and method in ep["methods"]:
            endpoint_key = key
            break
    
    if not endpoint_key:
        return JSONResponse({"error": "Endpoint not found"}, status_code=404)
    
    endpoint = HTP_AI_ENDPOINTS[endpoint_key]
    
    # Try htp.sh/ai first
    result = await proxy_to_htp_ai(endpoint["path"], method, body, params)
    
    # Fallback to local if htp.ai fails (5xx errors) or returns non-JSON (WAF challenge)
    should_fallback = (
        result.get("status", 200) >= 500 or
        (isinstance(result.get("data"), str) and not result.get("data", "").strip().startswith("{"))
    )
    
    if should_fallback and endpoint.get("local_fallback"):
        print(f"[API-GATEWAY] Falling back to local for {endpoint['path']} (status: {result.get('status')})")
        result = await proxy_to_local(endpoint["local_fallback"], method, body, params)
        result["fallback"] = True
    
    status = result.pop("status", 200)
    return JSONResponse(result, status_code=status)


async def health(request):
    """Aggregated health check."""
    overall = "healthy"
    for svc, status in health_status.items():
        if status["status"] == "unhealthy":
            overall = "unhealthy"
            break
        elif status["status"] == "degraded":
            overall = "degraded"
    
    return JSONResponse({
        "status": overall,
        "service": "api-gateway",
        "timestamp": datetime.utcnow().isoformat(),
        "services": health_status,
        "endpoints": {k: v["path"] for k, v in HTP_AI_ENDPOINTS.items()},
        "htp_ai_url": HTP_AI_BASE_URL
    })


async def get_capabilities(request):
    """Get full capabilities from htp.sh/ai with local fallback."""
    # Check cache
    if capability_cache["data"] and capability_cache["timestamp"]:
        if (datetime.utcnow() - capability_cache["timestamp"]).seconds < capability_cache["ttl"]:
            return JSONResponse(capability_cache["data"])
    
    # Try htp.sh/ai
    result = await proxy_to_htp_ai("/api/capabilities", "GET")
    
    # Fallback to local if htp.ai fails (5xx errors) or returns non-JSON (WAF challenge)
    should_fallback = (
        result.get("status", 200) >= 500 or
        (isinstance(result.get("data"), str) and not result.get("data", "").strip().startswith("{"))
    )
    
    if should_fallback:
        # Fallback to local
        result = await proxy_to_local("/capabilities", "GET")
    
    if result.get("status", 200) < 500:
        capability_cache["data"] = result.get("data", {})
        capability_cache["timestamp"] = datetime.utcnow()
        return JSONResponse(capability_cache["data"])
    
    return JSONResponse({"error": "Capabilities unavailable"}, status_code=503)


async def get_endpoints(request):
    """List all available API endpoints."""
    return JSONResponse({
        "base_url": HTP_AI_BASE_URL,
        "endpoints": HTP_AI_ENDPOINTS,
        "local_fallbacks": {k: v.get("local_fallback") for k, v in HTP_AI_ENDPOINTS.items()}
    })


async def get_metrics(request):
    """Get E8 × Pi metrics from htp.sh/ai."""
    result = await proxy_to_htp_ai("/api/metrics", "GET")
    return JSONResponse(result.get("data", {"error": "Metrics unavailable"}), status_code=result.get("status", 503))


from contextlib import asynccontextmanager

# Routes
routes = [
    Route("/health", health),
    Route("/endpoints", get_endpoints),
    Route("/capabilities", get_capabilities),
    Route("/metrics", get_metrics),
    Route("/api/{path:path}", api_proxy, methods=["GET", "POST", "PUT", "PATCH", "DELETE"]),
]

# Add CORS
middleware = [
    Middleware(CORSMiddleware, allow_origins=["*"], allow_methods=["*"], allow_headers=["*"])
]

@asynccontextmanager
async def lifespan(app: Starlette):
    # Startup
    asyncio.create_task(health_check_loop())
    # Initial health check
    await check_htp_ai_health()
    await check_service_health("mcp_router", MCP_ROUTER_URL)
    await check_service_health("mcp_tools", MCP_TOOLS_URL)
    await check_ollama_health(os.getenv("OLLAMA_BASE_URL", "http://localhost:11434"))
    yield
    # Shutdown (if needed)

app = Starlette(routes=routes, middleware=middleware, lifespan=lifespan)


if __name__ == "__main__":
    import uvicorn
    port = int(os.getenv("API_GATEWAY_PORT", "8004"))
    host = os.getenv("API_GATEWAY_HOST", "0.0.0.0")
    uvicorn.run(app, host=host, port=port, log_level="info")