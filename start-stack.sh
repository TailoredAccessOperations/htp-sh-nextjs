#!/bin/bash
set -e

# Load environment variables
if [ -f .env ]; then
  export $(grep -v '^#' .env | xargs)
fi

echo "🚀 Starting MCP Stack with htp.sh/ai integration..."
docker compose up -d --pull always

echo "⏳ Waiting for Ollama to be healthy..."
for i in {1..60}; do
  if curl -s http://localhost:11434/api/tags > /dev/null 2>&1; then
    echo "✅ Ollama is ready!"
    break
  fi
  echo "  Attempt $i/60..."
  sleep 2
done

echo "⏳ Waiting for MCP Router to be healthy..."
for i in {1..30}; do
  if curl -s http://localhost:8001/health > /dev/null 2>&1; then
    echo "✅ MCP Router is ready!"
    break
  fi
  echo "  Attempt $i/30..."
  sleep 2
done

echo "⏳ Waiting for MCP Tools to be healthy..."
for i in {1..30}; do
  if curl -s http://localhost:8002/tools > /dev/null 2>&1; then
    echo "✅ MCP Tools is ready!"
    break
  fi
  echo "  Attempt $i/30..."
  sleep 2
done

echo "⏳ Waiting for Omnigent Bridge to be healthy..."
for i in {1..30}; do
  if curl -s http://localhost:8003/health > /dev/null 2>&1; then
    echo "✅ Omnigent Bridge is ready!"
    break
  fi
  echo "  Attempt $i/30..."
  sleep 2
done

echo "⏳ Waiting for API Gateway to be healthy..."
for i in {1..30}; do
  if curl -s http://localhost:8004/health > /dev/null 2>&1; then
    echo "✅ API Gateway is ready!"
    break
  fi
  echo "  Attempt $i/30..."
  sleep 2
done

echo "⏳ Waiting for HealWatch to be healthy..."
for i in {1..30}; do
  if curl -s http://localhost:8005/health > /dev/null 2>&1; then
    echo "✅ HealWatch is ready!"
    break
  fi
  echo "  Attempt $i/30..."
  sleep 2
done

echo ""
echo "📋 Stack Status:"
docker compose ps

echo ""
echo "🔗 Connection Details:"
echo "  Ollama API:         http://localhost:11434"
echo "  MCP Router:         http://localhost:8001"
echo "  MCP Tools:          http://localhost:8002"
echo "  Omnigent Bridge:    http://localhost:8003"
echo "  API Gateway:        http://localhost:8004"
echo "  HealWatch:          http://localhost:8005"
echo ""
echo "🤖 For OmniAgent/Claude integration:"
echo "  Base URL (MCP):     http://localhost:8003"
echo "  Base URL (Gateway): http://localhost:8004"
echo "  Protocol:           MCP-native + OpenAI-compatible"
echo ""
echo "🌐 htp.sh/ai Integration:"
echo "  Remote URL:         ${HTP_AI_BASE_URL:-https://htp.sh/ai}"
echo "  API Endpoints:      All enabled via API Gateway (port 8004)"
echo "  Health Monitoring:  HealWatch daemon (port 8005)"
echo ""
echo "📚 Pull models:"
echo "  docker exec ollama ollama pull phi3.5"
echo "  docker exec ollama ollama pull gemma2:2b"
echo "  docker exec ollama ollama pull neural-chat:7b"
echo ""
echo "💬 List available models:"
echo "  curl http://localhost:8001/models"
echo ""
echo "🔧 API Gateway endpoints:"
echo "  curl http://localhost:8004/endpoints"
echo "  curl http://localhost:8004/capabilities"
echo "  curl http://localhost:8004/health"
echo ""
echo "🏥 HealWatch monitoring:"
echo "  curl http://localhost:8005/status"
echo "  curl http://localhost:8005/metrics"
echo ""
echo "🧪 Test with a prompt:"
echo "  curl http://localhost:8004/api/chat -d '{\"model\":\"general\",\"prompt\":\"Why is Docker great?\",\"stream\":false}'"
