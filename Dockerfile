FROM python:3.12-slim

# Install system dependencies
RUN apt-get update && apt-get install -y --no-install-recommends \
    tmux \
    && rm -rf /var/lib/apt/lists/*

# Install uv for package management
RUN pip install --no-cache-dir uv

# Create non-root user first
RUN useradd -m -s /bin/bash omnigent

# Switch to non-root user
USER omnigent

# Set home and path
ENV HOME=/home/omnigent \
    PATH="/home/omnigent/.local/bin:${PATH}" \
    OMNIGENT_DATA_DIR="/home/omnigent/.omnigent"

# Install Omnigent as omnigent user
RUN uv tool install omnigent

# Set working directory
WORKDIR /home/omnigent

# Pre-initialize Omnigent directory
RUN mkdir -p ${OMNIGENT_DATA_DIR}

# Default command: start Omnigent Codex with TTY
CMD ["/bin/bash", "-c", "/home/omnigent/.local/bin/omnigent codex"]
