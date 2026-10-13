"""
HealWatch Daemon - Autonomous health monitoring and self-healing for MCP stack
Monitors: htp.sh/ai, MCP Router, MCP Tools, Ollama, API Gateway
Actions: Auto-restart, failover, alerting, metrics collection
"""
import json
import os
import asyncio
import time
import signal
import sys
from datetime import datetime, timedelta
from typing import Dict, Any, List, Optional, Callable
from dataclasses import dataclass, field, asdict
from enum import Enum
import httpx
import subprocess


class ServiceState(Enum):
    HEALTHY = "healthy"
    DEGRADED = "degraded"
    UNHEALTHY = "unhealthy"
    UNKNOWN = "unknown"
    RECOVERING = "recovering"


@dataclass
class ServiceConfig:
    name: str
    url: str
    health_endpoint: str = "/health"
    check_interval: int = 30
    timeout: int = 10
    failure_threshold: int = 3
    recovery_threshold: int = 2
    restart_command: Optional[str] = None
    critical: bool = True
    dependencies: List[str] = field(default_factory=list)


@dataclass
class ServiceStatus:
    name: str
    state: ServiceState = ServiceState.UNKNOWN
    last_check: Optional[str] = None
    last_success: Optional[str] = None
    latency_ms: Optional[float] = None
    error: Optional[str] = None
    consecutive_failures: int = 0
    consecutive_successes: int = 0
    total_checks: int = 0
    total_failures: int = 0
    uptime_start: Optional[str] = None
    restart_count: int = 0


# Service configurations
SERVICES = {
    "htp.ai": ServiceConfig(
        name="htp.ai",
        url=os.getenv("HTP_AI_BASE_URL", "https://htp.sh/ai"),
        health_endpoint="/api/health",
        check_interval=30,
        timeout=15,
        failure_threshold=3,
        critical=True,
    ),
    "mcp-router": ServiceConfig(
        name="mcp-router",
        url=os.getenv("MCP_ROUTER_URL", "http://localhost:8001"),
        health_endpoint="/health",
        check_interval=15,
        timeout=5,
        failure_threshold=3,
        restart_command="docker restart mcp-router",
        critical=True,
        dependencies=["ollama"]
    ),
    "mcp-tools": ServiceConfig(
        name="mcp-tools",
        url=os.getenv("MCP_TOOLS_URL", "http://localhost:8002"),
        health_endpoint="/tools",
        check_interval=15,
        timeout=5,
        failure_threshold=3,
        restart_command="docker restart mcp-tools-server",
        critical=True,
        dependencies=["ollama"]
    ),
    "ollama": ServiceConfig(
        name="ollama",
        url=os.getenv("OLLAMA_BASE_URL", "http://localhost:11434"),
        health_endpoint="/api/tags",
        check_interval=20,
        timeout=10,
        failure_threshold=2,
        restart_command="docker restart ollama-server",
        critical=True,
    ),
    "api-gateway": ServiceConfig(
        name="api-gateway",
        url=os.getenv("API_GATEWAY_URL", "http://localhost:8004"),
        health_endpoint="/health",
        check_interval=30,
        timeout=5,
        failure_threshold=3,
        restart_command="docker restart api-gateway",
        critical=False,
        dependencies=["mcp-router", "mcp-tools"]
    ),
    "omnigent-bridge": ServiceConfig(
        name="omnigent-bridge",
        url=os.getenv("OMNIGENT_BRIDGE_URL", "http://localhost:8003"),
        health_endpoint="/health",
        check_interval=30,
        timeout=5,
        failure_threshold=3,
        restart_command="docker restart omnigent-bridge",
        critical=False,
        dependencies=["mcp-router", "mcp-tools"]
    ),
}


class HealWatch:
    def __init__(self, config_file: Optional[str] = None):
        self.services: Dict[str, ServiceStatus] = {
            name: ServiceStatus(name=name) for name in SERVICES
        }
        self.configs = SERVICES
        self.running = False
        self.check_tasks: Dict[str, asyncio.Task] = {}
        self.metrics_history: List[Dict] = []
        self.max_history = 1000
        self.alert_callbacks: List[Callable] = []
        self.config_file = config_file
        self.load_config()
        
    def load_config(self):
        """Load configuration from file if exists."""
        if self.config_file and os.path.exists(self.config_file):
            with open(self.config_file) as f:
                data = json.load(f)
                # Update configs from file
                for name, cfg in data.get("services", {}).items():
                    if name in self.configs:
                        for key, value in cfg.items():
                            setattr(self.configs[name], key, value)
    
    def save_config(self):
        """Save current configuration to file."""
        if self.config_file:
            data = {"services": {name: asdict(cfg) for name, cfg in self.configs.items()}}
            with open(self.config_file, "w") as f:
                json.dump(data, f, indent=2)
    
    def add_alert_callback(self, callback: Callable):
        """Add callback for alert notifications."""
        self.alert_callbacks.append(callback)
    
    async def check_service(self, name: str) -> Dict[str, Any]:
        """Check a single service health."""
        config = self.configs[name]
        status = self.services[name]
        url = f"{config.url}{config.health_endpoint}"
        
        start = time.time()
        try:
            headers = {}
            if name == "htp.ai" and os.getenv("HTP_AI_API_KEY"):
                headers["Authorization"] = f"Bearer {os.getenv('HTP_AI_API_KEY')}"
            
            async with httpx.AsyncClient(timeout=config.timeout) as client:
                resp = await client.get(url, headers=headers)
                latency = (time.time() - start) * 1000
                
                if resp.status_code == 200:
                    return {
                        "state": ServiceState.HEALTHY,
                        "latency_ms": round(latency, 2),
                        "error": None,
                        "data": resp.json() if resp.headers.get("content-type", "").startswith("application/json") else None
                    }
                else:
                    return {
                        "state": ServiceState.DEGRADED,
                        "latency_ms": round(latency, 2),
                        "error": f"HTTP {resp.status_code}"
                    }
        except asyncio.TimeoutError:
            return {
                "state": ServiceState.UNHEALTHY,
                "latency_ms": config.timeout * 1000,
                "error": "Timeout"
            }
        except Exception as e:
            latency = (time.time() - start) * 1000
            return {
                "state": ServiceState.UNHEALTHY,
                "latency_ms": round(latency, 2),
                "error": str(e)
            }
    
    async def evaluate_service(self, name: str):
        """Evaluate service state and take action if needed."""
        config = self.configs[name]
        status = self.services[name]
        
        result = await self.check_service(name)
        status.total_checks += 1
        status.last_check = datetime.utcnow().isoformat()
        status.latency_ms = result["latency_ms"]
        status.error = result["error"]
        
        prev_state = status.state
        new_state = result["state"]
        
        if new_state == ServiceState.HEALTHY:
            status.consecutive_successes += 1
            status.consecutive_failures = 0
            if status.last_success is None:
                status.uptime_start = datetime.utcnow().isoformat()
            status.last_success = datetime.utcnow().isoformat()
            
            if status.state in (ServiceState.UNKNOWN, ServiceState.RECOVERING) and status.consecutive_successes >= config.recovery_threshold:
                status.state = ServiceState.HEALTHY
                await self.alert(name, "healthy", f"Service healthy after {status.consecutive_successes} successes")
            elif status.state == ServiceState.DEGRADED and status.consecutive_successes >= config.recovery_threshold:
                status.state = ServiceState.HEALTHY
                await self.alert(name, "recovered", f"Service recovered from degraded state")
            elif status.state == ServiceState.UNHEALTHY:
                status.state = ServiceState.RECOVERING
                
        else:
            status.consecutive_failures += 1
            status.consecutive_successes = 0
            status.total_failures += 1
            
            if new_state == ServiceState.UNHEALTHY:
                if status.consecutive_failures >= config.failure_threshold:
                    if status.state != ServiceState.UNHEALTHY:
                        status.state = ServiceState.UNHEALTHY
                        await self.alert(name, "unhealthy", f"Service unhealthy after {status.consecutive_failures} failures: {result['error']}")
                        await self.attempt_recovery(name)
            elif new_state == ServiceState.DEGRADED:
                if status.state == ServiceState.HEALTHY:
                    status.state = ServiceState.DEGRADED
                    await self.alert(name, "degraded", f"Service degraded: {result['error']}")
        
        # Record metrics
        self.record_metric(name, status.state.value, result["latency_ms"], result["error"])
        
        # Log state changes
        if prev_state != status.state:
            print(f"[HEALWATCH] {datetime.utcnow().isoformat()} - {name}: {prev_state.value} -> {status.state.value} "
                  f"(failures: {status.consecutive_failures}, latency: {result['latency_ms']}ms)")
    
    async def attempt_recovery(self, name: str):
        """Attempt to recover a failed service."""
        config = self.configs[name]
        status = self.services[name]
        
        print(f"[HEALWATCH] Attempting recovery for {name}...")
        
        # Check dependencies first
        for dep in config.dependencies:
            dep_status = self.services.get(dep)
            if dep_status and dep_status.state == ServiceState.UNHEALTHY:
                print(f"[HEALWATCH] Dependency {dep} is unhealthy, recovering it first")
                await self.attempt_recovery(dep)
                await asyncio.sleep(5)
        
        # Execute restart command if available
        if config.restart_command:
            try:
                print(f"[HEALWATCH] Executing: {config.restart_command}")
                result = subprocess.run(config.restart_command, shell=True, capture_output=True, text=True, timeout=60)
                if result.returncode == 0:
                    status.restart_count += 1
                    await self.alert(name, "restarted", f"Service restarted (count: {status.restart_count})")
                    # Wait for service to come up
                    await asyncio.sleep(10)
                else:
                    await self.alert(name, "restart_failed", f"Restart failed: {result.stderr}")
            except Exception as e:
                await self.alert(name, "restart_error", f"Restart error: {e}")
        else:
            await self.alert(name, "no_restart_command", "No restart command configured")
    
    async def alert(self, service: str, level: str, message: str):
        """Send alert for service state change."""
        alert = {
            "timestamp": datetime.utcnow().isoformat(),
            "service": service,
            "level": level,
            "message": message,
            "state": self.services[service].state.value
        }
        print(f"[HEALWATCH ALERT] {alert}")
        
        for callback in self.alert_callbacks:
            try:
                await callback(alert)
            except Exception as e:
                print(f"[HEALWATCH] Alert callback error: {e}")
    
    def record_metric(self, service: str, state: str, latency: float, error: Optional[str]):
        """Record metric for historical analysis."""
        metric = {
            "timestamp": datetime.utcnow().isoformat(),
            "service": service,
            "state": state,
            "latency_ms": latency,
            "error": error
        }
        self.metrics_history.append(metric)
        if len(self.metrics_history) > self.max_history:
            self.metrics_history = self.metrics_history[-self.max_history:]
    
    async def check_loop(self, name: str):
        """Continuous check loop for a service."""
        config = self.configs[name]
        while self.running:
            await self.evaluate_service(name)
            await asyncio.sleep(config.check_interval)
    
    async def start(self):
        """Start all check loops."""
        self.running = True
        print(f"[HEALWATCH] Starting monitor for {len(self.configs)} services...")
        
        for name in self.configs:
            self.check_tasks[name] = asyncio.create_task(self.check_loop(name))
        
        # Initial checks
        for name in self.configs:
            await self.evaluate_service(name)
    
    async def stop(self):
        """Stop all check loops."""
        self.running = False
        for task in self.check_tasks.values():
            task.cancel()
        await asyncio.gather(*self.check_tasks.values(), return_exceptions=True)
        print("[HEALWATCH] Stopped")
    
    def get_status(self) -> Dict[str, Any]:
        """Get current status of all services."""
        return {
            "timestamp": datetime.utcnow().isoformat(),
            "services": {
                name: {**asdict(status), "state": status.state.value} 
                for name, status in self.services.items()
            },
            "overall": self.get_overall_state()
        }
    
    def get_overall_state(self) -> str:
        """Get overall system state."""
        states = [s.state for s in self.services.values()]
        if any(s == ServiceState.UNHEALTHY for s in states):
            return "unhealthy"
        if any(s == ServiceState.DEGRADED for s in states):
            return "degraded"
        if any(s == ServiceState.RECOVERING for s in states):
            return "recovering"
        if all(s == ServiceState.HEALTHY for s in states):
            return "healthy"
        return "unknown"
    
    def get_metrics_summary(self, service: Optional[str] = None, minutes: int = 60) -> Dict[str, Any]:
        """Get metrics summary for time window."""
        cutoff = datetime.utcnow() - timedelta(minutes=minutes)
        metrics = [
            m for m in self.metrics_history
            if datetime.fromisoformat(m["timestamp"]) > cutoff
            and (service is None or m["service"] == service)
        ]
        
        if not metrics:
            return {"count": 0}
        
        states = [m["state"] for m in metrics]
        latencies = [m["latency_ms"] for m in metrics if m["latency_ms"] is not None]
        
        return {
            "count": len(metrics),
            "services": list(set(m["service"] for m in metrics)),
            "state_distribution": {s: states.count(s) for s in set(states)},
            "avg_latency_ms": round(sum(latencies) / len(latencies), 2) if latencies else None,
            "max_latency_ms": round(max(latencies), 2) if latencies else None,
            "min_latency_ms": round(min(latencies), 2) if latencies else None,
            "error_rate": sum(1 for m in metrics if m["error"]) / len(metrics) * 100
        }


# CLI and HTTP API
async def http_health(request):
    """HTTP health endpoint for healwatch itself."""
    return JSONResponse({"status": "ok", "service": "healwatch"})


async def http_status(request):
    """HTTP status endpoint."""
    healwatch = request.app.state.healwatch
    return JSONResponse(healwatch.get_status())


async def http_metrics(request):
    """HTTP metrics endpoint."""
    healwatch = request.app.state.healwatch
    service = request.query_params.get("service")
    minutes = int(request.query_params.get("minutes", "60"))
    return JSONResponse(healwatch.get_metrics_summary(service, minutes))


async def http_force_check(request):
    """Force immediate health check for a service."""
    healwatch = request.app.state.healwatch
    service = request.query_params.get("service")
    if service and service in healwatch.configs:
        await healwatch.evaluate_service(service)
        return JSONResponse({"status": "checked", "service": service})
    return JSONResponse({"error": "Invalid service"}, status_code=400)


async def http_restart(request):
    """Force restart a service."""
    healwatch = request.app.state.healwatch
    service = request.query_params.get("service")
    if service and service in healwatch.configs:
        await healwatch.attempt_recovery(service)
        return JSONResponse({"status": "restart_initiated", "service": service})
    return JSONResponse({"error": "Invalid service"}, status_code=400)


# Starlette app for HTTP API
from starlette.applications import Starlette
from starlette.responses import JSONResponse
from starlette.routing import Route

healwatch_routes = [
    Route("/health", http_health),
    Route("/status", http_status),
    Route("/metrics", http_metrics),
    Route("/check", http_force_check, methods=["POST"]),
    Route("/restart", http_restart, methods=["POST"]),
]

healwatch_app = Starlette(routes=healwatch_routes)


async def main():
    """Main entry point for healwatch daemon."""
    hw = HealWatch(config_file="/app/healwatch_config.json")
    
    # Attach healwatch to app state for HTTP handlers
    healwatch_app.state.healwatch = hw
    
    # Add webhook callback for alerts
    async def webhook_alert(alert):
        webhook_url = os.getenv("HEALWATCH_WEBHOOK_URL")
        if webhook_url:
            try:
                async with httpx.AsyncClient(timeout=5) as client:
                    await client.post(webhook_url, json=alert)
            except Exception:
                pass
    
    hw.add_alert_callback(webhook_alert)
    
    # Setup signal handlers
    loop = asyncio.get_event_loop()
    for sig in (signal.SIGTERM, signal.SIGINT):
        loop.add_signal_handler(sig, lambda: asyncio.create_task(hw.stop()))
    
    # Start monitoring
    await hw.start()
    
    # Start HTTP API
    import uvicorn
    config = uvicorn.Config(healwatch_app, host="0.0.0.0", port=8005, log_level="info")
    server = uvicorn.Server(config)
    await server.serve()


if __name__ == "__main__":
    asyncio.run(main())