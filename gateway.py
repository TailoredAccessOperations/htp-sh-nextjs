"""
OpenAI-compatible API gateway for Ollama.
Translates OpenAI chat.completions API calls to Ollama format.
"""
import os
import json
from typing import Optional
import httpx
from litestar import Litestar, post, get
from litestar.status_codes import HTTP_200_OK, HTTP_500_INTERNAL_SERVER_ERROR

OLLAMA_BASE_URL = os.getenv("OLLAMA_BASE_URL", "http://localhost:11434")
LISTEN_HOST = os.getenv("LISTEN_HOST", "0.0.0.0")
LISTEN_PORT = int(os.getenv("LISTEN_PORT", 8000))

# Cache for available models
available_models = []


async def get_ollama_models():
    """Fetch available models from Ollama."""
    global available_models
    try:
        async with httpx.AsyncClient() as client:
            resp = await client.get(f"{OLLAMA_BASE_URL}/api/tags", timeout=5.0)
            if resp.status_code == 200:
                data = resp.json()
                available_models = [m["name"] for m in data.get("models", [])]
                return available_models
    except Exception as e:
        print(f"Error fetching models: {e}")
    return available_models


@get("/health")
async def health() -> dict:
    """Health check endpoint."""
    return {"status": "ok"}


@get("/v1/models")
async def list_models() -> dict:
    """List available models (OpenAI-compatible)."""
    models = await get_ollama_models()
    return {
        "object": "list",
        "data": [{"id": m, "object": "model", "owned_by": "ollama"} for m in models]
    }


@post("/v1/chat/completions")
async def chat_completions(data: dict) -> dict:
    """
    OpenAI-compatible chat completions endpoint.
    Translates to Ollama's chat API.
    """
    model = data.get("model", "neural-chat")
    messages = data.get("messages", [])
    temperature = data.get("temperature", 0.7)
    top_p = data.get("top_p", 0.9)
    max_tokens = data.get("max_tokens", 2048)
    stream = data.get("stream", False)

    # Format messages for Ollama
    formatted_messages = []
    for msg in messages:
        formatted_messages.append({
            "role": msg.get("role", "user"),
            "content": msg.get("content", "")
        })

    payload = {
        "model": model,
        "messages": formatted_messages,
        "temperature": temperature,
        "top_p": top_p,
        "stream": False,  # We'll handle streaming separately if needed
    }

    try:
        async with httpx.AsyncClient(timeout=60.0) as client:
            resp = await client.post(
                f"{OLLAMA_BASE_URL}/api/chat",
                json=payload,
            )

            if resp.status_code != 200:
                return {
                    "error": {
                        "message": f"Ollama error: {resp.text}",
                        "type": "server_error",
                        "code": resp.status_code
                    }
                }

            ollama_response = resp.json()
            completion_text = ollama_response.get("message", {}).get("content", "")

            # Return in OpenAI format
            return {
                "id": "ollama-" + model,
                "object": "chat.completion",
                "created": 0,
                "model": model,
                "choices": [
                    {
                        "index": 0,
                        "message": {
                            "role": "assistant",
                            "content": completion_text
                        },
                        "finish_reason": "stop"
                    }
                ],
                "usage": {
                    "prompt_tokens": ollama_response.get("prompt_eval_count", 0),
                    "completion_tokens": ollama_response.get("eval_count", 0),
                    "total_tokens": (
                        ollama_response.get("prompt_eval_count", 0) +
                        ollama_response.get("eval_count", 0)
                    )
                }
            }

    except Exception as e:
        return {
            "error": {
                "message": str(e),
                "type": "request_error"
            }
        }


# Create Litestar app
app = Litestar(
    route_handlers=[health, list_models, chat_completions],
    debug=False,
)

if __name__ == "__main__":
    import uvicorn
    uvicorn.run(
        app,
        host=LISTEN_HOST,
        port=LISTEN_PORT,
        log_level="info"
    )
