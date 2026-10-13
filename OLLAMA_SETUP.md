# Ollama + OmniAgent/Claude Integration Guide

## Quick Start

```bash
# Start the stack
docker compose up -d

# Pull a model (runs in background, takes time on first run)
docker exec -d ollama ollama pull mistral

# Check available models
curl http://localhost:11434/api/tags

# Test API
curl -X POST http://localhost:11434/api/generate \
  -H "Content-Type: application/json" \
  -d '{
    "model": "mistral",
    "prompt": "Hello, how are you?",
    "stream": false
  }'
```

## OmniAgent/Claude Configuration

In OmniAgent or Claude settings, use:

- **Endpoint:** `http://localhost:11434`
- **Model API Format:** `Ollama`
- **Available Models:** List via `curl http://localhost:11434/api/tags`

The Ollama API endpoint is available at:
- Chat: `http://localhost:11434/api/chat`
- Generate: `http://localhost:11434/api/generate`
- Models: `http://localhost:11434/api/tags`

## Recommended Models

| Model | Size | Speed | Quality | Best For |
|-------|------|-------|---------|----------|
| mistral | 7B | Fast | High | General purpose, default |
| neural-chat | 7B | Fast | High | Chat optimized |
| dolphin-mixtral | 56B | Slow | Very High | Complex reasoning (requires GPU) |
| llama2 | 7B/13B | Medium | High | Wide compatibility |

Pull with: `docker exec ollama ollama pull <model-name>`

## Performance Tuning

### CPU Only (Default)
- Models run on CPU (slower, but works everywhere)
- Expect 5-20 tokens/sec depending on CPU

### GPU Acceleration

**Mac (Metal GPU):**
Add to docker-compose.yml under `ollama` service:
```yaml
deploy:
  resources:
    reservations:
      devices:
        - driver: mps
          count: 1
```

**Linux (NVIDIA GPU):**
Add to docker-compose.yml under `ollama` service:
```yaml
deploy:
  resources:
    reservations:
      devices:
        - driver: nvidia
          count: 1
          capabilities: [gpu]
```
Requires nvidia-docker and nvidia-container-runtime installed.

## Manage Models

```bash
# List all models
docker exec ollama ollama list

# Pull a model
docker exec ollama ollama pull mistral

# Remove a model
docker exec ollama ollama rm mistral

# Show model details
docker exec ollama ollama show mistral
```

## API Examples

### Chat Completion
```bash
curl -X POST http://localhost:11434/api/chat \
  -H "Content-Type: application/json" \
  -d '{
    "model": "mistral",
    "messages": [
      {"role": "user", "content": "What is Docker?"}
    ],
    "stream": false
  }'
```

### Text Generation
```bash
curl -X POST http://localhost:11434/api/generate \
  -H "Content-Type: application/json" \
  -d '{
    "model": "mistral",
    "prompt": "Explain containerization:",
    "stream": false,
    "temperature": 0.7
  }'
```

### List Available Models
```bash
curl http://localhost:11434/api/tags
```

## Troubleshooting

**Container won't start:**
```bash
docker compose logs ollama
```

**Model download is slow:**
- Normal on first pull (1-30GB depending on model)
- Run in background: `docker exec -d ollama ollama pull mistral`
- Check progress: `docker logs -f ollama`

**Out of memory:**
- Reduce model size (use `mistral` instead of `dolphin-mixtral`)
- Or increase Docker Desktop memory limit

**Port already in use:**
Change OLLAMA_PORT in docker-compose.yml and restart

## Cleanup

```bash
# Stop stack
docker compose down

# Remove all data (models deleted)
docker compose down -v

# View logs
docker compose logs -f ollama
```

## Architecture

```
OmniAgent/Claude
      ↓
Ollama API (port 11434)
      ↓
Docker Container (ollama)
      ↓
LLM Models (stored in ollama_data volume)
```

The Ollama container provides a native API that OmniAgent can connect to directly—no translation layer needed.
